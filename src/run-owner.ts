/** Counted Chat executions retain frozen inputs and durable request outcomes across retries. */
import { retryStateSchema, retrySuffix, validateOutput } from './inference-failure.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { captureInference } from './inference.ts'
import type { ResolvedInference } from './inference-config.ts'
import { BotError, type Role } from './config.ts'
import { Store } from './store.ts'
import type { ModelLease } from './counted-inference.ts'
import { roleTools } from './role-config.ts'
import type { ToolCoordinator } from './tool-coordinator.ts'
import { runRecordSchema as recordSchema } from './run-record.ts'

/** Conversation preparation and admitted tools remain controller-owned. */
export interface RunLeaseOptions {
  readonly validateResult?: (raw: string) => void
  readonly contextLimit?: number
  readonly prepare: ModelLease['prepare']
  readonly validatePrepared?: ModelLease['validatePrepared']
  readonly authorize?: () => void
  readonly coordinator?: ToolCoordinator
  readonly finalSchema?: z.ZodType
  readonly contextMetadata?: () => { generation: number; reason: string; messages: number; fingerprint: string } | null
  readonly classifyResponse?: ModelLease['classifyResponse']
  readonly validateResponse?: (content: string | null, native: boolean) => void
  /** Settle persisted intermediate delivery before tools or another inference. */
  readonly beforeStep?: () => Promise<void>
  readonly inferenceStarted?: () => void
  readonly analysisGroup?: string
  readonly analysisKeys?: readonly string[]
  readonly beforeDispatch?: () => void
  readonly requestPersisted?: () => void
  readonly queuedChat?: boolean
  readonly toolRoundCompleted?: () => void
  /** Prioritize analysis required by an admitted reply over maintenance work. */
  readonly analysisDependency?: boolean
}

/** One logical Chat run owns all attempts, leases and request reservations. */
export class RoleRun {
  private request: unknown
  private received: unknown
  private constructor(private store: Store, private record: z.infer<typeof recordSchema>) {}

  /** Allocate a Chat run; retired role and task identities cannot execute.
   * @param store - Chat state and request accounting.
   * @param role - Only Chat is supported; other values are rejected.
   * @param taskId - Historical task selectors are rejected.
   * @returns Persisted run with its frozen model and local installation identity.
   */
  static create(store: Store, role: Role, taskId?: string, inference?: ResolvedInference): RoleRun {
    if (role !== 'chat' || taskId !== undefined) throw new BotError('EVOLUTION_RETIRED', '自演化功能已退役')
    const settings = store.settings(), id = randomUUID(), selected = inference ?? captureInference(store).chat
    const run = new RoleRun(store, recordSchema.parse({ engine: 'miku', id, executionId: id, corrections: 0,
      localRuntimeVersion: store.getMeta('role.local-runtime', undefined), role: 'chat', model: selected.model,
      reasoningEffort: selected.reasoningEffort, inference: selected, task: null, state: 'ready', activeCall: null,
      failure: null, createdAt: Date.now(), maxRequests: settings.chatRequestBudget, attempts: 0 }))
    run.save(); return run
  }

  /** Allocate one normal inference allowance shared across bounded queue retries.
   * @param store - Durable Chat state.
   * @param maxRequests - Frozen request allowance; scene-v1 includes every dispatched attempt.
   * @param requestPolicy - Scene-limited foreground replies count failures and retries in the same allowance.
   * @returns The frozen logical run.
   */
  static queuedChat(store: Store, maxRequests: number, conversation?: string, model?: string, inference?: ResolvedInference,
    requestPolicy?: 'scene-v1'): RoleRun {
    const run = RoleRun.create(store, 'chat', undefined, inference)
    if (conversation !== undefined) {
      store.db.prepare('INSERT INTO conversation_runs VALUES(?,?,?)').run(run.record.executionId, run.record.id, conversation)
      store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(`role.run.${run.record.id}`, conversation)
    }
    if (model !== undefined) { run.record.model = model; run.record.memoryModel = true }
    run.record.queuedChat = true; run.record.maxRequests = maxRequests; run.record.retryRequests = 0
    if (requestPolicy) run.record.requestPolicy = requestPolicy
    run.save(); return run
  }

  /** Recover a run without replaying an uncertain provider request.
   * @param store - Existing Chat database.
   * @param id - Persisted logical run identity.
   * @returns Recovered evidence; pending requests become interrupted.
   */
  static recover(store: Store, id: string): RoleRun {
    const record = recordSchema.parse(store.getMeta(`role.run.${id}`, null))
    if (record.id !== id) throw new BotError('RUN_ID_CONFLICT', 'Stored run identity differs')
    if (record.role !== 'chat' || record.task !== null) throw new BotError('EVOLUTION_RETIRED', '自演化功能已退役')
    if (record.engine !== 'miku') {
      if (record.state === 'completed' && record.activeCall === null) return new RoleRun(store, record)
      throw new BotError('LEGACY_RUN_READ_ONLY', 'Historical engine executions cannot resume')
    }
    const run = new RoleRun(store, record)
    if (record.activeCall !== null) {
      const row = store.db.prepare('SELECT body FROM calls WHERE id=?').get(record.activeCall)
      if (!row) throw new BotError('CALL_MISSING', 'Interrupted run lacks its reserved request')
      store.finishCall(record.activeCall, 'unknown', { evidence: JSON.parse(String(row.body)), error: 'PROCESS_INTERRUPTED' })
      record.state = 'interrupted'; record.failure = 'PROCESS_INTERRUPTED'; record.activeCall = null; run.save()
    }
    return run
  }

  /** Detached run state contains no model credential. */
  get snapshot(): z.infer<typeof recordSchema> { return recordSchema.parse(structuredClone(this.record)) }

  /** Frozen inference purpose selects one independently serialized execution lane. */
  get priority(): 'chat' | 'background' {
    return (this.record.inference ? this.record.inference.function !== 'chat' : this.record.memoryModel === true)
      ? 'background' : 'chat'
  }

  /** Retry only after definite request settlement, settled tools and confirmed process exit.
   * @param coordinator - Original controller-owned tool coordinator.
   */
  retryChat(coordinator: ToolCoordinator): void {
    this.authorizeBinding()
    if (!this.record.queuedChat || this.record.activeCall !== null) throw new BotError('CHAT_RETRY_UNKNOWN', 'Inspect unsettled Chat request')
    if (this.record.state === 'interrupted' || /UNKNOWN|PROCESS_INTERRUPTED/.test(this.record.failure ?? ''))
      throw new BotError('CHAT_RETRY_UNKNOWN', 'Prior agent execution has not safely settled')
    if (this.record.requestPolicy) coordinator.requireIdle()
    else coordinator.requireSettled()
    const id = this.record.executionId
    const checkpoint = this.store.getMeta<{ state: string } | null>(`role.execution.${id}`, null)
    if (checkpoint && !['completed', 'failed'].includes(checkpoint.state))
      throw new BotError('CHAT_RETRY_UNKNOWN', 'Prior agent execution has not safely settled')
    this.record.executionId = randomUUID()
    this.record.retryPending = this.record.retryPending === true || this.record.failure !== null || this.record.state === 'completed'
    this.record.state = 'ready'; this.record.failure = null; delete this.record.final; this.save()
  }

  /** Check the current frozen model and whether this run permits another request. */
  authorize(): void {
    if (this.record.role !== 'chat' || this.record.task !== null) throw new BotError('EVOLUTION_RETIRED', '自演化功能已退役')
    if (this.record.state === 'budget_exhausted') throw new BotError('BUDGET_EXHAUSTED', 'Chat request allowance exhausted')
    if (['interrupted', 'completed', 'failed'].includes(this.record.state)) throw new BotError('RUN_STOPPED', 'Chat execution has stopped')
    this.authorizeBinding()
  }
  private authorizeBinding(): void {
    if (this.record.role !== 'chat' || this.record.task !== null) throw new BotError('EVOLUTION_RETIRED', '自演化功能已退役')
    if (this.record.engine !== 'miku') throw new BotError('LEGACY_RUN_READ_ONLY', 'Historical engine executions cannot resume')
    // Availability rechecks the frozen provider route; administrator edits affect later runs.
  }

  /** Bind counted requests and complete native tool batches to a counted inference lease.
   * @param options - Frozen preparation, authorization and tool owner.
   * @returns Lease callbacks for this exact execution.
   */
  lease(options: RunLeaseOptions): ModelLease {
    const retryRow=this.store.db.prepare("SELECT json_extract(body,'$.retryState') retry FROM chat_jobs WHERE json_extract(body,'$.runId')=? LIMIT 1").get(this.record.id)
    if(retryRow?.retry) this.record.retryState=retryStateSchema.parse(JSON.parse(String(retryRow.retry)))
    const coordinator = options.coordinator
    const executionId = this.record.executionId
    const authorize = () => {
      this.authorize()
      options.authorize?.()
      if (executionId !== this.record.executionId) throw new BotError('LEASE_EXPIRED', 'Prior execution lease cannot continue a new execution')
    }
    this.authorize()
    if (this.record.role !== 'chat' && !options.finalSchema)
      throw new BotError('FINAL_SCHEMA_REQUIRED', 'This role requires a validated structured final result')
    if (roleTools[this.record.role].length && !options.coordinator)
      throw new BotError('TOOL_EXECUTOR_REQUIRED', 'This role requires a protected tool coordinator')
    const selectedTools = coordinator?.toolNames ?? []
    return {
      callId:()=>this.record.activeCall,
      model: this.record.model, priority: this.priority,
      ...(options.analysisGroup ? { analysisGroup: options.analysisGroup } : {}),
      tools: [...selectedTools, ...(options.finalSchema ? ['StructuredOutput'] : [])],
      structuredFinal: options.finalSchema !== undefined,
      ...(options.classifyResponse ? { classifyResponse: options.classifyResponse } : {}),
      ...((options.validateResponse || options.validateResult) ? { validateResponse: (content:string|null,native:boolean) => {
        options.validateResponse?.(content,native)
        if(options.validateResult) validateOutput(()=>options.validateResult!(z.string().parse(content)))
      }} : {}),
      authorize,
      ...(options.inferenceStarted ? { inferenceStarted: options.inferenceStarted } : {}),
      ...(options.validatePrepared ? { validatePrepared: options.validatePrepared } : {}),
      reserve: () => {
        authorize()
        const retryCredit = !this.record.requestPolicy && this.record.queuedChat && this.record.role === 'chat' && this.record.task === null
          ? (this.record.retryRequests ?? 0) + Number(this.record.retryPending === true) : 0
        if (this.record.maxRequests !== null && this.record.attempts - retryCredit >= this.record.maxRequests) {
          this.record.state = 'budget_exhausted'
          this.record.failure = 'BUDGET_EXHAUSTED'
          this.save()
          throw new BotError('BUDGET_EXHAUSTED', 'Role request budget exhausted')
        }
        if (this.record.activeCall !== null) throw new BotError('CALL_IN_PROGRESS', 'Run already owns a pending request')
        const before = this.snapshot
        try {
          this.store.reserveCall(this.record.role, this.record.task?.id, this.record.task?.revision, id => {
            const key = `role.execution.requests.${executionId}`
            this.store.setMeta(key, z.number().int().nonnegative().parse(this.store.getMeta(key, 0)) + 1)
            const owner = this.store.db.prepare('SELECT conversation FROM conversation_runs WHERE run_id=? LIMIT 1').get(this.record.id)
            if (owner) this.store.db.prepare('INSERT INTO conversation_calls(call_id,conversation) VALUES(?,?)').run(id, String(owner.conversation))
            this.record.activeCall = id
            this.record.attempts++
            if (this.record.retryPending) this.record.retryRequests = (this.record.retryRequests ?? 0) + 1
            this.record.retryPending = false
            this.record.state = 'running'
            this.save()
          })
        } catch (error) {
          this.record = before
          if (error instanceof BotError && error.code === 'BUDGET_EXHAUSTED') {
            this.record.state = 'budget_exhausted'
            this.record.failure = error.code
            this.save()
          }
          throw error
        }
      },
      prepare: async body => {
        authorize()
        const prepared = { ...await options.prepare(body) }
        delete prepared.reasoning_effort
        delete prepared.thinking
        if (this.record.role === 'chat' && this.record.reasoningEffort === 'none') prepared.thinking = { type: 'disabled' }
        else if (this.record.reasoningEffort !== undefined) prepared.reasoning_effort = this.record.reasoningEffort
        authorize()
        const retry=this.record.retryState
        if(retry?.feedback) {
          prepared.messages=[...prepared.messages,{role:'system',content:retrySuffix(retry.feedback)}]
          if(retry.outputLimit && prepared.max_tokens===16384) {
            if(options.contextLimit===undefined || retry.outputLimit>=options.contextLimit)
              throw new BotError('MODEL_OUTPUT_BUDGET','Temporary output allowance exceeds the context limit')
            prepared.max_tokens=retry.outputLimit
          }
        }
        return prepared
      },
      beforeInference: () => { options.beforeDispatch?.(); options.coordinator?.requireSettled() },
      validateCalls: (calls, content, reasoningContent) => {
        authorize()
        const final = calls.find(call => call.function.name === 'StructuredOutput')
        if (final) {
          if (!options.finalSchema || calls.length !== 1) throw new BotError('INVALID_FINAL', 'Final result must be a sole validated call')
          this.record.final = options.finalSchema.parse(JSON.parse(final.function.arguments))
          this.save()
          return
        }
        if (!options.coordinator) throw new BotError('TOOL_DENIED', 'Role has no controlled tool coordinator')
        options.coordinator.accept(calls, content, reasoningContent)
      },
      ...(coordinator ? { toolResult: (id, name, args, signal) => {
        authorize()
        return coordinator.result(id, name, args, signal).then(content => {
          const conclusion = coordinator.conclusion()
          if (conclusion !== undefined) { this.record.final = conclusion; this.save() }
          return { content, conclude: conclusion !== undefined }
        })
      } } : {}),
      record: (phase, value, continuing = false) => {
        if (executionId !== this.record.executionId) throw new BotError('LEASE_EXPIRED', 'Prior execution cannot change a continued run')
        if (this.record.state === 'interrupted') throw new BotError('RUN_STOPPED', 'A checkpoint failure requires recovery')
        const id = this.record.activeCall
        if (id === null) throw new BotError('CALL_MISSING', 'Request evidence has no durable reservation')
        if (phase === 'request') {
          this.request = value
          this.received = undefined
          try {this.store.transaction(() => { this.store.finishCall(id, 'started', { runId: this.record.id, executionId, model: this.record.model,
            retry: executionId !== this.record.id && this.store.getMeta<number>(`role.execution.requests.${executionId}`, 0) === 1,
            ...(options.contextMetadata?.() ? { context: options.contextMetadata() } : {}), request: value }); options.requestPersisted?.() })}catch(error){throw new BotError('REQUEST_CHECKPOINT_FAILED','The request and its analysis batch could not be persisted',{cause:error})}
          return
        }
        if (phase === 'received') {
          this.received = value
          this.store.finishCall(id, 'started', { runId: this.record.id, executionId, model: this.record.model, request: this.request, response: value })
          return
        }
        const before = this.snapshot
        const request = this.request
        try { this.store.transaction(() => {
          this.store.finishCall(id, phase === 'response' ? 'completed' : z.object({code:z.literal('MODEL_OUTCOME_UNKNOWN')}).loose().safeParse(value).success ? 'unknown' : 'failed', {
            runId: this.record.id, executionId, model: this.record.model, inference: this.record.inference,
            retry: executionId !== this.record.id && this.store.getMeta<number>(`role.execution.requests.${executionId}`, 0) === 1,
            request: this.request, ...(this.received === undefined ? {} : { response: this.received }), [phase]: value,
            ...(options.contextMetadata?.() ? { context: options.contextMetadata() } : {}),
          })
          if (phase === 'response') {
            this.record.retryState = {version:1,repairUsed:this.record.retryState?.repairUsed??false}
            this.store.db.prepare("UPDATE chat_jobs SET body=json_set(body,'$.retryState',json(?)) WHERE json_extract(body,'$.runId')=?").run(JSON.stringify(this.record.retryState),this.record.id)
          }
          if (phase === 'response' && this.record.role === 'chat') {
            const response = z.object({ choices: z.array(z.object({ finish_reason: z.string(),
              message: z.object({ content: z.string().nullable() }).loose() }).loose()).length(1) }).loose().parse(value)
            const choice = response.choices[0]
            if (choice?.finish_reason === 'stop' && choice.message.content?.trim() && !continuing) this.record.final = choice.message.content
            else delete this.record.final
          }
          this.record.activeCall = null
          this.request = undefined
          this.record.failure = null
          this.record.state = 'ready'
          if (phase === 'failed') {
            const failure = z.object({ code: z.string() }).loose().parse(value)
            this.record.failure = failure.code
            if (/UNKNOWN|STOPPED/.test(failure.code)) this.record.state = 'interrupted'
            if (failure.code === 'invalid_gateway_response') this.record.corrections = 1
            delete this.record.final
            if (['upstream_rate_limit_exceeded', 'model_not_available', 'rate_limit_exceeded', 'authentication_required'].includes(failure.code))
              this.record.state = 'waiting_model'
          }
          this.save()
          if (phase === 'response' && this.record.role === 'chat' && this.record.final === undefined) options.toolRoundCompleted?.()
        }) } catch (error) {
          this.record = { ...before, state: 'interrupted', failure: 'CHECKPOINT_FAILED' }
          this.request = request
          throw error
        }
      },
    }
  }

  /** Preserve the logical run while its selected provider is unavailable. */
  waitForModel(): void { this.authorize(); this.record.state = 'waiting_model'; this.save() }

  /** Require completed provider evidence before marking the logical run completed. */
  complete(): void {
    this.authorize()
    if (this.record.activeCall !== null) throw new BotError('CALL_IN_PROGRESS', 'Cannot finish before request settlement')
    if (this.record.final === undefined) throw new BotError('FINAL_MISSING', 'Cannot finish without a validated final result')
    this.record.state = 'completed'; this.save()
  }
  private save(): void {
    const owner = this.store.db.prepare('SELECT conversation FROM conversation_runs WHERE run_id=? LIMIT 1').get(this.record.id)
    if (owner) this.store.db.prepare('INSERT OR IGNORE INTO conversation_runs VALUES(?,?,?)').run(this.record.executionId, this.record.id, String(owner.conversation))
    this.store.setMeta(`role.run.${this.record.id}`, this.record)
  }
}
