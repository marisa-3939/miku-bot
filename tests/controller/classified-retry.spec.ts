/** Synthetic completions exercise paid-request boundaries without credentials or live providers. */
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { AgentRunner } from '../../src/agent-runner.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { CountedInference, requestSchema } from '../../src/counted-inference.ts'
import { ModelScheduler, GatewayFailure } from '../../src/scheduler.ts'
import { ToolBatchOwner, type ControlledTool } from '../../src/tool-batches.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'
import { readChatJob, runChatJob, saveChatJob } from '../../src/chat-jobs.ts'
import { BotError } from '../../src/config.ts'
import { outputFailure, retrySuffix } from '../../src/inference-failure.ts'

const cleanup: (()=>void|Promise<void>)[]=[]
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close()})
type Request=z.infer<typeof requestSchema>
function fixture(steps:((request:Request)=>unknown)[], config:{output?:number;context?:number;kind?:'memory'|'sticker';max?:number;tools?:ControlledTool[]}={}) {
  const store=new Store(':memory:');cleanup.push(()=>store.close())
  store.setMeta('role.local-runtime','a'.repeat(64))
  const metadata=new SqliteMetadata(store.db), requests:Request[]=[]
  const availability=new ModelAvailability(metadata,[store.settings().chatInference.chat.model],{quotaCooldownMs:1,listingRefreshMs:1,missingRefreshMs:1,gatewayCooldownMs:1})
  const scheduler=new ModelScheduler(availability);cleanup.push(()=>scheduler.close())
  const counted=new CountedInference(scheduler,{gatewayURL:'http://127.0.0.1:1',apiKey:'',timeoutMs:100,maxRequestBytes:100000,maxResponseBytes:100000},{complete:async raw=>{
    const body=requestSchema.parse(raw);requests.push(body)
    const step=steps[requests.length-1];if(!step)throw new Error('Unexpected extra model request')
    return step(body)
  }})
  const runner=new AgentRunner(metadata,counted,{runtimeVersion:'a'.repeat(64),executionTimeoutMs:1000,maxExecutionEvents:100,contextLimit:config.context??65536,outputLimit:config.output??16384})
  const spec={id:'fixture',conversation:'fixture',epoch:0,kind:config.kind??'memory',model:store.settings().chatInference.chat.model,binding:{prompt:'frozen'},offsetsMs:[1,2,3],signal:new AbortController().signal,authorize:()=>{}}
  const execute=(validate?:(raw:string)=>void,chat=false)=>runChatJob(store,spec,async job=>{
    const owner=job.body.runId?RoleRun.recover(store,job.body.runId):RoleRun.queuedChat(store,config.max??1,'fixture',undefined,undefined,config.max?'scene-v1':undefined)
    job.body.runId=owner.snapshot.id;saveChatJob(store,job)
    const coordinator=new ToolCoordinator(metadata,new ToolBatchOwner(metadata,8,'ordered'),owner.snapshot.id,config.tools??[])
    if(job.body.retries)owner.retryChat(coordinator)
    return runner.execute(owner,{coordinator,...(validate?chat?{validateResponse:(content:string|null)=>validate(z.string().parse(content))}:{validateResult:validate}:{}),prepare:body=>({...body,messages:[{role:'system',content:'Frozen task format'}],...(config.kind==='sticker'?{max_tokens:1024}:{})})},{text:'task',prompt:'task',images:false},spec.signal)
  })
  return {store,requests,execute,spec}
}
function answer(body:Request,content='{"ok":true}',finish='stop') {
  return {id:'synthetic-response',created:1,model:body.model,choices:[{index:0,finish_reason:finish,message:{role:'assistant',content}}],usage:{prompt_tokens:10,completion_tokens:finish==='length'?body.max_tokens:5,total_tokens:15}}
}
const offline=()=>{throw new GatewayFailure('gateway_http_error',undefined,503)}

it('retains three provider retries and every rejection response',async()=>{
  const f=fixture([offline,offline,offline,body=>answer(body)])
  await f.execute();expect(f.requests).toHaveLength(4)
  expect(readChatJob(f.store,'fixture')?.body).toMatchObject({retries:3,retryState:{repairUsed:false}})
  expect(f.requests.every(body=>body.messages.length===1)).toBe(true)
})

it('replays the behaviorActions nesting error with a precise bounded suffix',async()=>{
  const f=fixture([body=>answer(body,'{"is_main_text":true,"reply":{},"behaviorActions":{}}'),body=>answer(body,'{"is_main_text":true,"reply":{"behaviorActions":{}}}')])
  const schema=z.object({is_main_text:z.literal(true),reply:z.record(z.string(),z.unknown())}).strict()
  await f.execute(raw=>{schema.parse(JSON.parse(raw))},true)
  expect(f.requests).toHaveLength(2)
  const suffix=String(f.requests[1]!.messages.at(-1)!.content)
  expect(suffix).toContain('reply.behaviorActions');expect(suffix.length).toBeLessThanOrEqual(512)
  const failed=f.store.db.prepare("SELECT body FROM calls WHERE state='failed'").get()!
  expect(JSON.stringify(failed)).toContain('MODEL_OUTPUT_INVALID')
  expect(JSON.stringify(failed)).toContain('synthetic-response')
})

it.each(['not-json','{"ok":"wrong"}','{}'])('allows only one correction for invalid output %s',async raw=>{
  const f=fixture([body=>answer(body,raw),body=>answer(body,raw)])
  await expect(f.execute(text=>{z.object({ok:z.boolean()}).strict().parse(JSON.parse(text))})).rejects.toMatchObject({code:'MODEL_OUTPUT_INVALID'})
  expect(f.requests).toHaveLength(2);expect(readChatJob(f.store,'fixture')?.state).toBe('failed')
})

it('raises 16k to 24k for one truncated repair, retaining it across provider retries',async()=>{
  const f=fixture([body=>answer(body,'','length'),offline,body=>answer(body)])
  await f.execute();expect(f.requests.map(body=>body.max_tokens)).toEqual([16384,24576,24576])
  expect(f.requests[1]!.messages).toEqual(f.requests[2]!.messages)
  expect(readChatJob(f.store,'fixture')?.body.retryState).toEqual({version:1,repairUsed:true})
})

it('stops on a second truncation rather than dispatching a third paid request',async()=>{
  const f=fixture([body=>answer(body,'','length'),body=>answer(body,'{','length')])
  await expect(f.execute()).rejects.toMatchObject({code:'MODEL_OUTPUT_EXHAUSTED'})
  expect(f.requests.map(body=>body.max_tokens)).toEqual([16384,24576])
})

it('shares three retries between provider and output failures',async()=>{
  const f=fixture([offline,body=>answer(body,'','length'),offline,body=>answer(body)])
  await f.execute();expect(f.requests).toHaveLength(4)
  const exhausted=fixture([offline,offline,offline,body=>answer(body,'','length')])
  await expect(exhausted.execute()).rejects.toMatchObject({code:'CHAT_RETRIES_EXHAUSTED'})
  expect(exhausted.requests).toHaveLength(4)
})

it('keeps a sticker cap and enforces context and scene allowances before dispatch',async()=>{
  const sticker=fixture([body=>answer(body,'','length'),body=>answer(body)],{kind:'sticker'})
  await sticker.execute();expect(sticker.requests.map(body=>body.max_tokens)).toEqual([1024,1024])
  const context=fixture([body=>answer(body,'','length')],{context:20000})
  await expect(context.execute()).rejects.toMatchObject({code:'MODEL_OUTPUT_BUDGET'});expect(context.requests).toHaveLength(1)
  const scene=fixture([offline,offline,body=>answer(body,'','length')],{max:3})
  await expect(scene.execute()).rejects.toMatchObject({code:'BUDGET_EXHAUSTED'});expect(scene.requests).toHaveLength(3)
})

it('does not turn host exceptions, unknown outcomes or authentication into format retries',async()=>{
  for(const error of [new Error('disk failure'),new BotError('MODEL_OUTCOME_UNKNOWN','unknown'),new GatewayFailure('authentication_required',undefined,401)]){
    const f=fixture([()=>{throw error}]);await expect(f.execute()).rejects.toBeDefined();expect(f.requests).toHaveLength(1)
  }
})

it('treats a malformed provider envelope as provider failure without a format suffix',async()=>{
  const f=fixture([()=>({unexpected:'synthetic envelope'}),body=>answer(body)])
  await f.execute();expect(f.requests).toHaveLength(2)
  expect(f.requests[1]!.messages).toHaveLength(1)
  expect(JSON.stringify(f.store.calls())).toContain('PROVIDER_RESPONSE_INVALID')
  expect(JSON.stringify(f.store.calls())).toContain('synthetic envelope')
})

it('repairs tool JSON before batch admission and executes the corrected write once',async()=>{
  let effects=0
  const tool:ControlledTool={name:'fixture_write',effect:'write',parameters:z.object({ok:z.boolean()}).strict(),authorize:()=>{},execute:async()=>{effects++;return 'done'}}
  const native=(body:Request,args:string)=>({id:'synthetic-tools',created:1,model:body.model,choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'fixture-tool',type:'function',function:{name:tool.name,arguments:args}}]}}]})
  const f=fixture([body=>native(body,'{'),body=>native(body,'{"ok":true}'),body=>answer(body)],{tools:[tool],max:4})
  await f.execute();expect(f.requests).toHaveLength(3);expect(effects).toBe(1)
  expect(String(f.requests[1]!.messages.at(-1)!.content)).toContain('tool schemas')
  expect(f.requests[2]!.max_tokens).toBe(16384)
  expect(f.requests[2]!.messages.some(message=>String(message.content).includes('Previous output failed'))).toBe(false)
})

it('only exposes bounded structural diagnostics without raw exception text or values',()=>{
  const caught=()=>{try{z.object({ok:z.boolean()}).strict().parse({ok:'PRIVATE_TEXT',extra:'secret'})}catch(e){return e}}
  const failure=outputFailure(caught())
  expect(failure).toHaveProperty('detail')
  const wire=JSON.stringify(failure);expect(wire).not.toContain('PRIVATE_TEXT');expect(wire).not.toContain('secret')
  if(failure && typeof failure==='object' && 'detail' in failure)expect(retrySuffix(failure.detail as Parameters<typeof retrySuffix>[0]).length).toBeLessThanOrEqual(512)
})
