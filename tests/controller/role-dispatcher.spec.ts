import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { RoleDispatcher, RoleWaiting } from '../../src/role-dispatcher.ts'
import type { AgentRunner } from '../../src/agent-runner.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'
import { ToolBatchOwner } from '../../src/tool-batches.ts'
import { captureInference } from '../../src/inference.ts'
import { CountedInference } from '../../src/counted-inference.ts'
import { ModelScheduler } from '../../src/scheduler.ts'

const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
function fixture() {
  const store = new Store(':memory:'); stores.push(store)
  const metadata = new SqliteMetadata(store.db)
  const availability = new ModelAvailability(metadata, ['m365/Claude_Sonnet'], {
    quotaCooldownMs: 100, listingRefreshMs: 100, missingRefreshMs: 100, gatewayCooldownMs: 100,
  })
  const run = RoleRun.queuedChat(store, 3)
  const coordinator = new ToolCoordinator(metadata, new ToolBatchOwner(metadata, 8), run.snapshot.id, [])
  const options = { prepare: (body: Parameters<ReturnType<RoleRun['lease']>['prepare']>[0]) => body, coordinator }
  const input = { prompt: 'Recorded instructions', text: 'Recorded input', images: false }
  return { store, metadata, availability, run, options, input }
}

it('moves an unavailable provider into durable waiting without invoking the local runtime', async () => {
  const f = fixture()
  f.availability.failed(f.run.snapshot.model, 'upstream_rate_limit_exceeded')
  const runtime: Pick<AgentRunner, 'execute'> = { execute: vi.fn() }
  const dispatcher = new RoleDispatcher(f.availability, runtime)
  await expect(dispatcher.execute(f.run, f.options, f.input, new AbortController().signal))
    .rejects.toBeInstanceOf(RoleWaiting)
  expect(runtime.execute).not.toHaveBeenCalled()
  expect(RoleRun.recover(f.store, f.run.snapshot.id).snapshot.state).toBe('waiting_model')
  expect(f.store.calls()).toHaveLength(0)
  await dispatcher.close()
})

it('serializes Chat executions and cancels queued work before process allocation', async () => {
  const f = fixture(), second = RoleRun.queuedChat(f.store, 3), cancelled = RoleRun.queuedChat(f.store, 3)
  let release: () => void = () => { throw new Error('Missing release') }
  let entered: () => void = () => { throw new Error('Missing start') }
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  let active = 0, maximum = 0
  const execute = vi.fn(async (run: RoleRun) => {
    active++; maximum = Math.max(maximum, active)
    if (run === f.run) { entered(); await gate }
    active--
    return run.snapshot.id
  })
  const dispatcher = new RoleDispatcher(f.availability, { execute })
  const first = dispatcher.execute(f.run, f.options, f.input, new AbortController().signal)
  await started
  const next = dispatcher.execute(second, f.options, f.input, new AbortController().signal)
  const abort = new AbortController()
  const rejected = dispatcher.execute(cancelled, f.options, f.input, abort.signal)
  const assertion = expect(rejected).rejects.toThrow('Recorded cancellation')
  abort.abort(new Error('Recorded cancellation'))
  await assertion
  expect(execute).toHaveBeenCalledTimes(1)
  release()
  await expect(first).resolves.toBe(f.run.snapshot.id)
  await expect(next).resolves.toBe(second.snapshot.id)
  expect(maximum).toBe(1)
  await dispatcher.close()
})

it('does not retry a local execution failure at the dispatcher layer', async () => {
  const f = fixture()
  const execute = vi.fn(async () => { throw new Error('Recorded execution failure') })
  const dispatcher = new RoleDispatcher(f.availability, { execute })
  await expect(dispatcher.execute(f.run, f.options, f.input, new AbortController().signal))
    .rejects.toThrow('Recorded execution failure')
  expect(execute).toHaveBeenCalledOnce()
  await dispatcher.close()
})

it('runs analysis beside Chat and prioritizes a reply dependency within its lane', async () => {
  const f = fixture(), inference = captureInference(f.store), order: string[] = []
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  const analyze = vi.fn(async (run: RoleRun) => {
    order.push(run.snapshot.inference!.function)
    if (order.length === 1) { entered(); await gate }
    return 'analysis'
  })
  const chat = vi.fn(async () => 'reply'), dispatcher = new RoleDispatcher(f.availability, { execute: chat }, { execute: analyze })
  const first = dispatcher.execute(RoleRun.queuedChat(f.store, 1, undefined, undefined, inference.stickerAnalysis), f.options, f.input, new AbortController().signal)
  await started
  const maintenance = dispatcher.execute(RoleRun.queuedChat(f.store, 1, undefined, undefined, inference.eventConsolidation), f.options, f.input, new AbortController().signal)
  const summary = dispatcher.execute(RoleRun.queuedChat(f.store, 1, undefined, undefined, inference.recentSummary), { ...f.options, analysisDependency: true }, f.input, new AbortController().signal)
  await expect(dispatcher.execute(f.run, f.options, f.input, new AbortController().signal)).resolves.toBe('reply')
  expect(chat).toHaveBeenCalledOnce(); expect(analyze).toHaveBeenCalledOnce()
  release(); await Promise.all([first, maintenance, summary]); await dispatcher.close()
  expect(order).toEqual(['stickerAnalysis', 'recentSummary', 'eventConsolidation'])
})

it('refuses shutdown completion when either lane retains unconfirmed child cleanup', async () => {
  const f = fixture()
  const dispatcher = new RoleDispatcher(f.availability, { execute: vi.fn(), requireSettled: () => {} },
    { execute: vi.fn(), requireSettled: () => { throw new Error('analysis child still unconfirmed') } })
  await expect(dispatcher.close()).rejects.toThrow('analysis child still unconfirmed')
})

it('caps grouped analysis at five while foreground Chat completes on its own runner', async () => {
  const f=fixture(), inference=captureInference(f.store)
  let release!:()=>void, active=0, maximum=0
  const gate=new Promise<void>(resolve=>{release=resolve})
  const analyze=vi.fn(async()=>{active++;maximum=Math.max(maximum,active);await gate;active--;return 'analysis'})
  const dispatcher=new RoleDispatcher(f.availability,{execute:async()=> 'foreground'},Array.from({length:5},()=>({execute:analyze})))
  const jobs=Array.from({length:8},(_,index)=>dispatcher.execute(RoleRun.queuedChat(f.store,1,undefined,undefined,inference.recentSummary),
    {...f.options,analysisGroup:`group-${index%2}`},f.input,new AbortController().signal))
  await vi.waitFor(()=>expect(active).toBe(5))
  await expect(dispatcher.execute(f.run,f.options,f.input,new AbortController().signal)).resolves.toBe('foreground')
  expect(analyze).toHaveBeenCalledTimes(5)
  release();await Promise.all(jobs);await dispatcher.close();expect(maximum).toBe(5)
})

it('holds conflicting person writes outside the independent analysis runners', async()=>{
  const f=fixture(),inference=captureInference(f.store),order:string[]=[]
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const analyze=vi.fn(async(run:RoleRun)=>{order.push(run.snapshot.id);if(order.length===1)await gate;return 'done'})
  const dispatcher=new RoleDispatcher(f.availability,{execute:async()=> 'reply'},Array.from({length:5},()=>({execute:analyze})))
  const runs=Array.from({length:3},()=>RoleRun.queuedChat(f.store,1,undefined,undefined,inference.personSummary))
  const jobs=runs.map((run,index)=>dispatcher.execute(run,{...f.options,analysisGroup:`group-${index}`,analysisKeys:[index<2?'same-person':'other-person']},f.input,new AbortController().signal))
  await vi.waitFor(()=>expect(order).toEqual([runs[0]!.snapshot.id,runs[2]!.snapshot.id]))
  release();await Promise.all(jobs);await dispatcher.close()
  expect(order.at(-1)).toBe(runs[1]!.snapshot.id)
})

it('enforces five background permits and one independent foreground permit at provider admission',async()=>{
  const f=fixture(),scheduler=new ModelScheduler(f.availability)
  let release!:()=>void,active=0,maximum=0
  const gate=new Promise<void>(resolve=>{release=resolve})
  const jobs=Array.from({length:7},()=>scheduler.submit({model:f.run.snapshot.model,priority:'background',analysisGroup:'group',reserve:()=>{}},async()=>{
    active++;maximum=Math.max(maximum,active);await gate;active--;return 'analysis'
  }))
  await vi.waitFor(()=>expect(active).toBe(5))
  await expect(scheduler.submit({model:f.run.snapshot.model,priority:'chat',reserve:()=>{}},async()=> 'reply')).resolves.toBe('reply')
  release();await Promise.all(jobs);await scheduler.close();expect(maximum).toBe(5)
})

it('rechecks grouped admission after asynchronous preparation before reserving or sending',async()=>{
  const f=fixture(),scheduler=new ModelScheduler(f.availability)
  let release!:()=>void,entered!:()=>void,frozen=false
  const preparing=new Promise<void>(resolve=>{entered=resolve}),gate=new Promise<void>(resolve=>{release=resolve})
  const gateway={complete:vi.fn()},reserve=vi.fn()
  const inference=new CountedInference(scheduler,{gatewayURL:'http://127.0.0.1',apiKey:'',timeoutMs:1000,maxRequestBytes:100000,maxResponseBytes:100000},gateway)
  const result=inference.complete({model:f.run.snapshot.model,priority:'background',analysisGroup:'fixture-group',tools:[],structuredFinal:false,
    authorize:()=>{},reserve,record:()=>{},validateCalls:()=>{},beforeInference:()=>{if(frozen)throw new Error('Frozen group')},
    prepare:async body=>{entered();await gate;return body}},{model:f.run.snapshot.model,messages:[{role:'user',content:'fixture'}]},new AbortController().signal)
  const rejected=expect(result).rejects.toThrow('Frozen group')
  await preparing;frozen=true;release();await rejected
  expect(reserve).not.toHaveBeenCalled();expect(gateway.complete).not.toHaveBeenCalled();await scheduler.close()
})

it('round-robins queued groups while preserving each group FIFO order',async()=>{
  const f=fixture(),inference=captureInference(f.store),labels=new Map<string,string>(),order:string[]=[]
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const execute=async(run:RoleRun)=>{order.push(labels.get(run.snapshot.id)!);await gate;return 'done'}
  const dispatcher=new RoleDispatcher(f.availability,{execute:async()=> 'reply'},Array.from({length:5},()=>({execute})))
  const enqueue=(group:string,count:number)=>Array.from({length:count},(_,index)=>{
    const run=RoleRun.queuedChat(f.store,1,undefined,undefined,inference.recentSummary);labels.set(run.snapshot.id,`${group}${index}`)
    return dispatcher.execute(run,{...f.options,analysisGroup:group},f.input,new AbortController().signal)
  })
  const jobs=[...enqueue('A',8),...enqueue('B',3)]
  await vi.waitFor(()=>expect(order).toHaveLength(5));release();await Promise.all(jobs);await dispatcher.close()
  expect(order.slice(5)).toEqual(['B0','A5','B1','A6','B2','A7'])
})

it('ordinary background work occupies at most one of the five provider permits',async()=>{
  const f=fixture(),scheduler=new ModelScheduler(f.availability)
  let release!:()=>void,ordinary=0,maximum=0
  const gate=new Promise<void>(resolve=>{release=resolve})
  const jobs=Array.from({length:3},()=>scheduler.submit({model:f.run.snapshot.model,priority:'background',reserve:()=>{}},async()=>{
    ordinary++;maximum=Math.max(maximum,ordinary);await gate;ordinary--;return 'done'
  }))
  await vi.waitFor(()=>expect(ordinary).toBe(1));release();await Promise.all(jobs);await scheduler.close()
  expect(maximum).toBe(1)
})
