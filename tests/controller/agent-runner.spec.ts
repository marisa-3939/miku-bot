/** Recorded provider steps exercise the independent runner, durable evidence and failure recovery. */
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { ModelScheduler, GatewayFailure } from '../../src/scheduler.ts'
import { CountedInference, requestSchema } from '../../src/counted-inference.ts'
import { AgentRunner } from '../../src/agent-runner.ts'
import { ToolBatchOwner, type ControlledTool } from '../../src/tool-batches.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
const input = { prompt: 'Recorded task', text: 'Recorded input', images: false }
function reply(model: string, content: string | null, calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[], reasoningContent?: unknown) {
  return { id: 'fixture-response', created: 1, model, choices: [{ index: 0, finish_reason: calls ? 'tool_calls' : 'stop',
    message: { role: 'assistant', content, ...(calls ? { tool_calls: calls } : {}),
      ...(reasoningContent === undefined ? {} : {reasoning_content:reasoningContent}) } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }
}
function fixture(complete: (body: unknown, signal?: AbortSignal) => Promise<unknown>, tools: ControlledTool[] = []) {
  const store = new Store(':memory:'); cleanups.push(() => store.close())
  store.setMeta('role.local-runtime', 'a'.repeat(64))
  const metadata = new SqliteMetadata(store.db), run = RoleRun.queuedChat(store, 5)
  const availability = new ModelAvailability(metadata, [run.snapshot.model], { quotaCooldownMs: 1000, listingRefreshMs: 1000, missingRefreshMs: 1000, gatewayCooldownMs: 1000 })
  const scheduler = new ModelScheduler(availability); cleanups.push(() => scheduler.close())
  const gateway = { complete: vi.fn(complete) }
  const service = new CountedInference(scheduler, { gatewayURL: 'http://127.0.0.1:1/v1', apiKey: '', timeoutMs: 1000, maxRequestBytes: 100000, maxResponseBytes: 100000 }, gateway)
  const runner = new AgentRunner(metadata, service, { runtimeVersion: 'a'.repeat(64), executionTimeoutMs: 5000, maxExecutionEvents: 100, contextLimit: 8192, outputLimit: 1024 })
  const coordinator = new ToolCoordinator(metadata, new ToolBatchOwner(metadata, 8, 'ordered'), run.snapshot.id, tools)
  const options = { coordinator, prepare: (body: Parameters<ReturnType<RoleRun['lease']>['prepare']>[0]) => body }
  return { store, metadata, run, scheduler, gateway, runner, coordinator, options }
}

it.each(['send_voice','read_files','search_memory','plan_opportunity','request_identity_binding','confirm_identity_binding'])(
  'replays provider reasoning for the shared native %s path', async name => {
    let requests = 0, effects = 0
    const reasoning = 'Synthetic provider reasoning.\nKeep whitespace and 日本語.  '
    const tool: ControlledTool = {name,effect:'read',parameters:z.object({}).strict(),authorize:()=>{},execute:async()=>{effects++;return 'fixture-result'}}
    const f = fixture(async raw => {
      const body = requestSchema.parse(raw)
      if (requests++ === 0) return reply(body.model,null,[{id:'native-1',type:'function',function:{name,arguments:'{}'}}],reasoning)
      const message = body.messages.find(message=>message.tool_calls?.some(call=>call.id==='native-1'))
      if (message?.reasoning_content !== reasoning) throw new GatewayFailure('invalid_request_error',undefined,400)
      expect(body.messages.at(-1)).toMatchObject({role:'tool',tool_call_id:'native-1',content:'fixture-result'})
      return reply(body.model,'Final visible text')
    },[tool])
    await expect(f.runner.execute(f.run,{...f.options,prepare:body=>({...body,messages:[...body.messages,...f.coordinator.history()]})},input,new AbortController().signal))
      .resolves.toBe('Final visible text')
    expect(effects).toBe(1)
    expect(requests).toBe(2)
    expect(JSON.stringify(f.store.calls())).toContain('reasoning_content')
  })

it.each([undefined,null,''])('keeps absent, null and empty provider reasoning distinct: %s',async reasoning => {
  let requests = 0
  const tool: ControlledTool = {name:'read_files',effect:'read',parameters:z.object({}),authorize:()=>{},execute:async()=> 'ok'}
  const f = fixture(async raw => {
    const body = requestSchema.parse(raw)
    if (requests++ === 0) return reply(body.model,null,[{id:'read',type:'function',function:{name:tool.name,arguments:'{}'}}],reasoning)
    const message = body.messages.find(message=>message.tool_calls?.length)
    expect(message?.reasoning_content).toBe(reasoning)
    expect(Object.hasOwn(message!,'reasoning_content')).toBe(reasoning !== undefined)
    return reply(body.model,'done')
  },[tool])
  await f.runner.execute(f.run,{...f.options,prepare:body=>({...body,messages:[...body.messages,...f.coordinator.history()]})},input,new AbortController().signal)
})

it('retains an invalid provider reasoning field as evidence and rejects it before effects',async()=>{
  const execute = vi.fn(async()=> 'must not run')
  const f = fixture(async raw=>reply(requestSchema.parse(raw).model,null,[{id:'bad',type:'function',function:{name:'read_files',arguments:'{}'}}],42),
    [{name:'read_files',effect:'read',parameters:z.object({}),authorize:()=>{},execute}])
  await expect(f.runner.execute(f.run,f.options,input,new AbortController().signal)).rejects.toMatchObject({detail:{code:'PROVIDER_RESPONSE_INVALID'}})
  expect(execute).not.toHaveBeenCalled()
  expect(JSON.parse(String(f.store.db.prepare('SELECT body FROM calls').get()!.body))).toMatchObject({response:{choices:[{message:{reasoning_content:42}}]}})
})

it('records requests before dispatch and replays a complete tool round before the final response', async () => {
  let calls = 0, effects = 0
  const tool: ControlledTool = { name: 'read_fixture', effect: 'read', parameters: z.object({}), authorize: () => {}, execute: async () => {
    const row = f.store.calls()[0]!
    expect(JSON.stringify(row)).toContain('fixture-response')
    effects++; return 'recorded tool result'
  } }
  const f = fixture(async body => {
    expect(f.store.calls()).toHaveLength(calls + 1)
    expect(JSON.stringify(f.store.calls().at(-1))).toContain('Recorded input')
    const model = z.object({model:z.string()}).parse(body).model
    return calls++ === 0 ? reply(model, null, [{ id: 'read-1', type: 'function', function: { name: tool.name, arguments: '{}' } }]) : reply(model, 'Recorded final')
  }, [tool])
  await expect(f.runner.execute(f.run, f.options, input, new AbortController().signal)).resolves.toBe('Recorded final')
  expect(effects).toBe(1)
  expect(f.run.snapshot).toMatchObject({engine:'miku',state:'completed',attempts:2})
  expect(f.metadata.read(`role.execution.${f.run.snapshot.executionId}`)).toMatchObject({state:'completed'})
  expect(() => f.runner.requireSettled()).not.toThrow()
})

it('continues tool selection without leaking internal disposition fields into provider evidence', async () => {
  let n = 0
  const f = fixture(async body => reply(z.object({model:z.string()}).parse(body).model, n++ ? 'final' : 'select'))
  await expect(f.runner.execute(f.run, {...f.options,classifyResponse: text => text === 'select'},input,new AbortController().signal)).resolves.toBe('final')
  expect(f.run.snapshot.attempts).toBe(2)
  expect(JSON.stringify(f.store.calls())).not.toContain('evolveContinue')
})

it('checks purpose-specific limits on the final request before reserving or sending it', async () => {
  const f = fixture(async body => reply(z.object({model:z.string()}).parse(body).model,'unused'))
  let finalBytes=0
  await expect(f.runner.execute(f.run,{
    ...f.options,
    prepare:body=>({...body,messages:[{role:'user',content:'summary'}]}),
    validatePrepared:body=>{
      expect(body.stream).toBe(false)
      expect(body.messages).toEqual([{role:'user',content:'summary'}])
      finalBytes=Buffer.byteLength(JSON.stringify(body))
      throw Object.assign(new Error('Final persona byte allowance exceeded'),{code:'PERSONA_INPUT_LIMIT'})
    },
  },input,new AbortController().signal)).rejects.toMatchObject({code:'PERSONA_INPUT_LIMIT'})
  expect(finalBytes).toBeGreaterThan(0)
  expect(f.run.snapshot.attempts).toBe(0)
  expect(f.store.calls()).toHaveLength(0)
  expect(f.gateway.complete).not.toHaveBeenCalled()
})

it('rejects the whole malformed tool batch before any side effect', async () => {
  const execute = vi.fn(async () => 'result')
  const f = fixture(async body => reply(z.object({model:z.string()}).parse(body).model,null,[
    {id:'one',type:'function',function:{name:'allowed',arguments:'{}'}},
    {id:'two',type:'function',function:{name:'forbidden',arguments:'{}'}},
  ]),[{name:'allowed',effect:'write',parameters:z.object({}),authorize:()=>{},execute}])
  await expect(f.runner.execute(f.run,f.options,input,new AbortController().signal)).rejects.toMatchObject({code:'MODEL_TOOL_BATCH_INVALID'})
  expect(execute).not.toHaveBeenCalled()
  expect(JSON.stringify(f.store.calls())).toContain('forbidden')
})

it('cancels an in-flight request, drains the lane and blocks uncertain retries', async () => {
  let entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const f = fixture(async (_body,signal) => new Promise((_resolve,reject) => {
    signal!.addEventListener('abort',()=>reject(new GatewayFailure('gateway_request_interrupted')),{once:true});entered()
  }))
  const stop = new AbortController()
  const result = f.runner.execute(f.run,f.options,input,stop.signal).catch(error => error)
  await ready
  expect(() => f.runner.requireSettled()).toThrow()
  stop.abort()
  expect(await result).toMatchObject({code:'MODEL_OUTCOME_UNKNOWN'})
  expect(f.store.calls()[0]).toMatchObject({state:'unknown'})
  expect(() => f.run.retryChat(f.coordinator)).toThrow('not safely settled')
  expect(() => f.runner.requireSettled()).not.toThrow()
  expect(f.gateway.complete).toHaveBeenCalledOnce()
})

it('keeps legacy engine records read-only and does not allocate a provider attempt', () => {
  const f = fixture(async () => { throw new Error('must not call') })
  const old = {...f.run.snapshot,engine:'dsh'}
  f.store.setMeta(`role.run.${old.id}`,old)
  expect(() => RoleRun.recover(f.store,old.id)).toThrow('Historical engine executions cannot resume')
  expect(f.store.getMeta(`role.run.${old.id}`,null)).toEqual(old)
  expect(f.gateway.complete).not.toHaveBeenCalled()
})

it('allows a settled explicit provider rejection to retry without resetting the logical budget', async () => {
  const f = fixture(async () => { throw new GatewayFailure('gateway_http_error',undefined,503) })
  await expect(f.runner.execute(f.run,f.options,input,new AbortController().signal)).rejects.toMatchObject({code:'gateway_http_error'})
  const id=f.run.snapshot.id
  f.run.retryChat(f.coordinator)
  expect(f.run.snapshot).toMatchObject({id,attempts:1})
  expect(f.run.snapshot.executionId).not.toBe(id)
})

it('stops repeated selection at the original request budget',async()=>{
  const f=fixture(async body=>reply(z.object({model:z.string()}).parse(body).model,'select'))
  await expect(f.runner.execute(f.run,{...f.options,classifyResponse:()=>true},input,new AbortController().signal)).rejects.toMatchObject({code:'BUDGET_EXHAUSTED'})
  expect(f.gateway.complete).toHaveBeenCalledTimes(5)
  expect(f.run.snapshot).toMatchObject({attempts:5,state:'budget_exhausted'})
})

it('keeps a failed response checkpoint stopped before tools and before another request',async()=>{
  const effect=vi.fn(async()=>'done')
  const f=fixture(async body=>reply(z.object({model:z.string()}).parse(body).model,null,[{id:'effect',type:'function',function:{name:'write',arguments:'{}'}}]),
    [{name:'write',effect:'write',parameters:z.object({}),authorize:()=>{},execute:effect}])
  const finish=f.store.finishCall.bind(f.store)
  vi.spyOn(f.store,'finishCall').mockImplementation((...args)=>{
    if(args[1]==='started'&&JSON.stringify(args[2]).includes('fixture-response'))throw new Error('Simulated durable write failure')
    return finish(...args)
  })
  await expect(f.runner.execute(f.run,f.options,input,new AbortController().signal)).rejects.toMatchObject({code:'RESPONSE_CHECKPOINT_FAILED'})
  expect(effect).not.toHaveBeenCalled()
  expect(f.metadata.read(`role.execution.${f.run.snapshot.executionId}`)).toMatchObject({state:'unknown'})
  expect(()=>f.run.retryChat(f.coordinator)).toThrow()
})

it('cancels a running write, waits for its settlement and never starts the later batch member',async()=>{
  let enter!:()=>void,release!:()=>void
  const started=new Promise<void>(resolve=>{enter=resolve}),settled=new Promise<void>(resolve=>{release=resolve})
  const second=vi.fn(async()=>'must not execute')
  const f=fixture(async body=>reply(z.object({model:z.string()}).parse(body).model,null,[
    {id:'one',type:'function',function:{name:'first',arguments:'{}'}},
    {id:'two',type:'function',function:{name:'second',arguments:'{}'}},
  ]),[{name:'first',effect:'write',parameters:z.object({}),authorize:()=>{},execute:async(_args,invocation)=>{
    enter();await settled;expect(invocation?.signal?.aborted).toBe(true);throw new Error('Unknown effect')
  }},{name:'second',effect:'write',parameters:z.object({}),authorize:()=>{},execute:second}])
  const stop=new AbortController(),outcome=f.runner.execute(f.run,f.options,input,stop.signal).catch(error=>error)
  await started;stop.abort();expect(()=>f.runner.requireSettled()).toThrow()
  release();expect(await outcome).toMatchObject({name:'ToolOutcomeUnknown'})
  expect(second).not.toHaveBeenCalled();expect(()=>f.runner.requireSettled()).not.toThrow()
  expect(()=>f.run.retryChat(f.coordinator)).toThrow()
})

it('does not attach the previous response to a later failed attempt',async()=>{
  let calls=0
  const f=fixture(async body=>{
    if(calls++)throw new GatewayFailure('gateway_http_error',undefined,503)
    return reply(z.object({model:z.string()}).parse(body).model,'select')
  })
  await expect(f.runner.execute(f.run,{...f.options,classifyResponse:()=>true},input,new AbortController().signal)).rejects.toMatchObject({code:'gateway_http_error'})
  const failed=f.store.calls().find(call=>z.object({state:z.string()}).parse(call).state==='failed')
  expect(failed).toBeDefined();expect(JSON.stringify(failed)).not.toContain('fixture-response')
})
