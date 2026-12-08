/** Model listing observations and quota state survive process restarts independently of role configuration. */
import { z } from 'zod'

/** A controller-owned metadata store; implementations never expose this interface to agents. */
export interface MetadataStore {
  /** Read durable JSON without assuming its schema.
   * @param key - Controller-owned key.
   * @returns Stored value, or null when absent.
   */
  read(key: string): unknown
  /** Replace a durable JSON value atomically.
   * @param key - Controller-owned key.
   * @param value - Value validated by the owning subsystem.
   */
  write(key: string, value: unknown): void
}

const entrySchema = z.object({
  listed: z.boolean().nullable(),
  observedAt: z.number().nonnegative().nullable(),
  lastSuccessAt: z.number().nonnegative().nullable(),
  limitUntil: z.number().nonnegative().nullable(),
  probing: z.boolean(),
  reason: z.enum(['upstream_rate_limit_exceeded', 'model_not_available']).nullable(),
}).strict()

/** Persisted model observations; a listing does not establish available inference quota. */
export type ModelObservation = z.infer<typeof entrySchema>

/** A request can clear only the quota revision under which it was admitted. */
export interface ModelAdmission { readonly revision: number; readonly recovering: boolean }

/** Deployment-selected polling and quota timing. */
export const availabilityConfigSchema = z.object({
  quotaCooldownMs: z.number().int().positive(),
  listingRefreshMs: z.number().int().positive(),
  missingRefreshMs: z.number().int().positive(),
  gatewayCooldownMs: z.number().int().positive(),
}).strict()

/** Gateway-wide throttling postpones dispatch without marking any model quota as exhausted. */
export class GatewayUnavailable extends Error {
  constructor(readonly retryAt: number) {
    super('Gateway request limit is temporarily exhausted')
    this.name = 'GatewayUnavailable'
  }
}

/** Account authentication needs attention; repeated inference attempts cannot repair it. */
export class GatewayAuthenticationRequired extends Error {
  constructor() { super('Gateway account authentication requires attention'); this.name = 'GatewayAuthenticationRequired' }
}

/** An unavailable model affects only runs which explicitly selected that model. */
export class ModelUnavailable extends Error {
  constructor(readonly model: string, readonly observation: ModelObservation) {
    super(`Model ${model} is temporarily unavailable`)
    this.name = 'ModelUnavailable'
  }
}

const registrySchema = z.object({
  models: z.record(z.string(), entrySchema),
  listingAt: z.number().nonnegative().nullable(),
  listingAttemptAt: z.number().nonnegative().nullable(),
  listingError: z.string().nullable(),
}).strict()

/** Durable per-model admission checks; no inference is issued solely to probe health. */
export class ModelAvailability {
  private revisions = new Map<string, number>()
  private registry: z.infer<typeof registrySchema>
  private config: z.infer<typeof availabilityConfigSchema>
  private gatewayRetryAt: number | null
  private gatewayAuthenticationRequired: boolean

  constructor(
    private store: MetadataStore,
    configuredModels: readonly string[],
    config: z.infer<typeof availabilityConfigSchema>,
    private now: () => number = Date.now,
  ) {
    this.config = availabilityConfigSchema.parse(config)
    const gateway = store.read('role.gateway-retry-at')
    this.gatewayRetryAt = z.number().nonnegative().nullable().parse(gateway)
    const authentication = store.read('role.gateway-auth-required')
    this.gatewayAuthenticationRequired = authentication === null ? false : z.boolean().parse(authentication)
    const stored = store.read('role.model-registry')
    this.registry = stored === null
      ? { models: {}, listingAt: null, listingAttemptAt: null, listingError: null }
      : registrySchema.parse(stored)
    for (const model of configuredModels) {
      if (!model.trim()) throw new Error('Configured model ID cannot be empty')
      this.registry.models[model] ??= {
        listed: null, observedAt: null, lastSuccessAt: null,
        limitUntil: null, probing: false, reason: null,
      }
    }
    for (const entry of Object.values(this.registry.models)) {
      if (!entry.probing) continue
      entry.probing = false
      entry.limitUntil = Math.max(entry.limitUntil ?? 0, this.now() + this.config.quotaCooldownMs)
    }
    this.save()
  }

  /** Admit newly selected directory IDs without resetting existing quota or disappearance observations.
   * @param models - Explicit model references added by API management.
   * @param listing - Last successful channel observation, used only for new entries.
   */
  configure(models: readonly string[], listing?: { ids: readonly string[]; time: number }): void {
    let changed = false
    for (const model of models) {
      if (!model.trim()) throw new Error('Configured model ID cannot be empty')
      if (!this.registry.models[model]) {
        const listed = listing ? listing.ids.includes(model) : null
        this.registry.models[model] = { listed, observedAt: listing?.time ?? null, lastSuccessAt: null,
          limitUntil: null, probing: false, reason: listed === false ? 'model_not_available' : null }; changed = true
      }
    }
    if (changed) this.save()
  }

  /** Record only a successfully parsed model list, without deleting configured IDs.
   * @param ids - IDs reported by the gateway's successful /v1/models response.
   */
  observeListing(ids: readonly string[]): void {
    this.gatewayAuthenticationRequired = false
    this.store.write('role.gateway-auth-required', false)
    const listed = new Set(ids)
    const time = this.now()
    for (const [id, entry] of Object.entries(this.registry.models)) {
      entry.listed = listed.has(id)
      entry.observedAt = time
      if (!entry.listed && entry.reason === null) entry.reason = 'model_not_available'
      if (entry.listed && entry.reason === 'model_not_available') entry.reason = null
    }
    this.registry.listingAt = time
    this.registry.listingAttemptAt = time
    this.registry.listingError = null
    this.save()
  }

  /** A failed discovery leaves previous availability observations intact.
   * @param code - Sanitized error code, never an upstream response body.
   */
  listingFailed(code: string): void {
    if (code === 'authentication_required') this.requireGatewayAuthentication()
    this.registry.listingError = code
    this.registry.listingAttemptAt = this.now()
    this.save()
  }

  /** Read one configured model without substituting another ID.
   * @param model - Exact configured model ID.
   * @returns A detached observation.
   */
  observation(model: string): ModelObservation {
    return { ...this.entry(model) }
  }

  /** Determine whether a real pending request may enter the scheduler.
   * @param model - Exact model ID.
   * @returns Whether the model can be attempted now.
   */
  ready(model: string): boolean {
    const entry = this.entry(model)
    return entry.listed !== false && !entry.probing &&
      (entry.limitUntil === null || entry.limitUntil <= this.now())
  }

  /** Reserve the one recovery attempt through a real request, rather than a probe completion.
   * @param model - Exact model ID.
   * @returns Quota revision owned by this attempt; older attempts cannot clear a newer failure.
   */
  begin(model: string): ModelAdmission {
    this.check(model)
    const entry = this.entry(model)
    if (entry.limitUntil !== null) entry.probing = true
    this.save()
    return { revision: this.revisions.get(model) ?? 0, recovering: entry.probing }
  }

  /** Check availability before allocating a role container, without consuming quota or a recovery permit.
   * @param model - Exact frozen role model; other configured models are unaffected.
   */
  check(model: string): void {
    if (this.gatewayAuthenticationRequired) throw new GatewayAuthenticationRequired()
    if (this.gatewayRetryAt !== null && this.gatewayRetryAt > this.now()) throw new GatewayUnavailable(this.gatewayRetryAt)
    if (!this.ready(model)) throw new ModelUnavailable(model, this.observation(model))
  }

  /** Successful inference clears the model's quota state.
   * @param model - Model which actually completed inference.
   * @param admission - Original admission; omitted only for direct availability observations.
   */
  succeeded(model: string, admission?: ModelAdmission): void {
    const entry = this.entry(model)
    entry.lastSuccessAt = this.now()
    if (admission && admission.revision !== (this.revisions.get(model) ?? 0)) { this.save(); return }
    entry.limitUntil = null
    entry.probing = false
    entry.reason = null
    this.save()
  }

  /** Classify gateway codes independently of HTTP 429 and release a recovery reservation.
   * @param model - Model selected by the controller, not by error text.
   * @param code - Structured gateway error code.
   * @param retryAt - Parsed Retry-After deadline, if provided.
   * @param admission - Original admission identifying this attempt's recovery reservation.
   */
  failed(model: string, code: string, retryAt?: number, admission?: ModelAdmission): void {
    const entry = this.entry(model)
    const recovering = admission?.recovering ?? entry.probing
    if (!admission || admission.revision === (this.revisions.get(model) ?? 0)) entry.probing = false
    if (code === 'authentication_required') {
      this.requireGatewayAuthentication()
    } else if (code === 'rate_limit_exceeded') {
      this.gatewayRetryAt = Math.max(this.gatewayRetryAt ?? 0, retryAt ?? this.now() + this.config.gatewayCooldownMs)
      this.store.write('role.gateway-retry-at', this.gatewayRetryAt)
    } else if (code === 'upstream_rate_limit_exceeded') {
      this.revisions.set(model, (this.revisions.get(model) ?? 0) + 1)
      entry.probing = false
      entry.reason = code
      entry.limitUntil = retryAt === undefined
        ? this.now() + this.config.quotaCooldownMs
        : Math.max(this.now(), retryAt)
    } else if (code === 'model_not_available') {
      this.revisions.set(model, (this.revisions.get(model) ?? 0) + 1)
      entry.listed = false
      entry.reason = code
    } else if (recovering) {
      entry.limitUntil = this.now() + this.config.quotaCooldownMs
    }
    this.save()
  }

  /** Check polling timing without performing network I/O; failed directory reads use gateway recovery timing.
   * @param chatWaiting - Whether low-priority discovery must yield to chat.
   * @returns Whether discovery is due now.
   */
  listingDue(chatWaiting: boolean): boolean {
    if (chatWaiting) return false
    if (this.registry.listingAttemptAt === null) return true
    const interval = this.registry.listingError !== null ? this.config.gatewayCooldownMs : Object.values(this.registry.models).some(entry => entry.listed === false)
      ? this.config.missingRefreshMs : this.config.listingRefreshMs
    return this.now() - this.registry.listingAttemptAt >= interval
  }

  private entry(model: string): ModelObservation {
    const entry = this.registry.models[model]
    if (!entry) throw new Error(`Model ${model} was not explicitly configured`)
    return entry
  }

  private save(): void {
    this.store.write('role.model-registry', this.registry)
  }

  private requireGatewayAuthentication(): void {
    this.gatewayAuthenticationRequired = true
    this.store.write('role.gateway-auth-required', true)
  }
}
