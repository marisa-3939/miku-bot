/** Connection-owned private-chat input status follows current work without replaying stale status. */

/** Validated adapter timings for status polling and renewal. */
export interface QqTypingConfig { pollMs: number; refreshMs: number }

/** One connection serializes transient status updates independently of durable chat delivery. */
export class QqTyping {
  private active = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | undefined
  private pending: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private stopped = true
  private again = false
  constructor(private desired: () => ReadonlySet<string>, private send: (peer: string, active: boolean) => Promise<void>,
    private failed: (peer: string | null, error: unknown) => void, private config: QqTypingConfig) {}

  /** Begin polling accepted chat tasks for this authenticated connection. */
  start(): void {
    this.stopped = false
    this.timer = setInterval(() => { void this.refresh() }, this.config.pollMs)
    void this.refresh()
  }

  /** Coalesce task changes while keeping at most one status operation in flight.
   * @returns Completion of the current status update, including coalesced changes.
   */
  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.pending) { this.again = true; return this.pending }
    const repeat = () => this.again && !this.stopped
    this.pending = (async () => {
      do { this.again = false; await this.update() } while (repeat())
    })().catch((error: unknown) => {
      this.stopped = true
      if (this.timer) clearInterval(this.timer)
      this.failed(null, error)
    }).finally(() => { this.pending = undefined })
    return this.pending
  }

  private async update(): Promise<void> {
    const wanted = this.desired()
    for (const peer of this.active.keys()) {
      if (this.stopped) return
      if (wanted.has(peer)) continue
      this.active.delete(peer)
      await this.publish(peer, false)
    }
    for (const peer of wanted) {
      if (this.stopped) return
      const last = this.active.get(peer)
      if (last !== undefined && Date.now() - last < this.config.refreshMs) continue
      // An unacknowledged start may still be visible remotely and needs a later clear attempt.
      this.active.set(peer, Date.now())
      await this.publish(peer, true)
    }
  }

  private async publish(peer: string, active: boolean): Promise<void> {
    try { await this.send(peer, active) } catch (error) { this.failed(peer, error) }
  }

  /** Stop polling, settle in-flight updates and optionally clear remote status.
   * @param clear - False after disconnect, when the remote state can only expire naturally.
   * @returns Confirmed local quiescence; remote failures are reported through the owning adapter.
   */
  stop(clear = true): Promise<void> {
    return this.stopping ??= (async () => {
      this.stopped = true
      if (this.timer) clearInterval(this.timer)
      await this.pending
      if (clear) await Promise.all([...this.active.keys()].map(peer => this.publish(peer, false)))
      this.active.clear()
    })()
  }
}
