/** Model admission and bounded recovery belong to the controller, never to an agent's retry loop. */
import { BotError } from './config.ts'
import { ModelAvailability, ModelUnavailable, GatewayUnavailable, GatewayAuthenticationRequired } from './model-state.ts'
import { RoleRun, type RunLeaseOptions } from './run-owner.ts'
import type { AgentRunner } from './agent-runner.ts'

/** A persisted run is waiting; this error does not authorize creating a substitute model or run. */
export class RoleWaiting extends BotError {
  constructor(readonly runId: string, readonly model: string, readonly reason: 'model' | 'gateway' | 'authentication') {
    super('ROLE_WAITING', 'The frozen role is waiting for its selected model or gateway')
  }
}
type PendingRole = { run: RoleRun; perform: (runtime: Runtime) => Promise<unknown>; signal: AbortSignal;
  dependency: boolean; group: string | undefined; keys: readonly string[];
  resolve: (value: unknown) => void; reject: (error: unknown) => void; cancel: () => void }
type Runtime = Pick<AgentRunner, 'execute'> & Partial<Pick<AgentRunner, 'requireSettled'>>

/** Each call resumes the same logical run; no fresh run or request budget is created on failure. */
export class RoleDispatcher {
  private queue: PendingRole[] = []
  private active = new Map<Runtime, { promise: Promise<void>; group: string | undefined; keys: readonly string[] }>()
  private lastGroup: string | undefined
  private analyses: Runtime[]
  private closed = false
  constructor(private availability: ModelAvailability, private runtime: Runtime,
    analysisRuntime: Runtime | Runtime[] = runtime) { this.analyses = Array.isArray(analysisRuntime) ? analysisRuntime : [analysisRuntime] }

  /** Execute a due role or persist waiting state before any container/model allocation.
   * @param run - Existing approved run; recovery keeps its role, model and counters.
   * @param options - Protected input, tool history and final validator.
   * @param input - Frozen SDK material; a resumed execution receives the same original material.
   * @param signal - Cancellation; unknown outcomes are never resubmitted.
   * @returns Controller-validated final evidence, with at most one explicit protocol correction.
   */
  async execute(run: RoleRun, options: RunLeaseOptions, input: Parameters<AgentRunner['execute']>[2],
    signal: AbortSignal): Promise<unknown> {
    run.authorize()
    signal.throwIfAborted()
    if (this.closed) throw new BotError('ROLE_DISPATCHER_CLOSED', 'Role admission has stopped')
    return new Promise((resolve, reject) => {
      const pending: PendingRole = { run, signal, resolve, reject, dependency: options.analysisDependency === true, group: options.analysisGroup, keys: options.analysisKeys ?? [],
        perform: runtime => this.executeNow(run, options, input, signal, runtime),
        cancel: () => {
          const index = this.queue.indexOf(pending)
          if (index < 0) return
          this.queue.splice(index, 1)
          reject(signal.reason)
        } }
      signal.addEventListener('abort', pending.cancel, { once: true })
      this.queue.push(pending)
      this.pump()
    })
  }

  /** Stop queued admission and drain the active owner; the application cancels its active lifetime first. */
  async close(): Promise<void> {
    this.closed = true
    for (const pending of this.queue.splice(0)) {
      pending.signal.removeEventListener('abort', pending.cancel)
      pending.reject(new BotError('ROLE_DISPATCHER_CLOSED', 'Role stopped before allocating a container'))
    }
    await Promise.all([...this.active.values()].map(item => item.promise))
    for (const runtime of new Set([this.runtime, ...this.analyses])) runtime.requireSettled?.()
  }

  private pump(): void {
    if (this.closed) return
    this.queue.sort((a,b)=>Number(b.dependency)-Number(a.dependency))
    for (const runtime of [this.runtime, ...this.analyses]) {
      if (this.active.has(runtime)) continue
      const chat = runtime === this.runtime
      const eligible = (item: PendingRole) => (chat ? item.run.priority === 'chat' || this.analyses.includes(this.runtime) : item.run.priority === 'background') &&
        (chat || ![...this.active.values()].some(active => item.keys.some(key => active.keys.includes(key))) &&
          (item.group !== undefined || ![...this.active.entries()].some(([owner, active]) => owner !== this.runtime && active.group === undefined)))
      let index = chat ? this.queue.findIndex(item=>eligible(item)&&item.run.priority==='chat') : -1
      if(index<0)index = this.queue.findIndex(item => eligible(item) && item.group !== this.lastGroup)
      if (index < 0) index = this.queue.findIndex(eligible)
      if (index < 0) continue
      const pending = this.queue.splice(index, 1)[0]!
      pending.signal.removeEventListener('abort', pending.cancel)
      if (!chat) this.lastGroup = pending.group
      const promise = Promise.resolve().then(() => pending.perform(runtime)).then(pending.resolve, pending.reject).finally(() => {
        this.active.delete(runtime)
        this.pump()
      })
      this.active.set(runtime, { promise, group: pending.group, keys: pending.keys })
    }
  }

  private async executeNow(run: RoleRun, options: RunLeaseOptions, input: Parameters<AgentRunner['execute']>[2],
    signal: AbortSignal, runtime: Runtime): Promise<unknown> {
    run.authorize()
    signal.throwIfAborted()
    try { this.availability.check(run.snapshot.model) }
    catch (error) {
      if (error instanceof ModelUnavailable || error instanceof GatewayUnavailable || error instanceof GatewayAuthenticationRequired) {
        run.waitForModel()
        throw new RoleWaiting(run.snapshot.id, run.snapshot.model,
          error instanceof ModelUnavailable ? 'model' : error instanceof GatewayAuthenticationRequired ? 'authentication' : 'gateway')
      }
      throw error
    }
    return runtime.execute(run, options, input, signal)
  }
}
