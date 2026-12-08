/** Private API configuration and explicit model selections stay in the controller database. */
import { z } from 'zod'
import { modelPresetsSchema, chatInferenceSchema, inferenceFunctions } from './inference-config.ts'
import { BotError, digest } from './config.ts'
import { GatewayClient, type gatewayClientConfigSchema } from './gateway-client.ts'
import { GatewayFailure } from './scheduler.ts'
import type { MetadataStore } from './model-state.ts'

const channelIdSchema = z.uuid().brand<'ApiChannelId'>()
const modelIdSchema = z.string().min(1).max(512)
const apiKeySchema = z.string().max(8192).regex(/^[^\r\n]*$/)
const baseURLSchema = z.url().refine(value => {
  const url = new URL(value)
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
})
const channelSchema = z.object({ id: channelIdSchema, revision: z.number().int().positive(), name: z.string().trim().min(1).max(100),
  baseURL: baseURLSchema, apiKey: apiKeySchema, enabled: z.boolean(), deleted: z.boolean(),
  reasoningPresets: z.record(z.string(), modelPresetsSchema).default({}),
  knownModels: z.array(modelIdSchema).max(2000), listedModels: z.array(modelIdSchema).max(2000).nullable(),
  selectedModels: z.array(modelIdSchema).max(2000), directoryAt: z.number().nonnegative().nullable(), directoryError: z.string().nullable() }).strict()
/** Durable provider selections can be checked without constructing clients or issuing directory requests. */
export const apiChannelStateSchema = z.object({ channels: z.array(channelSchema) }).strict()
const defaultChannelId = channelIdSchema.parse('00000000-0000-4000-8000-000000000001')
type ApiChannel = z.infer<typeof channelSchema>

/** A channel edit never returns its credential and checks the displayed transport revision. */
export const apiChannelInputSchema = z.object({ id: channelIdSchema.optional(), revision: z.number().int().positive().optional(), createId: channelIdSchema.optional(),
  name: z.string().trim().min(1).max(100), baseURL: baseURLSchema, apiKey: apiKeySchema.optional(), enabled: z.boolean() }).strict()
  .refine(value => value.id ? value.revision !== undefined && value.createId === undefined
    : value.createId !== undefined && value.revision === undefined, 'Edits require a revision; creation requires an idempotency ID')
/** Browser-submitted channel edit, validated independently by the HTTP service. */
export type ApiChannelInput = z.infer<typeof apiChannelInputSchema>
/** Revision-bound model-local reasoning preset edits. */
export const presetWriteSchema = z.object({ channelId: channelIdSchema, model: modelIdSchema,
  revision: z.number().int().nonnegative(), presets: modelPresetsSchema.shape.presets }).strict()
/** Credential-free channel state preserves selected IDs even when quota removes them from the directory. */
export type ApiChannelView = Omit<ApiChannel, 'apiKey' | 'deleted'> & { hasKey: boolean }
/** An enabled project model identifies both its provider revision and its upstream model name. */
export interface ProjectModel { id: string; model: string; channelId: string; channelName: string; listed: boolean | null }
/** Sanitized transport identity reconstructs the actual upstream selection without a credential. */
export interface ApiRouteInfo { reference: string; channelId: string; revision: number; model: string; baseURL: string }

/** Channel edits invalidate old transport references instead of silently moving an approved task. */
export class ApiChannels {
  private state: z.infer<typeof apiChannelStateSchema>
  private refreshing = new Map<string, Promise<void>>()
  private stopped = false
  constructor(private store: MetadataStore, private limits: Omit<z.infer<typeof gatewayClientConfigSchema>, 'gatewayURL' | 'apiKey'>,
    initial: { baseURL: string; apiKey: string; models: readonly string[] }, private now: () => number = Date.now) {
    const saved = store.read('role.api-channels')
    this.state = saved === null ? apiChannelStateSchema.parse({ channels: [{ id: defaultChannelId, revision: 1, name: 'Local gateway',
      baseURL: initial.baseURL, apiKey: initial.apiKey, enabled: true, deleted: false, knownModels: [...new Set(initial.models)],
      reasoningPresets: {}, listedModels: null, selectedModels: [...new Set(initial.models)], directoryAt: null, directoryError: null }] }) : apiChannelStateSchema.parse(saved)
    this.persist()
  }
  /** Read only non-secret fields for management and role selectors.
   * @returns Active channel configuration and directory observations, without API keys.
   */
  views(): ApiChannelView[] {
    return this.state.channels.filter(channel => !channel.deleted).map(({ apiKey, deleted: _deleted, ...channel }) =>
      ({ ...structuredClone(channel), hasKey: apiKey.length > 0 }))
  }
  /** List administrator-selected models without removing temporarily missing selections.
   * @returns Provider-labelled immutable model references available to role configuration.
   */
  models(): ProjectModel[] {
    return this.state.channels.filter(channel => channel.enabled && !channel.deleted).flatMap(channel => channel.selectedModels.map(model =>
      ({ id: this.reference(channel, model), model, channelId: channel.id, channelName: channel.name,
        listed: channel.listedModels === null ? null : channel.listedModels.includes(model) })))
  }
  /** Save presets without changing transport identity; referenced presets cannot disappear.
   * @param input - Model-local expected revision and complete replacement list.
   * @returns The committed model preset collection.
   */
  savePresets(input: z.input<typeof presetWriteSchema>): z.infer<typeof modelPresetsSchema> {
    const value = presetWriteSchema.parse(input)
    const channel = this.state.channels.find(channel => channel.id === value.channelId && !channel.deleted)
    if (!channel || !channel.knownModels.includes(value.model)) throw new BotError('API_MODEL_UNKNOWN', 'Select a known channel model')
    const prior = channel.reasoningPresets[value.model] ?? { revision: 0, presets: [] }
    if (prior.revision !== value.revision) throw new BotError('SETTINGS_CONFLICT', 'Reload reasoning presets before saving')
    if (new Set(value.presets.map(item => item.id)).size !== value.presets.length) throw new BotError('PRESET_DUPLICATE', 'Preset IDs must be unique')
    const saved = z.object({ chatInference: chatInferenceSchema }).loose().parse(this.store.read('settings') ?? {})
    const references = inferenceFunctions.filter(key => {
      const choice = saved.chatInference[key], model = choice.model ?? saved.chatInference.chat.model
      return model === this.reference(channel, value.model) && choice.reasoning.mode === 'preset'
        && !value.presets.some(item => choice.reasoning.mode === 'preset' && item.id === choice.reasoning.id)
    })
    if (references.length) throw new BotError('PRESET_IN_USE', references.join(', '))
    const result = { revision: prior.revision + 1, presets: value.presets }
    const next = structuredClone(this.state)
    next.channels.find(item => item.id === channel.id)!.reasoningPresets[value.model] = result
    this.store.write('role.api-channels', next); this.state = next
    return result
  }
  /** Create or revise a channel; an omitted key is retained only at the unchanged endpoint.
   * @param input - Explicit user settings; changing endpoint or key creates new model references.
   * @returns Credential-free updated channel.
   */
  save(input: ApiChannelInput): ApiChannelView {
    const value = apiChannelInputSchema.parse(input)
    if (value.createId) {
      const previous = this.state.channels.find(item => item.id === value.createId)
      if (previous) {
        if (previous.deleted || previous.name !== value.name || previous.baseURL !== value.baseURL ||
          previous.apiKey !== (value.apiKey ?? '') || previous.enabled !== value.enabled)
          throw new BotError('API_CHANNEL_CREATE_CONFLICT', 'Creation ID already belongs to a different API configuration')
        const view = this.views().find(item => item.id === previous.id)
        if (!view) throw new BotError('API_CHANNEL_STATE', 'Created channel is unavailable')
        return view
      }
    }
    const existing = value.id ? this.current(value.id, value.revision) : undefined
    if (!existing && this.state.channels.filter(item => !item.deleted).length >= 32) throw new BotError('API_CHANNEL_LIMIT', 'API channel capacity reached')
    const key = value.apiKey ?? (existing?.baseURL === value.baseURL ? existing.apiKey : '')
    const changed = existing !== undefined && (existing.baseURL !== value.baseURL || existing.apiKey !== key)
    const id = existing?.id ?? value.createId
    if (!id) throw new BotError('API_CHANNEL_ID', 'Channel creation requires its stable identity')
    const channel: ApiChannel = { id, revision: (existing?.revision ?? 1) + (changed ? 1 : 0),
      name: value.name, baseURL: value.baseURL, apiKey: key, enabled: value.enabled, deleted: false, reasoningPresets: existing?.reasoningPresets ?? {},
      knownModels: changed ? [] : existing?.knownModels ?? [], listedModels: changed ? null : existing?.listedModels ?? null,
      selectedModels: changed ? [] : existing?.selectedModels ?? [], directoryAt: changed ? null : existing?.directoryAt ?? null,
      directoryError: changed ? null : existing?.directoryError ?? null }
    if (existing) this.state.channels[this.state.channels.indexOf(existing)] = channel
    else this.state.channels.push(channel)
    this.persist()
    const view = this.views().find(item => item.id === channel.id)
    if (!view) throw new BotError('API_CHANNEL_STATE', 'Saved channel is unavailable')
    return view
  }
  /** Persist explicit model opt-ins after validating them against the known directory.
   * @param id - Controller channel identity.
   * @param revision - Displayed transport revision.
   * @param models - Model IDs selected by the administrator, including retained missing IDs.
   */
  select(id: string, revision: number, models: readonly string[]): void {
    const channel = this.current(id, revision)
    const selected = z.array(modelIdSchema).max(2000).parse(models)
    if (selected.some(model => !channel.knownModels.includes(model))) throw new BotError('API_MODEL_UNKNOWN', 'Fetch the channel directory before selecting its models')
    channel.selectedModels = [...new Set(selected)]; this.persist()
  }
  /** Remove a channel and its credential; existing model references become unavailable.
   * @param id - Channel selected in management.
   * @param revision - Displayed transport revision.
   */
  remove(id: string, revision: number): void {
    const channel = this.current(id, revision)
    channel.deleted = true; channel.enabled = false; channel.apiKey = ''; channel.selectedModels = []; this.persist()
  }
  /** Get the channel for an enabled model without substituting another API or model.
   * @param reference - Frozen project model reference.
   * @returns Sanitized route, or null for removed, deselected or revised configuration.
   */
  route(reference: string): ApiRouteInfo | null {
    for (const channel of this.state.channels) {
      if (!channel.enabled || channel.deleted) continue
      const model = channel.selectedModels.find(id => this.reference(channel, id) === reference)
      if (model !== undefined) return { reference, channelId: channel.id, revision: channel.revision, model, baseURL: channel.baseURL }
    }
    return null
  }
  /** Fetch a directory once; duplicate clicks share the same request and stale responses cannot change a revised API.
   * @param id - Existing channel; only discovery GET requests are issued.
   * @returns Settlement with persisted sanitized status; failed reads retain known and selected models.
   */
  refresh(id: string): Promise<void> {
    if (this.stopped) return Promise.reject(new BotError('API_CHANNELS_CLOSED', 'API management has stopped'))
    const existing = this.refreshing.get(id)
    if (existing) return existing
    const channel = this.current(id)
    const binding = digest({ id: channel.id, revision: channel.revision })
    const client = this.client(channel)
    const work = (async () => {
      try {
        const ids = [...new Set(z.array(modelIdSchema).max(2000).parse(await client.models()))]
        const current = this.current(id)
        if (binding !== digest({ id: current.id, revision: current.revision })) throw new BotError('API_CHANNEL_CHANGED', 'API changed while reading its directory')
        current.knownModels = [...new Set([...current.selectedModels, ...ids, ...current.knownModels])].slice(0, 2000)
        current.listedModels = ids; current.directoryAt = this.now(); current.directoryError = null; this.persist()
      } catch (error) {
        const current = this.state.channels.find(item => item.id === id && !item.deleted)
        if (current && binding === digest({ id: current.id, revision: current.revision })) {
          current.directoryAt = this.now(); current.directoryError = error instanceof GatewayFailure ? error.code
            : error instanceof BotError ? error.code : 'model_directory_failed'; this.persist()
        }
        throw error
      }
    })().finally(() => { this.refreshing.delete(id) })
    this.refreshing.set(id, work); return work
  }
  /** Resolve one counted native request using the exact selected API revision.
   * @param body - Controller-validated completion request using a project reference.
   * @returns Native completion using the project reference after checking the upstream model identity.
   */
  async complete(body: unknown, signal?: AbortSignal): Promise<unknown> {
    this.validateRequest(body)
    const request = z.object({ model: z.string() }).loose().parse(body)
    const route = this.route(request.model)
    if (!route) throw new GatewayFailure('model_not_available')
    const channel = this.current(route.channelId, route.revision)
    const received=await this.client(channel).complete({ ...request, model: route.model }, signal)
    const response = z.object({ model: z.literal(route.model) }).loose().safeParse(received)
    if (!response.success) throw new GatewayFailure('invalid_gateway_completion',undefined,undefined,undefined,received)
    return { ...response.data, model: request.model, evolveRoute: route }
  }
  /** Check official provider transport limits before a counted network attempt.
   * @param body - Fully prepared native request using its revision-bound project model.
   */
  validateRequest(body: unknown): void {
    const request = z.object({ model: z.string(), messages: z.array(z.object({ content: z.unknown().optional() }).loose()) }).loose().parse(body)
    const route = this.route(request.model)
    if (!route || new URL(route.baseURL).hostname !== 'api.deepseek.com') return
    const images = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
      .filter(part => z.object({ type: z.literal('image_url') }).loose().safeParse(part).success)
    if (images.length > 600) throw new GatewayFailure('deepseek_image_limit')
    if (Buffer.byteLength(JSON.stringify({ ...request, model: route.model })) > 48 * 1024 * 1024)
      throw new GatewayFailure('deepseek_request_too_large')
  }
  /** Stop new discovery and drain current directory requests without cancelling their outcomes. */
  async close(): Promise<void> { this.stopped = true; await Promise.allSettled(this.refreshing.values()) }
  private reference(channel: ApiChannel, model: string): string {
    return channel.id === defaultChannelId && channel.revision === 1 && /^m365\/[A-Za-z0-9_]+$/.test(model) ? model
      : `api:${channel.id}:${channel.revision}:${Buffer.from(model).toString('base64url')}`
  }
  private current(id: string, revision?: number): ApiChannel {
    channelIdSchema.parse(id)
    const channel = this.state.channels.find(item => item.id === id && !item.deleted)
    if (!channel || revision !== undefined && channel.revision !== revision) throw new BotError('API_CHANNEL_CHANGED', 'Reload API management before changing this channel')
    return channel
  }
  private client(channel: ApiChannel): GatewayClient { return new GatewayClient({ ...this.limits, gatewayURL: channel.baseURL, apiKey: channel.apiKey }) }
  private persist(): void { this.store.write('role.api-channels', apiChannelStateSchema.parse(this.state)) }
}
