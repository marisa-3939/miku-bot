/** Durable Chat model work waits outside runtime slots and retains its retry clock across restarts. */
import { z } from 'zod'
import { deliveredReplySchema } from './speech.ts'
import { BotError, digest } from './config.ts'
import type { Store } from './store.ts'
import { ToolBatchRejected, ToolOutcomeUnknown } from './tool-batches.ts'
import { providerFailure, retryStateSchema, type RetryState } from './inference-failure.ts'

/** Wait without retaining runtime resources; cancellation always removes its timer and listener.
 * @param milliseconds - Remaining delay, clamped by the caller to zero when overdue.
 * @param signal - Controller lifetime.
 * @returns Completion at the deadline, or cancellation.
 */
export function waitForChat(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, milliseconds)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

const jobSchema = z.object({ inputHash: z.string(), model: z.string(), runId: z.string().nullable(),
  firstFailure: z.number().nullable(), retries: z.number().int().nonnegative(), nextAt: z.number().nullable(),
  retryState: retryStateSchema.optional(), result: z.unknown().optional(), error: z.string().nullable() }).strict()
/** Persisted inference work; results are committed separately from conversation memory. */
export interface ChatJob {
  id: string
  conversation: string
  epoch: number
  kind: 'reply' | 'history' | 'recent' | 'memory' | 'sticker' | 'storyDiary'
  state: 'ready' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'superseded'
  body: z.infer<typeof jobSchema>
}

/** Read a validated queue entry.
 * @param store - Controller database.
 * @param id - Stable controller-selected work identity.
 * @returns The entry, or null before admission.
 */
export function readChatJob(store: Store, id: string): ChatJob | null {
  const row = store.db.prepare('SELECT * FROM chat_jobs WHERE id=?').get(id)
  if (!row) return null
  return { id: String(row.id), conversation: String(row.conversation), epoch: Number(row.epoch),
    kind: z.enum(['reply', 'history', 'recent', 'memory', 'sticker', 'storyDiary']).parse(row.kind),
    state: z.enum(['ready', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'superseded']).parse(row.state),
    body: jobSchema.parse(JSON.parse(String(row.body))) }
}

/** Save controller-owned queue progress without changing the immutable work identity.
 * @param store - Controller database.
 * @param job - Validated work and progress.
 */
export function saveChatJob(store: Store, job: ChatJob): void {
  store.db.prepare(`INSERT INTO chat_jobs VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,body=excluded.body`)
    .run(job.id, job.conversation, job.epoch, job.kind, job.state, JSON.stringify(jobSchema.parse(job.body)))
}

/** Execute a frozen inference operation with three durable retry deadlines.
 * @param store - Queue owner.
 * @param input - Immutable identity, model, cancellation and retry policy.
 * @param perform - One attempt; must release its runtime and settle tools before rejecting.
 * @returns The completed result, including a result recovered after restart.
 */
export async function runChatJob(store: Store, input: {
  id: string; conversation: string; epoch: number; kind: ChatJob['kind']; model: string; binding: unknown;
  offsetsMs: readonly number[]; signal: AbortSignal; authorize: () => void;
  superseded?: (job: ChatJob) => boolean;
  beforeAttempt?: () => void; waitSignal?: AbortSignal;
  retryAllowed?: () => boolean;
}, perform: (job: ChatJob) => Promise<unknown>): Promise<unknown> {
  const hash = digest(input.binding)
  const job = readChatJob(store, input.id) ?? { id: input.id, conversation: input.conversation, epoch: input.epoch,
    kind: input.kind, state: 'ready', body: { inputHash: hash, model: input.model, runId: null,
      firstFailure: null, retries: 0, nextAt: null, error: null, retryState:{version:1,repairUsed:false} } } satisfies ChatJob
  if (job.body.inputHash !== hash || job.body.model !== input.model || job.epoch !== input.epoch)
    throw new BotError('CHAT_JOB_CHANGED', 'Queued Chat input changed; inspect the retained request')
  if (job.state === 'completed') return job.body.result
  if (job.state === 'failed') throw new BotError('CHAT_RETRIES_EXHAUSTED', job.body.error ?? 'Chat retries were exhausted')
  if (['failed', 'cancelled', 'superseded'].includes(job.state))
    throw new BotError(job.state === 'superseded' ? 'CHAT_SUMMARY_SUPERSEDED' : 'CHAT_JOB_STOPPED', job.body.error ?? job.state)
  job.body.retryState ??= {version:1,repairUsed:job.body.retries>0}
  saveChatJob(store, job)
  const authorize = () => {
    try { input.authorize() }
    catch (error) {
      job.state = 'cancelled'; job.body.error = error instanceof Error ? error.message : 'CHAT_ACCESS_DENIED'
      saveChatJob(store, job); throw error
    }
  }
  let recoveredCompletedResult=false
  for (;;) {
    input.signal.throwIfAborted()
    authorize()
    if (input.superseded?.(job)) {
      job.state = 'superseded'; saveChatJob(store, job)
      throw new BotError('CHAT_SUMMARY_SUPERSEDED', 'A newer complete Chat window superseded this summary')
    }
    input.beforeAttempt?.()
    if (job.body.nextAt !== null) await waitForChat(Math.max(0, job.body.nextAt - Date.now()), input.waitSignal ? AbortSignal.any([input.signal, input.waitSignal]) : input.signal)
    input.beforeAttempt?.()
    input.signal.throwIfAborted(); authorize()
    if (input.superseded?.(job)) {
      job.state = 'superseded'; saveChatJob(store, job)
      throw new BotError('CHAT_SUMMARY_SUPERSEDED', 'A newer complete Chat window superseded this summary')
    }
    job.state = 'running'; saveChatJob(store, job)
    try {
      const result = await perform(job)
      input.signal.throwIfAborted(); input.authorize()
      if (input.superseded?.(job)) {
        job.state = 'superseded'; saveChatJob(store, job)
        throw new BotError('CHAT_SUMMARY_SUPERSEDED', 'A newer window replaced the settled summary')
      }
      job.body.retryState = {version:1,repairUsed:job.body.retryState?.repairUsed ?? false}
      job.body.result = result; job.body.nextAt = null; job.body.error = null; job.state = 'completed'
      saveChatJob(store, job)
      return result
    } catch (error) {
      const delivered = readChatJob(store,input.id)
      if (delivered?.state === 'completed' && deliveredReplySchema.safeParse(delivered.body.result).success) throw error
      if (input.signal.aborted) throw error // Shutdown retains the retry deadline and completed stage results.
      const code = error instanceof BotError ? error.code : error instanceof Error ? error.message : 'CHAT_MODEL_FAILED'
      job.body.error = code
      if (input.retryAllowed && !input.retryAllowed()) {
        job.state = 'failed'; job.body.nextAt = null; saveChatJob(store, job); throw error
      }
      if (code === 'CHAT_SUMMARY_SUPERSEDED') { job.state = 'superseded'; saveChatJob(store, job); throw error }
      if (error instanceof AggregateError || error instanceof ToolBatchRejected || error instanceof ToolOutcomeUnknown ||
        error instanceof BotError && /READ_ONLY|CLEARED|DENIED|CHANGED|APPROVAL|CLEANUP|UNKNOWN|FROZEN|BUDGET|CHECKPOINT|INTERRUPTED|LEASE|STOPPED/.test(error.code)) {
        job.state = 'cancelled'; saveChatJob(store, job); throw error
      }
      job.body.retryState=readChatJob(store,input.id)?.body.retryState ?? job.body.retryState
      const diagnostic = providerFailure(error)
      // Recover a validated completed model result once after a local commit interruption, without another inference.
      const completed=job.body.runId===null?null:z.object({state:z.literal('completed'),activeCall:z.null(),final:z.unknown()}).loose().safeParse(store.getMeta(`role.run.${job.body.runId}`,null))
      if(job.kind!=='reply'&&!diagnostic&&!recoveredCompletedResult&&completed?.success&&completed.data.final!==undefined){
        recoveredCompletedResult=true;continue
      }
      const retry: RetryState = job.body.retryState ?? {version:1,repairUsed:job.body.retries>0}
      if (!diagnostic || diagnostic.category === 'output' && retry.repairUsed) {
        if(diagnostic?.category==='output'){retry.feedback=diagnostic;job.body.retryState=retry}
        job.state='failed';job.body.nextAt=null;saveChatJob(store,job);throw error
      }
      job.body.firstFailure ??= Date.now()
      const offset = input.offsetsMs[job.body.retries]
      if (offset === undefined || job.body.retries >= 3) {
        job.state = 'failed'; job.body.nextAt = null; saveChatJob(store, job)
        throw new BotError('CHAT_RETRIES_EXHAUSTED', `Chat ${job.kind} failed after ${input.offsetsMs.length} retries: ${code}`, { cause: error })
      }
      if (diagnostic.category === 'output') {
        retry.repairUsed=true;retry.feedback=diagnostic
        if (diagnostic.code==='MODEL_OUTPUT_EXHAUSTED' && diagnostic.outputLimit===16384 && job.kind!=='sticker') retry.outputLimit=24576
      }
      job.body.retryState=retry
      job.body.retries++
      job.body.nextAt = job.body.firstFailure + offset
      job.state = 'waiting'; saveChatJob(store, job)
      store.audit('chat_retry_wait', { id: job.id, kind: job.kind, retry: job.body.retries, nextAt: job.body.nextAt, code })
    }
  }
}
