import { validateOutput } from './inference-failure.ts'
import { windowRefreshFor } from './window-refresh.ts'
import { captureInference } from './inference.ts'
import { inferenceSnapshotSchema } from './inference-config.ts'
/** Counted event extraction and bounded consolidation retain frozen work across restarts. */
import { z } from 'zod'
import { renderPrompt } from './functional-prompts.ts'
import { BotError, digest, frozenSettingsSchema } from './config.ts'
import type { Store } from './store.ts'
import { conversationMessageSchema } from './chat-window.ts'
import { EventMemory, eventSchema, extractionSchema, type MemoryEvent } from './event-memory.ts'
import type { ChatMemoryRefresh, AnalysisWork } from './chat-memory.ts'
import { readChatMemory, chatMemorySchema, projectChatMemory } from './chat-memory.ts'
import { projectConversationHistory, activeConversationContext, staticRuntimeContext, type NativeMessage } from './conversation-context.ts'
import { activeChatPreset, chatPresetLayers } from './chat-presets.ts'
import { captureMasterTemplate } from './master-template.ts'
import { RoleRun } from './run-owner.ts'
import { runChatJob, saveChatJob } from './chat-jobs.ts'
import { ToolCoordinator } from './tool-coordinator.ts'
import { ToolBatchOwner } from './tool-batches.ts'
import type { MetadataStore } from './model-state.ts'
import type { RoleDispatcher } from './role-dispatcher.ts'
import type { IdentityNotify } from './memory-identities.ts'
import { PersonMemoryRuntime } from './person-memory-runtime.ts'

const scenePromptIds = { owner_private: 'event-scene-owner_private', other_private: 'event-scene-other_private', group: 'event-scene-group', social: 'event-scene-social' } as const

const taskBodySchema = z.object({ inference: inferenceSnapshotSchema.optional(), model: z.string(), messages: z.array(z.object({ role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(z.record(z.string(), z.unknown())), z.null()]) }).strict()
    .transform((message): NativeMessage => message)),
  rows: z.array(z.object({ seq: z.number(), message: conversationMessageSchema }).strict()), previous: z.array(eventSchema),
  protocol: z.literal(2).optional(), recoveryOf: z.string().optional(), repair: z.object({ raw: z.string(), issues: z.string() }).optional(),
  settings: frozenSettingsSchema.optional(), settingsRevision: z.number().int().nonnegative().optional(),
  result: z.unknown().optional(), after: z.number().int().nonnegative().default(0), attempt: z.number().int().nonnegative().default(0),
  middle: z.object({ memory: chatMemorySchema, revision: z.number().int().nonnegative(), from: z.number() }).optional() }).strict()
const consolidationSchema = z.object({ links: z.array(z.object({ a: z.string(), b: z.string(),
  kind: z.enum(['followup', 'correction', 'related']), evidence: z.array(z.string()).min(1) }).strict()),
  merges: z.array(z.object({ keep: z.string(), remove: z.string(), facts: z.string().min(1).max(12000), actualFeelings: z.string().max(12000), reflectionFeelings: z.string().max(12000),
    evidence: z.array(z.string()).min(1) }).strict()) }).strict()
/** Frozen work row, owned by one serial controller maintenance operation. */
type MemoryTask = { id: string; namespace: string; conversation: string; kind: string; state: string; epoch: number;
  through_seq: number; body: z.infer<typeof taskBodySchema> }

/** Own counted inference and lifecycle ordering; a failed cycle never commits cooling. */
export class MemoryRuntime {
  readonly people: PersonMemoryRuntime
  /** Adapter-selected private notification; absent transports cannot bind identities. */
  notify: IdentityNotify | undefined
  readonly events: EventMemory
  private lifetime = new AbortController()
  private ticking: Promise<void> = Promise.resolve()
  private extracting = new Map<string, Promise<void>>()
  constructor(readonly store: Store, private metadata: MetadataStore, private runtime: Pick<RoleDispatcher, 'execute'>,
    private allowed: (conversation: string) => boolean) {
    // These legacy tasks have no frozen sliding generation or reply receipt.
    store.db.prepare(`UPDATE memory_tasks SET state='archived',error='PARTICIPATION_REQUIRED'
      WHERE kind='middle' AND state IN ('ready','running','frozen')`).run()
    this.events = new EventMemory(store)
    this.people = new PersonMemoryRuntime(store, metadata, runtime, allowed, this.lifetime.signal)
  }

  /** Resolve internal main/debug scenes and seed extraction at the current retained window. */
  syncContexts(): void {
    for (const row of this.store.db.prepare("SELECT id,kind FROM companion_conversations WHERE adapter='internal' AND state='active'").all()) {
      const conversation = String(row.id), namespace = row.kind === 'debug' ? `debug:${conversation}` : 'main'
      this.events.identities.register({ conversation, namespace, platform: 'internal', kind: 'private', peer: 'internal:owner', adapter: 'internal' })
      this.events.identities.owner(namespace, 'internal', 'internal:owner')
      this.seed(conversation)
    }
  }
  /** Seed only once; retained history may provide context, while older history is not backfilled. */
  seed(conversation: string): void {
    if (this.store.db.prepare('SELECT conversation FROM memory_cursors WHERE conversation=?').get(conversation)) return
    const context = this.events.identities.context(conversation)
    const floor = this.store.db.prepare('SELECT min(seq) n FROM chat_projections WHERE conversation=? AND generation=(SELECT generation FROM chat_windows WHERE conversation=?)')
      .get(conversation, conversation)?.n
    const fallback = this.store.db.prepare('SELECT min(seq) n FROM (SELECT seq FROM context_messages WHERE conversation=? ORDER BY seq DESC LIMIT ?)')
      .get(conversation, this.store.settings().chatContext.retainedMessages)?.n
    this.store.db.prepare('INSERT INTO memory_cursors VALUES(?,?,NULL,?)').run(conversation, Math.max(0, Number(floor ?? fallback ?? 1) - 1), Date.now())
    this.store.db.prepare('INSERT OR IGNORE INTO memory_progress VALUES(?,?)').run(conversation, Math.max(0, Number(floor ?? fallback ?? 1) - 1))
    this.store.db.prepare('INSERT OR IGNORE INTO memory_cycles VALUES(?,?,0)').run(context.namespace, Date.now() + this.store.settings().eventMemory.consolidationMs)
  }
  private task(id: string): MemoryTask {
    const row = this.store.db.prepare('SELECT * FROM memory_tasks WHERE id=?').get(id)
    if (!row) throw new BotError('MEMORY_TASK_MISSING', 'Memory task was not registered')
    return { id, namespace: String(row.namespace), conversation: String(row.conversation), kind: String(row.kind),
      state: String(row.state), epoch: Number(row.epoch), through_seq: Number(row.through_seq),
      body: taskBodySchema.parse(JSON.parse(String(row.body))) }
  }
  private async infer(task: MemoryTask, schema: z.ZodType, commit?: (result: unknown) => void, analysisDependency = false, analysis?: AnalysisWork, validate?: (result: unknown) => void): Promise<unknown> {
    const kind = z.enum(['extract', 'consolidate']).parse(task.kind)
    this.store.db.prepare("UPDATE memory_tasks SET state='running' WHERE id=? AND state='ready'").run(task.id)
    const signal = analysis?AbortSignal.any([this.lifetime.signal,analysis.signal]):this.lifetime.signal, conversation = task.conversation
    const key = kind === 'extract' ? 'eventExtraction' : 'eventConsolidation'
    const inference = task.body.inference?.[key] ?? { ...captureInference(this.store, task.body.settings ?? this.store.settings())[key], model: task.body.model }
    const authorize = () => {
      signal.throwIfAborted()
      if (!this.store.settings().eventMemory.enabled || !this.allowed(conversation) || this.store.contextEpoch(conversation) !== task.epoch)
        throw new BotError('MEMORY_ACCESS_DENIED', 'Memory work no longer belongs to an active conversation')
    }
    const decode = (raw:unknown) => validateOutput(()=>{
        let decoded: unknown = JSON.parse(z.string().parse(raw))
        if (task.kind === 'extract' && task.body.protocol !== 2) {
          const legacy = z.object({ create: z.array(z.object({ body: z.string() }).loose()),
            update: z.array(z.object({ id: z.string(), revision: z.number(), event: z.object({ body: z.string() }).loose() })),
            withdraw: z.array(z.object({ id: z.string(), revision: z.number() })) }).strict().parse(decoded)
          const upgrade = ({ body, ...rest }: { body: string; [key: string]: unknown }) => ({ ...rest, facts: body, actualFeelings: '', reflectionFeelings: '' })
          decoded = { ...legacy, create: legacy.create.map(upgrade), update: legacy.update.map(item => ({ ...item, event: upgrade(item.event) })) }
        }
        if (task.kind === 'consolidate' && task.body.protocol !== 2) {
          const legacy = z.object({ links: z.array(z.unknown()), merges: z.array(z.object({body:z.string()}).loose()) }).strict().parse(decoded)
          decoded = { ...legacy, merges: legacy.merges.map(({body,...rest}) => ({...rest,facts:body,actualFeelings:'',reflectionFeelings:''})) }
        }
        const result = schema.parse(decoded)
        validate?.(result)
        return result
    })
    return runChatJob(this.store, { id: `${task.id}:${task.body.attempt}`, conversation, epoch: task.epoch,
      kind: 'memory', model: inference.model, binding: { messages: task.body.messages, suffix: '', inference },
      offsetsMs: (task.body.settings ?? this.store.settings()).chatRetry.offsetsMs, signal, authorize,
      ...(analysis ? {beforeAttempt:analysis.beforeDispatch,waitSignal:analysis.waitSignal} : {}) }, async job => {
      const owner = job.body.runId === null ? RoleRun.queuedChat(this.store, 1, conversation, undefined, inference) : RoleRun.recover(this.store, job.body.runId)
      job.body.runId = owner.snapshot.id; saveChatJob(this.store, job)
      const tools = new ToolCoordinator(this.metadata, new ToolBatchOwner(this.metadata, 1, 'ordered'), owner.snapshot.id, [])
      const cached=owner.snapshot.state==='completed'&&!job.body.retryState?.feedback
      if (!cached && (job.body.retries || owner.snapshot.state !== 'ready')) owner.retryChat(tools)
      const raw = cached ? owner.snapshot.final : await this.runtime.execute(owner,
        { coordinator: tools, authorize, queuedChat: true, analysisDependency, analysisKeys:[`events:${conversation}`],
          ...(analysis ? {analysisGroup:analysis.group,beforeDispatch:analysis.beforeDispatch} : {}), validateResult:raw=>{decode(raw)}, prepare: body => ({ ...body, messages: task.body.messages.map(message => ({ ...message })) }) },
        { prompt: renderPrompt('memory-task'), text: renderPrompt('memory-task'), images: true }, signal)
      const result=decode(raw)
      authorize();commit?.(result)
      return result
    })
  }
  /** Extract events from a frozen complete window before ordinary threshold trimming. */
  refresh(input: ChatMemoryRefresh, analysis?: AnalysisWork): Promise<void> {
    return this.serialize(input.conversation, () => this.refreshNow(input, analysis))
  }
  private serialize(conversation: string, perform: () => Promise<void>): Promise<void> {
    const prior = this.extracting.get(conversation) ?? Promise.resolve()
    const work = prior.catch((_error: unknown) => { /* The earlier operation retains its durable failure record. */ }).then(perform)
    this.extracting.set(conversation, work)
    void work.finally(() => { if (this.extracting.get(conversation) === work) this.extracting.delete(conversation) })
      .catch((_error: unknown) => { /* The awaiting caller reports this operation's failure. */ })
    return work
  }
  private async refreshNow(input: ChatMemoryRefresh, analysis?: AnalysisWork): Promise<void> {
    const settings = input.settings ?? this.store.settings()
    if (!settings.eventMemory.enabled) return
    const context = this.events.identities.context(input.conversation)
    this.seed(input.conversation)
    const cursor = this.store.db.prepare('SELECT * FROM memory_cursors WHERE conversation=?').get(input.conversation)!
    if (Number(cursor.through_seq) >= input.through) return
    const id = `events:v2:${digest({ conversation: input.conversation, epoch: input.epoch, through: input.through })}`
    if (!this.store.db.prepare('SELECT id FROM memory_tasks WHERE id=?').get(id)) {
      const rows = this.store.db.prepare('SELECT seq,body FROM context_messages WHERE conversation=? AND seq>=? AND seq<=? ORDER BY seq')
        .all(input.conversation, input.from, input.through).map(row => ({ seq: Number(row.seq), message: conversationMessageSchema.parse(JSON.parse(String(row.body))) }))
      for (const row of rows) this.events.identities.observe(context.namespace, context.platform, row.message.sender, row.message.name)
      const previous = cursor.last_task ? this.store.db.prepare('SELECT body FROM memory_events WHERE conversation=? AND json_extract(body,\'$.task\')=? AND status<>\'merged\'')
        .all(input.conversation, String(cursor.last_task)).map(row => eventSchema.parse(JSON.parse(String(row.body)))) : []
      const instruction: NativeMessage = { role: 'system', content: renderPrompt('event-extraction', { scenePolicy: renderPrompt(scenePromptIds[this.events.identities.scene(input.conversation)]), after: Math.max(Number(cursor.through_seq), Number(this.store.db.prepare('SELECT scheduled_seq FROM memory_progress WHERE conversation=?').get(input.conversation)?.scheduled_seq ?? 0)), previous: JSON.stringify(previous), messageOrder: JSON.stringify(rows.map(row => ({ id: row.message.id, seq: row.seq }))), schema: JSON.stringify(z.toJSONSchema(extractionSchema)) }, settings.functionalPrompts) }
      this.store.db.prepare('INSERT INTO memory_tasks VALUES(?,?,?,?,?,?,?,?,?,NULL)').run(id, context.namespace, input.conversation,
        'extract', 'ready', input.epoch, input.through, Date.now(), JSON.stringify({
          protocol: 2, settings, settingsRevision: input.settingsRevision ?? this.store.settingsRevision(), inference: input.inference ?? captureInference(this.store, settings),
          model: captureInference(this.store, settings).eventExtraction.model,
          messages: [...input.messages, instruction], rows, previous, after: Math.max(Number(cursor.through_seq), Number(this.store.db.prepare('SELECT scheduled_seq FROM memory_progress WHERE conversation=?').get(input.conversation)?.scheduled_seq ?? 0)), attempt: 0 }))
    }
    await this.executeExtraction(this.task(id), true, analysis)
    if (analysis && this.task(id).state !== 'completed') throw new BotError(String(this.store.db.prepare('SELECT error FROM memory_tasks WHERE id=?').get(id)?.error??'REFRESH_EXTRACTION_FAILED'), 'The grouped extraction did not complete')
    this.store.db.prepare('INSERT INTO memory_progress VALUES(?,?) ON CONFLICT(conversation) DO UPDATE SET scheduled_seq=max(scheduled_seq,excluded.scheduled_seq)').run(input.conversation,input.through)
  }
  private async executeExtraction(task: MemoryTask, analysisDependency = false, analysis?: AnalysisWork): Promise<void> {
    if (['completed', 'archived', 'cancelled'].includes(task.state)) return
    this.store.db.prepare("UPDATE memory_tasks SET state='running' WHERE id=?").run(task.id)
    try {
      const commit = (result: unknown) => this.events.extract(task.id, task.conversation, result, task.body.rows, task.body.previous, task.through_seq, Date.now(), task.body.after)
      const result = await this.infer(task, extractionSchema, commit, analysisDependency, analysis, result=>{
        this.events.extract(task.id,task.conversation,result,task.body.rows,task.body.previous,task.through_seq,Date.now(),task.body.after,true)
      })
      const rows = task.body.rows
      this.events.extract(task.id, task.conversation, result, rows, task.body.previous, task.through_seq, Date.now(), task.body.after)
      this.store.db.prepare('UPDATE memory_gaps SET recovered_by=?,recovered_at=? WHERE task=? AND recovered_at IS NULL').run(task.id, Date.now(), task.body.recoveryOf ?? task.id)
    } catch (error) {
      if (this.lifetime.signal.aborted || analysis?.signal.aborted) throw error
      if (analysis && (analysis.waitSignal.aborted || error instanceof BotError && error.code === 'REFRESH_GROUP_FROZEN')) {
        this.store.db.prepare("UPDATE memory_tasks SET state='frozen',error='REFRESH_GROUP_FROZEN' WHERE id=?").run(task.id); throw error
      }
      this.store.db.prepare("UPDATE memory_tasks SET state='archived',error=? WHERE id=?")
        .run(error instanceof BotError ? error.code : 'MEMORY_EXTRACTION_FAILED', task.id)
      this.store.db.prepare('INSERT OR IGNORE INTO memory_gaps VALUES(?,?,?,?,NULL,NULL)').run(task.id, task.conversation, task.body.rows[0]?.seq ?? 0, task.through_seq)
      this.store.audit('memory_task_archived', { task: task.id, conversation: task.conversation })
    }
  }
  /** Reset a sealed job explicitly; source and model input remain frozen. */
  retry(id: string): void {
    const kind = this.store.db.prepare('SELECT kind FROM memory_tasks WHERE id=?').get(id)?.kind
    if (kind === 'middle') throw new BotError('PARTICIPATION_REQUIRED', 'Legacy middle summaries have no confirmed sliding reply')
    const grouped=this.store.db.prepare("SELECT group_id FROM window_refresh_tasks WHERE json_extract(body,'$.memoryTask')=? LIMIT 1").get(id)
    if(grouped){const owner=windowRefreshFor(this.store);if(!owner)throw new BotError('REFRESH_OWNER_MISSING','The analysis group owner is unavailable');owner.retry(String(grouped.group_id));return}
    if (kind === 'person') { this.people.retry(id); return }
    const task = this.task(id)
    if (task.state !== 'archived') throw new BotError('MEMORY_RETRY_STATE', 'Only archived tasks can be retried')
    task.body.attempt++
    this.store.db.prepare("UPDATE memory_tasks SET state='ready',body=?,error=NULL WHERE id=?").run(JSON.stringify(task.body), id)
  }
  /** Rebuild a sealed extraction with the current protocol while retaining its frozen history.
   * @param id - Archived extraction task.
   * @returns Successor task identity; repeated requests reuse it.
   */
  recover(id: string): string {
    const old = this.task(id)
    if (old.kind !== 'extract' || old.state !== 'archived') throw new BotError('MEMORY_RETRY_STATE', 'Recovery requires an archived extraction')
    const successor = `${id}:protocol2`
    if (this.store.db.prepare('SELECT id FROM memory_tasks WHERE id=?').get(successor)) return successor
    const settings = this.store.settings()
    const body = { ...old.body, settings, inference: captureInference(this.store, settings), protocol: 2 as const, recoveryOf: id, repair: undefined, attempt: 0,
      model: captureInference(this.store, settings).eventExtraction.model,
      messages: [...old.body.messages.slice(0,-1), { role: 'system' as const, content: renderPrompt('event-extraction', {
        scenePolicy: renderPrompt(scenePromptIds[this.events.identities.scene(old.conversation)]), after: old.body.after,
        previous: JSON.stringify(old.body.previous), messageOrder: JSON.stringify(old.body.rows.map(row => ({ id: row.message.id, seq: row.seq }))),
        schema: JSON.stringify(z.toJSONSchema(extractionSchema)) }, settings.functionalPrompts) }] }
    this.store.db.prepare('INSERT INTO memory_tasks VALUES(?,?,?,?,?,?,?,?,?,NULL)').run(successor,old.namespace,old.conversation,'extract','ready',old.epoch,old.through_seq,Date.now(),JSON.stringify(body))
    return successor
  }
  /** Process due quiet tails before consolidation; no synthetic user reply is generated. */
  tick(now = Date.now(), catchUp?: { conversation: string; through: number }): Promise<void> {
    const work = this.ticking.catch((_error: unknown) => { /* The caller retains the failed cycle evidence. */ }).then(() => this.tickNow(now,catchUp))
    this.ticking = work
    return work
  }
  private async tickNow(now: number, catchUp?: { conversation: string; through: number }): Promise<void> {
    await this.people.resume()
    if (!this.store.settings().eventMemory.enabled) return
    this.syncContexts()
    for (const row of this.store.db.prepare("SELECT id,conversation FROM memory_tasks WHERE kind='extract' AND state IN ('ready','running') AND id NOT IN (SELECT json_extract(body,'$.memoryTask') FROM window_refresh_tasks WHERE json_extract(body,'$.memoryTask') IS NOT NULL) ORDER BY created_at").all())
      await this.serialize(String(row.conversation), () => this.executeExtraction(this.task(String(row.id))))
    for (const row of this.store.db.prepare('SELECT conversation FROM memory_contexts').all()) {
      const conversation = String(row.conversation)
      if (this.store.db.prepare("SELECT 1 FROM window_refresh_groups WHERE conversation=? AND applied_at IS NULL AND state<>'cancelled'").get(conversation)) continue
      if (!this.allowed(conversation) || this.store.db.prepare("SELECT id FROM tasks WHERE conversation=? AND state IN ('queued','generating','delivering','waiting_model')").get(conversation)) continue
      const pending = this.store.db.prepare(`SELECT seq,body FROM context_messages WHERE conversation=? AND seq>(SELECT scheduled_seq FROM memory_progress WHERE conversation=?) AND seq<=? ORDER BY seq`)
        .all(conversation, conversation, catchUp?.conversation === conversation ? catchUp.through : Number.MAX_SAFE_INTEGER)
      if (!pending.length) continue
      const last = conversationMessageSchema.parse(JSON.parse(String(pending.at(-1)!.body)))
      if (catchUp?.conversation !== conversation && now - last.time < this.store.settings().eventMemory.idleMs && pending.length < this.store.settings().chatContext.refreshAtMessages) continue
      const batch = pending.slice(0, this.store.settings().chatContext.refreshAtMessages)
      const through = Number(batch.at(-1)!.seq)
      const rows = this.store.db.prepare('SELECT seq,body FROM (SELECT seq,body FROM context_messages WHERE conversation=? AND seq<=? ORDER BY seq DESC LIMIT ?) ORDER BY seq')
        .all(conversation, through, this.store.settings().chatContext.refreshAtMessages)
      const window = rows.map(item => conversationMessageSchema.parse(JSON.parse(String(item.body))))
      const settings = this.store.settings(), preset = activeChatPreset(settings.chatPresets, this.events.identities.scene(conversation))
      const master = captureMasterTemplate(this.store, conversation, preset)
      const layout = chatPresetLayers(preset, { ...staticRuntimeContext(this.store, conversation), ...(master === null ? {} : { Master: master }) })
      const history = projectConversationHistory(window)
      const projected = rows.map((row, index): NativeMessage => {
        const cached = this.store.db.prepare('SELECT projection FROM chat_projections WHERE conversation=? AND seq=? ORDER BY generation DESC LIMIT 1')
          .get(conversation, Number(row.seq))
        return cached ? taskBodySchema.shape.messages.element.parse(JSON.parse(String(cached.projection))) : history[index + 1]!
      })
      const input: ChatMemoryRefresh = { id: `quiet:${conversation}:${through}`, conversation, epoch: this.store.contextEpoch(conversation),
        from: Number(rows[0]!.seq), through, settings, settingsRevision: this.store.settingsRevision(), inference: captureInference(this.store), memory: readChatMemory(this.store, conversation),
        messages: [...layout.static, ...projectChatMemory(readChatMemory(this.store, conversation)),
          ...projected, ...layout.active, ...activeConversationContext(window)] }
      // Quiet refresh uses the same counted jobs and leaves any current in-flight snapshot unchanged.
      await this.refresh(input)
    }
    for (const row of this.store.db.prepare('SELECT namespace FROM memory_cycles WHERE next_at<=?').all(now))
      await this.consolidate(String(row.namespace), now)
  }
  /** Extract retained backlog through an administrator-captured cutoff without changing normal triggers.
   * @param conversation - Authorized conversation.
   * @param through - Receipt sequence captured before recovery.
   */
  async catchUp(conversation: string, through: number): Promise<void> {
    this.seed(conversation)
    for (;;) {
      const before = Number(this.store.db.prepare('SELECT scheduled_seq FROM memory_progress WHERE conversation=?').get(conversation)?.scheduled_seq ?? 0)
      const pending = this.store.db.prepare('SELECT 1 FROM context_messages WHERE conversation=? AND seq>? AND seq<=? LIMIT 1').get(conversation,before,through)
      if (!pending) return
      await this.tick(Date.now(), {conversation,through})
      const after = Number(this.store.db.prepare('SELECT scheduled_seq FROM memory_progress WHERE conversation=?').get(conversation)?.scheduled_seq ?? 0)
      if (after <= before) throw new BotError('MEMORY_RECOVERY_BUSY', 'Conversation could not advance; inspect active replies and adapter state')
    }
  }
  /** Build bounded source-isolated groups and cool each captured event at most once per cycle. */
  async consolidate(namespace: string, now = Date.now()): Promise<void> {
    const config = this.store.settings().eventMemory
    const cycle = this.store.db.prepare('SELECT * FROM memory_cycles WHERE namespace=?').get(namespace)
    if (!cycle || Number(cycle.next_at) > now) return
    const active = this.store.db.prepare("SELECT body,change_seq FROM memory_events WHERE namespace=? AND status='active' ORDER BY conversation,updated_at,id")
      .all(namespace)
    const changed = active.filter(row => Number(row.change_seq) > Number(cycle.through_change))
    if (changed.length < config.minimumChanges) {
      this.store.db.prepare('UPDATE memory_cycles SET next_at=? WHERE namespace=?').run(now + config.consolidationMs, namespace); return
    }
    const events = active.map(row => eventSchema.parse(JSON.parse(String(row.body))))
    const fresh = new Set(changed.map(row => eventSchema.parse(JSON.parse(String(row.body))).id))
    const cycleId = `cycle:${namespace}:${Number(cycle.next_at)}`
    const projection = (event: MemoryEvent) => ({ id: event.id, revision: event.revision, title: event.title, tags: event.tags,
      facts: event.facts, actualFeelings: event.actualFeelings, reflectionFeelings: event.reflectionFeelings, occurredAt: event.occurredAt, heat: event.heat })
    const groups: MemoryEvent[][] = []
    for (const event of events) {
      if (JSON.stringify([projection(event)]).length > config.batchCharacters) {
        this.store.db.prepare('INSERT OR IGNORE INTO memory_tasks VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(`${cycleId}:oversized:${event.id}`, namespace, event.conversation, 'consolidate', 'archived',
            this.store.contextEpoch(event.conversation), 0, now, JSON.stringify({ settings: this.store.settings(), settingsRevision: this.store.settingsRevision(), inference: captureInference(this.store), model: captureInference(this.store).eventConsolidation.model,
              rows: [], previous: [event], messages: [], attempt: 0 }), 'MEMORY_EVENT_OVER_BUDGET')
        return
      }
      let group = groups.at(-1)
      if (!group || group[0]?.conversation !== event.conversation || JSON.stringify([...group, event].map(projection)).length > config.batchCharacters) {
        group = []; groups.push(group)
      }
      group.push(event)
    }
    const decisions: z.infer<typeof consolidationSchema>[] = []
    try {
      for (const [index, group] of groups.entries()) {
        const first = group[0]!
        if (!this.allowed(first.conversation)) throw new BotError('MEMORY_ACCESS_DENIED', 'Source adapter is unavailable')
        const id = `${cycleId}:${index}`
        if (!this.store.db.prepare('SELECT id FROM memory_tasks WHERE id=?').get(id)) this.store.db.prepare('INSERT INTO memory_tasks VALUES(?,?,?,?,?,?,?,?,?,NULL)')
          .run(id, namespace, first.conversation, 'consolidate', 'ready', this.store.contextEpoch(first.conversation), 0, now,
            JSON.stringify({ settings: this.store.settings(), settingsRevision: this.store.settingsRevision(), inference: captureInference(this.store), model: captureInference(this.store).eventConsolidation.model, rows: [], previous: group, attempt: 0, protocol: 2,
              messages: [{ role: 'system', content: renderPrompt('event-consolidation', { freshIds: JSON.stringify(group.filter(event => fresh.has(event.id)).map(event => event.id)), events: JSON.stringify(group.map(projection)), schema: JSON.stringify(z.toJSONSchema(consolidationSchema)) }, this.store.settings().functionalPrompts) }] }))
        const task = this.task(id)
        if (task.state === 'archived') return
        const check=(value:unknown)=>{
          const decision=consolidationSchema.parse(value)
        const ids = new Set(group.map(event => event.id))
        for (const link of decision.links) if (link.a === link.b || !ids.has(link.a) || !ids.has(link.b) || link.evidence.some(id => !ids.has(id) || !fresh.has(id)))
          throw new BotError('MEMORY_LINK_INVALID', 'A link must reference this batch and new evidence')
        for (const merge of decision.merges) if (merge.keep === merge.remove || !ids.has(merge.keep) || !ids.has(merge.remove) || merge.evidence.some(id => !ids.has(id) || !fresh.has(id)))
          throw new BotError('MEMORY_MERGE_INVALID', 'A merge must reference this batch and new evidence')
        }
        const decision = consolidationSchema.parse(await this.infer(task, consolidationSchema,undefined,false,undefined,check))
        decisions.push(decision)
      }
      // Cross-source relationships carry IDs only; no private text is copied into another source's event.
      const descriptors = events.map(event => ({ id: event.id, conversation: event.conversation,
        title: event.title, tags: event.tags, occurredAt: event.occurredAt,
        people: [...new Set(event.sources.filter(source => source.kind !== 'bot').map(source => this.events.identities.account(namespace, source.platform, source.account)?.person).filter(Boolean))] }))
      for (const seed of descriptors.filter(item => fresh.has(item.id))) {
        const related = descriptors.filter(item => item.id !== seed.id
          && !groups.some(group => group.some(event => event.id === seed.id) && group.some(event => event.id === item.id))
          && (item.tags.some(tag => seed.tags.includes(tag)) || item.people.some(person => seed.people.includes(person))))
          .sort((a, b) => b.tags.filter(tag => seed.tags.includes(tag)).length - a.tags.filter(tag => seed.tags.includes(tag)).length || a.id.localeCompare(b.id))
        const batch = [seed]
        for (const candidate of related) {
          if (JSON.stringify([...batch, candidate]).length > config.batchCharacters) continue
          batch.push(candidate)
        }
        if (batch.length < 2) continue
        const id = `${cycleId}:relations:${seed.id}`
        if (!this.store.db.prepare('SELECT id FROM memory_tasks WHERE id=?').get(id)) this.store.db.prepare('INSERT INTO memory_tasks VALUES(?,?,?,?,?,?,?,?,?,NULL)')
          .run(id, namespace, events.find(event => event.id === seed.id)!.conversation, 'consolidate', 'ready',
            this.store.contextEpoch(seed.conversation), 0, now, JSON.stringify({ settings: this.store.settings(), settingsRevision: this.store.settingsRevision(), inference: captureInference(this.store), model: captureInference(this.store).eventConsolidation.model,
              rows: [], previous: [], attempt: 0, messages: [{ role: 'system', content: renderPrompt('event-links', { seedId: seed.id, newEventId: seed.id, candidates: JSON.stringify(batch) }, this.store.settings().functionalPrompts) }] }))
        const task = this.task(id)
        if (task.state === 'archived') return
        const check=(value:unknown)=>{
          const decision=consolidationSchema.parse(value)
        if (decision.merges.length || decision.links.some(link => link.a === link.b || link.a !== seed.id && link.b !== seed.id ||
          !batch.some(item => item.id === link.a) || !batch.some(item => item.id === link.b) || link.evidence.some(id => id !== seed.id)))
          throw new BotError('MEMORY_LINK_INVALID', 'Cross-source linking may only connect the captured new event')
        }
        const decision = consolidationSchema.parse(await this.infer(task, consolidationSchema,undefined,false,undefined,check))
        decisions.push(decision)
      }
      this.store.transaction(() => {
        for (const event of events) if (this.events.get(event.id).revision !== event.revision) throw new BotError('MEMORY_REVISION_CONFLICT', 'A captured event changed during consolidation')
        const corrected = changed.filter(row => ['correct','administrator'].includes(String(this.store.db.prepare('SELECT operation FROM memory_revisions WHERE seq=?').get(Number(row.change_seq))?.operation)))
          .map(row => eventSchema.parse(JSON.parse(String(row.body))).id)
        const hits = new Set<string>(corrected), merged = new Set<string>(), replacements = new Map<string, MemoryEvent>()
        for (const decision of decisions) {
          for (const link of decision.links) {
            const result = this.store.db.prepare('INSERT OR IGNORE INTO memory_links VALUES(?,?,?,?)').run(link.a, link.b, link.kind, cycleId)
            if (result.changes) { hits.add(link.a); hits.add(link.b) }
          }
          for (const merge of decision.merges) {
            if (merged.has(merge.remove) || merged.has(merge.keep) || replacements.has(merge.remove)) throw new BotError('MEMORY_MERGE_INVALID', 'Overlapping merge decisions require another cycle')
            const keep = replacements.get(merge.keep) ?? events.find(event => event.id === merge.keep)!
            const remove = events.find(event => event.id === merge.remove)!
            replacements.set(keep.id, { ...keep, facts: merge.facts, actualFeelings: merge.actualFeelings, reflectionFeelings: merge.reflectionFeelings, heat: Math.max(keep.heat, remove.heat),
              tags: [...new Set([...keep.tags, ...remove.tags])], sources: [...new Map([...keep.sources, ...remove.sources].map(source => [source.message, source])).values()] })
            merged.add(remove.id); hits.add(keep.id)
            this.events.save({ ...remove, status: 'merged', mergedInto: keep.id, revision: remove.revision + 1, updatedAt: now }, 'merge', false)
          }
        }
        for (const original of events) {
          if (merged.has(original.id)) continue
          const event = replacements.get(original.id) ?? original
          const gap = this.store.db.prepare("SELECT task FROM memory_gaps WHERE conversation=? AND recovered_at IS NULL UNION ALL SELECT id FROM memory_tasks WHERE conversation=? AND kind='middle' AND state='archived'").get(event.conversation,event.conversation)
          const heat = gap ? event.heat : hits.has(event.id) ? event.heat > 2 ? event.heat - 1 : event.heat : event.heat - 1
          this.events.save({ ...event, heat, status: heat === 0 ? 'frozen' : 'active', revision: event.revision + 1, updatedAt: now }, 'consolidate', false)
        }
        this.store.db.prepare("UPDATE memory_tasks SET state='completed' WHERE id LIKE ? AND kind='consolidate'").run(`${cycleId}:%`)
        this.store.db.prepare('UPDATE memory_cycles SET next_at=?,through_change=? WHERE namespace=?')
          .run(now + config.consolidationMs, Math.max(...active.map(row => Number(row.change_seq))), namespace)
      })
    } catch (error) {
      if (this.lifetime.signal.aborted) throw error
      this.store.db.prepare("UPDATE memory_tasks SET state='archived',error=? WHERE id LIKE ? AND state<>'completed'")
        .run(error instanceof BotError ? error.code : 'MEMORY_CONSOLIDATION_FAILED', `${cycleId}:%`)
    }
  }
  /** Abort owned inference; the application drains its maintenance promise before closing SQLite. */
  close(): void { this.lifetime.abort(new BotError('MEMORY_STOPPED', 'Memory runtime stopped')) }
}
