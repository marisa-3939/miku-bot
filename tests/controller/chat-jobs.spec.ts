import { InferenceFailure } from '../../src/inference-failure.ts'
/** Retry deadlines and checkpoints use fake clocks and isolated controller databases. */
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../../src/store.ts'
import { readChatJob, runChatJob, type ChatJob } from '../../src/chat-jobs.ts'
import { GatewayFailure } from '../../src/scheduler.ts'
import { BotError } from '../../src/config.ts'

const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close(); vi.useRealTimers() })
function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(100000)
  const store = new Store(':memory:'); stores.push(store)
  const signal = new AbortController().signal
  const input = { id: 'dispatch:reply', conversation: '100:private:200', epoch: 0, kind: 'reply' as const,
    model: store.settings().chatInference.chat.model, binding: { prompt: 'frozen' }, offsetsMs: [10000, 30000, 60000], signal, authorize: () => {} }
  return { store, input }
}

it('makes only three retries at offsets from the first failure and records exhaustion', async () => {
  const { store, input } = fixture(), attempts: number[] = []
  const result = runChatJob(store, input, async () => { attempts.push(Date.now()); throw new GatewayFailure('gateway_http_error',undefined,503) }).catch(error => error)
  await vi.advanceTimersByTimeAsync(9999); expect(attempts).toEqual([100000])
  await vi.advanceTimersByTimeAsync(1); expect(attempts).toEqual([100000, 110000])
  await vi.advanceTimersByTimeAsync(20000); expect(attempts).toEqual([100000, 110000, 130000])
  await vi.advanceTimersByTimeAsync(30000)
  expect(await result).toMatchObject({ code: 'CHAT_RETRIES_EXHAUSTED' })
  expect(attempts).toEqual([100000, 110000, 130000, 160000])
  expect(readChatJob(store, input.id)).toMatchObject({ state: 'failed', body: { retries: 3, firstFailure: 100000 } })
})

it('restores the original retry deadline and a completed result without dispatching it again', async () => {
  const { store, input } = fixture(), abort = new AbortController()
  const first = runChatJob(store, { ...input, signal: abort.signal }, async () => { throw new GatewayFailure('gateway_http_error',undefined,503) }).catch(error => error)
  await vi.advanceTimersByTimeAsync(3000); abort.abort(); await first
  const perform = vi.fn(async () => ['recovered'])
  const resumed = runChatJob(store, input, perform)
  await vi.advanceTimersByTimeAsync(6999); expect(perform).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1); expect(await resumed).toEqual(['recovered'])
  expect(readChatJob(store, input.id)?.body.retries).toBe(1)
  expect(await runChatJob(store, input, perform)).toEqual(['recovered'])
  expect(perform).toHaveBeenCalledOnce()
})

it('stops authorization failures and refuses changed frozen input', async () => {
  const { store, input } = fixture()
  await expect(runChatJob(store, input, async () => { throw new BotError('CHAT_CONTEXT_CLEARED', 'cleared') }))
    .rejects.toMatchObject({ code: 'CHAT_CONTEXT_CLEARED' })
  expect(readChatJob(store, input.id)?.state).toBe('cancelled')
  await expect(runChatJob(store, { ...input, binding: 'changed' }, async () => 'wrong'))
    .rejects.toMatchObject({ code: 'CHAT_JOB_CHANGED' })
})

it('supersedes only after the old attempt has settled and its deadline is reached', async () => {
  const { store, input } = fixture(), calls: number[] = []
  const result = runChatJob(store, { ...input, kind: 'recent', superseded: job =>
    job.body.firstFailure !== null && Date.now() >= job.body.firstFailure + 60000 }, async () => {
    calls.push(Date.now()); throw new GatewayFailure('gateway_http_error',undefined,503)
  }).catch(error => error)
  await vi.advanceTimersByTimeAsync(60000)
  expect(await result).toMatchObject({ code: 'CHAT_SUMMARY_SUPERSEDED' })
  expect(calls).toHaveLength(3)
})


it('restores the pending repair hint, 24k allowance and original deadline after shutdown',async()=>{
  const {store,input}=fixture(),abort=new AbortController()
  const first=runChatJob(store,{...input,signal:abort.signal},async()=>{throw new InferenceFailure({category:'output',code:'MODEL_OUTPUT_EXHAUSTED',stage:'content',issues:[{path:'$',requirement:'Output was truncated.'}],outputLimit:16384})}).catch(e=>e)
  await vi.advanceTimersByTimeAsync(3000);abort.abort();await first
  expect(readChatJob(store,input.id)?.body).toMatchObject({retries:1,nextAt:110000,retryState:{repairUsed:true,outputLimit:24576}})
  const perform=vi.fn(async (job:ChatJob)=>{expect(job.body.retryState).toMatchObject({repairUsed:true,outputLimit:24576,feedback:{code:'MODEL_OUTPUT_EXHAUSTED'}});return 'repaired'})
  const restored=runChatJob(store,input,perform)
  await vi.advanceTimersByTimeAsync(6999);expect(perform).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1);expect(await restored).toBe('repaired')
  expect(readChatJob(store,input.id)?.body.retryState).toEqual({version:1,repairUsed:true})
})
