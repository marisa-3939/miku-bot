/** The controller owns serialization, request admission and explicit request reservations. */
import { ModelAvailability, ModelUnavailable, GatewayUnavailable, GatewayAuthenticationRequired } from './model-state.ts'

/** A structured gateway failure; HTTP status alone never establishes model quota exhaustion. */
export class GatewayFailure extends Error {
  constructor(readonly code: string, readonly retryAt?: number, readonly httpStatus?: number, readonly usage?: unknown, readonly response?: unknown) {
    super(code)
    this.name = 'GatewayFailure'
  }
}

/** Immutable dispatch fields from a validated, controller-owned run. */
export interface DispatchSpec {
  readonly signal?: AbortSignal
  readonly model: string
  readonly priority: 'chat' | 'background'
  readonly analysisGroup?: string
  /** Recheck run authorization and reserve a counted request immediately before network dispatch. */
  readonly reserve: () => void | Promise<void>
}

type Pending = { spec: DispatchSpec; run: () => Promise<void>; reject: (error: unknown) => void; cancel: () => void }

/** Unavailable models fail admission without occupying the shared request permit. */
export class ModelScheduler {
  private queue: Pending[] = []
  private active = new Map<Pending, Promise<void>>()
  private stopped = false

  constructor(private availability: ModelAvailability) {}

  /** Whether background work and discovery should defer to queued chat. */
  get chatWaiting(): boolean {
    return this.queue.some(item => item.spec.priority === 'chat')
  }

  /** Whether directory refresh should defer to already admitted model work. */
  get busy(): boolean { return this.active.size > 0 || this.queue.length > 0 }

  /** Dispatch exactly one explicit attempt; callers own any retry and task waiting state.
   * @param spec - Frozen model, priority and controller request reservation.
   * @param request - One network operation, including upstream cancellation settlement.
   * @returns The operation's complete result.
   */
  submit<T>(spec: DispatchSpec, request: () => Promise<T>): Promise<T> {
    spec.signal?.throwIfAborted()
    if (this.stopped) return Promise.reject(new Error('Scheduler stopped'))
    return new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        spec,
        reject,
        cancel: () => { const index = this.queue.indexOf(pending); if (index >= 0) { this.queue.splice(index, 1); reject(spec.signal?.reason) } },
        run: async () => {
          let admission: ReturnType<ModelAvailability['begin']> | undefined
          try {
            spec.signal?.throwIfAborted()
            admission = this.availability.begin(spec.model)
            await spec.reserve()
            const response = await request()
            this.availability.succeeded(spec.model, admission)
            resolve(response)
          } catch (error) {
            if (error instanceof ModelUnavailable || error instanceof GatewayUnavailable || error instanceof GatewayAuthenticationRequired) {
              reject(error)
              return
            }
            if (error instanceof GatewayFailure)
              this.availability.failed(spec.model, error.code, error.retryAt, admission)
            else this.availability.failed(spec.model, 'request_failed', undefined, admission)
            reject(error)
          }
        },
      }
      spec.signal?.addEventListener('abort', pending.cancel, { once: true })
      this.queue.push(pending)
      this.pump()
    })
  }

  /** Stop admission and settle the active owner without launching queued requests. */
  async close(): Promise<void> {
    this.stopped = true
    for (const item of this.queue) { item.spec.signal?.removeEventListener('abort', item.cancel); item.reject(new Error('Scheduler stopped before dispatch')) }
    this.queue = []
    await Promise.all(this.active.values())
  }

  private pump(): void {
    if (this.stopped) return
    for (const item of this.queue.slice()) {
      const active = [...this.active.keys()]
      const chat = item.spec.priority === 'chat'
      if (active.filter(row => row.spec.priority === item.spec.priority).length >= (chat ? 1 : 5)) continue
      if (!chat && !item.spec.analysisGroup && active.some(row => row.spec.priority === 'background' && !row.spec.analysisGroup)) continue
      this.queue.splice(this.queue.indexOf(item), 1)
      item.spec.signal?.removeEventListener('abort', item.cancel)
      this.active.set(item, item.run().finally(() => {
        this.active.delete(item)
        this.pump()
      }))
    }
  }
}
