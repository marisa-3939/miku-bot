/** Per-channel admission and directory refresh share one global inference scheduler. */
import { ApiChannels } from './api-channels.ts'
import { ModelAvailability, ModelUnavailable, type MetadataStore, type ModelObservation, type ModelAdmission, type availabilityConfigSchema } from './model-state.ts'
import type { z } from 'zod'

/** Provider authentication and throttling affect only models routed through that provider revision. */
export class ChannelAvailability extends ModelAvailability {
  private buckets = new Map<string, ModelAvailability>()
  private owners = new Map<string, ModelAvailability>()
  constructor(private metadata: MetadataStore, private channels: ApiChannels, configured: readonly string[],
    private timing: z.infer<typeof availabilityConfigSchema>, private clock: () => number = Date.now) {
    super(metadata, configured, timing, clock)
  }
  /** Read the selected model's own provider observation.
   * @param model - Frozen project reference, including legacy default-gateway IDs.
   * @returns Detached per-model state; removed selections are explicitly unavailable.
   */
  override observation(model: string): ModelObservation {
    const bucket = this.bucket(model)
    if (!bucket) return { listed: false, observedAt: null, lastSuccessAt: null, limitUntil: null, probing: false, reason: 'model_not_available' }
    return bucket === this ? super.observation(model) : bucket.observation(model)
  }
  /** Determine model readiness without borrowing availability from another provider.
   * @param model - Frozen project reference.
   * @returns Whether that exact configured model can be attempted.
   */
  override ready(model: string): boolean {
    const bucket = this.bucket(model)
    return bucket !== undefined && (bucket === this ? super.ready(model) : bucket.ready(model))
  }
  /** Check the exact channel before allocating a role container.
   * @param model - Frozen project reference.
   */
  override check(model: string): void {
    const bucket = this.bucket(model)
    if (!bucket) throw new ModelUnavailable(model, this.observation(model))
    if (bucket === this) super.check(model); else bucket.check(model)
  }
  /** Reserve recovery only in the selected provider's quota state.
   * @param model - Frozen project reference.
   */
  override begin(model: string): ModelAdmission {
    this.check(model)
    const bucket = this.bucket(model)
    if (!bucket) throw new ModelUnavailable(model, this.observation(model))
    return bucket === this ? super.begin(model) : bucket.begin(model)
  }
  /** Record a completed attempt in its original provider even if configuration changed in flight.
   * @param model - Reference selected for that request.
   */
  override succeeded(model: string, admission?: ModelAdmission): void {
    const bucket = this.bucket(model) ?? this.owners.get(model)
    if (bucket === this) super.succeeded(model, admission); else bucket?.succeeded(model, admission)
  }
  /** Keep provider authentication, throttling and model quota failures isolated.
   * @param model - Reference selected for the attempt.
   * @param code - Structured gateway failure code.
   * @param retryAt - Parsed recovery deadline, when supplied.
   */
  override failed(model: string, code: string, retryAt?: number, admission?: ModelAdmission): void {
    const bucket = this.bucket(model) ?? this.owners.get(model)
    if (bucket === this) super.failed(model, code, retryAt, admission); else bucket?.failed(model, code, retryAt, admission)
  }
  /** Obtain the independent directory clock for one enabled channel.
   * @param id - Channel selected by directory management.
   * @returns Its durable admission registry, or undefined for a removed channel.
   */
  channel(id: string): ModelAvailability | undefined {
    const view = this.channels.views().find(item => item.id === id && item.enabled)
    if (!view) return undefined
    const references = this.channels.models().filter(item => item.channelId === id).map(item => item.id)
    const listing = view.listedModels !== null && view.directoryAt !== null && view.directoryError === null
      ? { ids: this.channels.models().filter(item => item.channelId === id && item.listed === true).map(item => item.id), time: view.directoryAt }
      : undefined
    const legacy = id === '00000000-0000-4000-8000-000000000001' && view.revision === 1
    if (legacy) { super.configure(references, listing); return this }
    const key = `${id}.${view.revision}`
    let bucket = this.buckets.get(key)
    if (!bucket) {
      const prefix = `role.api.${key}.`
      bucket = new ModelAvailability({ read: name => this.metadata.read(prefix + name),
        write: (name, value) => this.metadata.write(prefix + name, value) }, [], this.timing, this.clock)
      this.buckets.set(key, bucket)
    }
    bucket.configure(references, listing)
    return bucket
  }
  /** Apply a successful directory to only that channel, preserving quotas and configured missing IDs.
   * @param id - Refreshed channel.
   */
  synchronize(id: string): void {
    const view = this.channels.views().find(item => item.id === id)
    const bucket = this.channel(id)
    if (!view || !bucket) return
    if (view.directoryError) bucket.listingFailed(view.directoryError)
    else if (view.listedModels !== null) bucket.observeListing(this.channels.models()
      .filter(item => item.channelId === id && item.listed === true).map(item => item.id))
  }
  private bucket(model: string): ModelAvailability | undefined {
    const route = this.channels.route(model)
    if (!route) return undefined
    const bucket = this.channel(route.channelId)
    if (bucket) this.owners.set(model, bucket)
    return bucket
  }
}

/** Serial directory GETs yield at channel boundaries and never make inference health probes. */
export class ChannelDiscovery {
  private active: Promise<void> | undefined
  private stopped = false
  constructor(private channels: ApiChannels, private availability: ChannelAvailability, private defer: () => boolean) {}
  /** Poll due providers independently; a failing provider cannot prevent later providers from refreshing.
   * @returns Settlement after due directory reads; status remains on each provider.
   */
  async poll(): Promise<void> {
    if (this.stopped || this.active || this.defer()) return
    this.active = (async () => {
      for (const view of this.channels.views()) {
        if (this.stopped || this.defer()) return
        const bucket = this.availability.channel(view.id)
        if (!bucket?.listingDue(false)) continue
        try { await this.channels.refresh(view.id) }
        catch (error) { /* This channel retains its failed directory result; later providers still refresh. */ }
        this.availability.synchronize(view.id)
      }
    })()
    try { await this.active } finally { this.active = undefined }
  }
  /** Stop polling and drain its currently owned GET requests. */
  async close(): Promise<void> { this.stopped = true; await this.active; await this.channels.close() }
}
