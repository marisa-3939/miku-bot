import { validateOutput } from './inference-failure.ts'
/** Counted person-summary tasks share durable retry evidence with ordinary Chat analysis. */
import { z } from 'zod'
import { BotError, frozenSettingsSchema } from './config.ts'
import type { Store } from './store.ts'
import type { MetadataStore } from './model-state.ts'
import type { RoleDispatcher } from './role-dispatcher.ts'
import type { ChatMemoryRefresh, AnalysisWork } from './chat-memory.ts'
import { nativeMessageSchema } from './window-entries.ts'
import { PersonMemories, personCandidateSchema, personDescriptionSchema } from './person-memory.ts'
import { MemoryIdentities } from './memory-identities.ts'
import { captureInference } from './inference.ts'
import { resolvedInferenceSchema } from './inference-config.ts'
import { renderPrompt } from './functional-prompts.ts'
import { windowAccess, authorizeWindowAccess } from './window-augmentation.ts'
import { RoleRun } from './run-owner.ts'
import { runChatJob, saveChatJob } from './chat-jobs.ts'
import { ToolCoordinator } from './tool-coordinator.ts'
import { ToolBatchOwner, ToolOutcomeUnknown } from './tool-batches.ts'

const outputSchema = z.object({ people: z.array(personDescriptionSchema.extend({ person: z.string() }).strict()) }).strict()
const bodySchema = z.object({ settings: frozenSettingsSchema, inference: resolvedInferenceSchema, messages: z.array(nativeMessageSchema),
  candidates: z.array(personCandidateSchema), access: z.object({ namespace: z.string(), identities: z.number(), deletions: z.number() }).nullable(),
  attempt: z.number().int().nonnegative() }).strict()

/** Serializes each durable task while allowing unrelated conversations to use the shared analysis scheduler. */
export class PersonMemoryRuntime {
  readonly people: PersonMemories
  private running = new Map<string, Promise<void>>()
  /** Bind existing controller owners without scheduling inference.
   * @param store - Transactional person and task state.
   * @param metadata - Counted request and runtime evidence.
   * @param runtime - Existing Chat and analysis dispatcher.
   * @param allowed - Current conversation authorization check.
   * @param signal - Memory-runtime lifetime; epoch and identity checks fence obsolete conversation work.
   */
  constructor(private store: Store, private metadata: MetadataStore, private runtime: Pick<RoleDispatcher, 'execute'>,
    private allowed: (conversation: string) => boolean, private signal: AbortSignal) { this.people = new PersonMemories(store) }

  /** Summarize all qualifying people in frozen batches before the window slides.
   * @param input - Complete old window, original source rows and frozen model settings.
   * @returns Completion after successful commits or recorded exhausted tasks.
   */
  async refresh(input: ChatMemoryRefresh): Promise<void> {
    for (const id of this.prepare(input)) await this.execute(id)
  }
  /** Freeze independently schedulable batches without allocating model work. */
  prepare(input: ChatMemoryRefresh): string[] {
    const ids: string[] = []
    const settings = input.settings ?? this.store.settings()
    if (!settings.personMemory.enabled || !input.rows) return ids
    const identities = new MemoryIdentities(this.store), context = identities.context(input.conversation)
    for (const { message } of input.rows) if (message.direction === 'in' && message.sender !== message.selfId && !message.segments.some(s => s.type === 'system'))
      identities.observe(context.namespace, context.platform, message.sender, message.name)
    const candidates = this.people.candidates(input.conversation, input.rows, settings.personMemory)
    const inference = (input.inference ?? captureInference(this.store, settings)).personSummary
    const access = windowAccess(this.store, input.conversation)
    for (let start = 0; start < candidates.length; start += settings.personMemory.batchPeople) {
      const batch = candidates.slice(start, start + settings.personMemory.batchPeople), id = `people:${input.id}:${start}`
      if (!this.store.db.prepare('SELECT id FROM memory_tasks WHERE id=?').get(id)) {
        const body: z.infer<typeof bodySchema> = { settings, inference, candidates: batch, attempt: 0,
          access, messages: [...input.messages,
            { role: 'system', content: renderPrompt('person-summary', { tokens: settings.personMemory.tokens,
              people: JSON.stringify(batch), schema: JSON.stringify(z.toJSONSchema(outputSchema)),
              sources: JSON.stringify(input.rows.map(({seq,message}) => ({seq,id:message.id,account:message.sender,
                person: this.people.account(context.namespace,context.platform,message.sender)?.person ?? null}))) }, settings.functionalPrompts) }] }
        this.store.db.prepare('INSERT INTO memory_tasks VALUES(?,?,?,?,?,?,?,?,?,NULL)').run(id, context.namespace, input.conversation,
          'person', 'ready', input.epoch, input.through, Date.now(), JSON.stringify(body))
      }
      ids.push(id)
    }
    return ids
  }
  /** Resume explicitly queued person work, including administrator retries.
   * @returns Completion after each due task settles.
   */
  async resume(): Promise<void> {
    for (const row of this.store.db.prepare("SELECT id FROM memory_tasks WHERE kind='person' AND state IN ('ready','running') AND id NOT IN (SELECT json_extract(body,'$.memoryTask') FROM window_refresh_tasks WHERE json_extract(body,'$.memoryTask') IS NOT NULL) ORDER BY created_at,id").all())
      await this.execute(String(row.id))
  }
  /** A retry preserves frozen material and gets a distinct counted job identity.
   * @param id - Archived person-summary task.
   */
  retry(id: string): void {
    const row = this.store.db.prepare("SELECT body FROM memory_tasks WHERE id=? AND kind='person' AND state='archived'").get(id)
    if (!row) throw new BotError('MEMORY_RETRY_STATE', 'Only an archived person task can be retried')
    const body = bodySchema.parse(JSON.parse(String(row.body)))
    body.attempt++
    this.store.db.prepare("UPDATE memory_tasks SET state='ready',body=?,error=NULL WHERE id=?").run(JSON.stringify(body), id)
  }
  execute(id: string, analysis?: AnalysisWork): Promise<void> {
    const active = this.running.get(id)
    if (active) return active
    const work = this.executeNow(id, analysis)
    this.running.set(id, work)
    void work.finally(() => this.running.delete(id)).catch((_error: unknown) => { /* The awaiting refresh or maintenance owner reports the failure. */ })
    return work
  }
  private async executeNow(id: string, analysis?: AnalysisWork): Promise<void> {
    const row = this.store.db.prepare('SELECT * FROM memory_tasks WHERE id=?').get(id)
    if (!row || !['ready','running'].includes(String(row.state))) return
    const body = bodySchema.parse(JSON.parse(String(row.body))), conversation = String(row.conversation), namespace = String(row.namespace)
    const signal=analysis?AbortSignal.any([this.signal,analysis.signal]):this.signal
    const authorize = () => {
      signal.throwIfAborted()
      if (!this.allowed(conversation) || !this.store.settings().personMemory.enabled || this.store.contextEpoch(conversation) !== Number(row.epoch))
        throw new BotError('PERSON_MEMORY_ACCESS_CHANGED', 'Person task no longer belongs to an active conversation')
      authorizeWindowAccess(this.store, conversation, body.access)
    }
    try {
      authorize()
      for (const candidate of body.candidates) if ((this.people.get(namespace, candidate.person)?.revision ?? 0) !== candidate.revision)
        throw new BotError('PERSON_MEMORY_CONFLICT', 'Person memory changed before this task could commit')
      this.store.db.prepare("UPDATE memory_tasks SET state='running' WHERE id=?").run(id)
      const validate=(raw:unknown)=>validateOutput(()=>{
      const value = outputSchema.parse(JSON.parse(z.string().parse(raw)))
        const expected = new Set(body.candidates.map(person => person.person)), actual = value.people.map(person => person.person)
        if (actual.length !== expected.size || new Set(actual).size !== actual.length || actual.some(person => !expected.has(person)))
          throw new BotError('PERSON_MEMORY_OUTPUT_INVALID', 'Return exactly the selected people once each')
        return value
      })
      const result = outputSchema.parse(await runChatJob(this.store, { id: `${id}:${body.attempt}`, conversation, epoch: Number(row.epoch), kind: 'memory',
        model: body.inference.model, binding: body, offsetsMs: body.settings.chatRetry.offsetsMs, signal, authorize,
        ...(analysis ? {beforeAttempt:analysis.beforeDispatch,waitSignal:analysis.waitSignal} : {}) }, async job => {
        const owner = job.body.runId === null ? RoleRun.queuedChat(this.store, 1, conversation, undefined, body.inference) : RoleRun.recover(this.store, job.body.runId)
        job.body.runId = owner.snapshot.id; saveChatJob(this.store, job)
        const tools = new ToolCoordinator(this.metadata, new ToolBatchOwner(this.metadata, 1, 'ordered'), owner.snapshot.id, [])
        const cached=owner.snapshot.state==='completed'&&!job.body.retryState?.feedback
      if (!cached && (job.body.retries || owner.snapshot.state !== 'ready')) owner.retryChat(tools)
        const raw = cached ? owner.snapshot.final : await this.runtime.execute(owner,
          { coordinator: tools, authorize, queuedChat: true, analysisDependency: true, analysisKeys: body.candidates.map(candidate => `person:${namespace}:${candidate.person}`),
            ...(analysis ? {analysisGroup:analysis.group,beforeDispatch:analysis.beforeDispatch} : {}),
            validateResult:raw=>{validate(raw)}, prepare: request => ({ ...request, messages: body.messages.map(message => ({ ...message })) }) },
          { prompt: renderPrompt('memory-task'), text: renderPrompt('memory-task'), images: true }, signal)
        return validate(raw)
      }))
      authorize()
      this.store.transaction(() => {
        authorize()
        for (const value of result.people) {
          const candidate = body.candidates.find(person => person.person === value.person)!
          this.people.save(namespace, value.person, candidate.revision, { description: value.description, impression: value.impression,
            recentChange: value.recentChange }, candidate.through, 'summary', { conversation, through: Number(row.through_seq) })
        }
        this.store.db.prepare("UPDATE memory_tasks SET state='completed',error=NULL WHERE id=?").run(id)
      })
    } catch (error) {
      if (signal.aborted || error instanceof ToolOutcomeUnknown || error instanceof AggregateError || error instanceof BotError && /UNKNOWN|CLEANUP|CHECKPOINT|INTERRUPTED|LEASE/.test(error.code)) throw error
      const code = error instanceof BotError ? error.code : 'PERSON_MEMORY_FAILED'
      if (analysis && (analysis.waitSignal.aborted || code === 'REFRESH_GROUP_FROZEN')) {
        this.store.db.prepare("UPDATE memory_tasks SET state='frozen',error=? WHERE id=? AND state<>'completed'").run('REFRESH_GROUP_FROZEN',id); throw error
      }
      this.store.db.prepare("UPDATE memory_tasks SET state=?,error=? WHERE id=?").run(code === 'PERSON_MEMORY_ACCESS_CHANGED' ? 'cancelled'
        : code === 'PERSON_MEMORY_CONFLICT' ? 'superseded' : 'archived', code, id)
      this.store.audit('person_memory_task_failed', { conversation, task: id, code })
    }
  }
}
