import { personaFor } from './persona-runtime.ts'
import { captureInference } from './inference.ts'
import { chatRequestLimits } from './chat-presets.ts'
import { behaviorFor } from './behavior.ts'
import { inferenceFunctions } from './inference-config.ts'
import { ConsoleHistory } from './console-history.ts'
import { presetWriteSchema } from './api-channels.ts'
/** Ordinary console capabilities exclude approval, deployment, credentials and arbitrary execution. */
import { z } from 'zod'
import { BotError, roles, chatSettingsWriteSchema, modelSettingsSchema, projectChatSettings } from './config.ts'
import type { Store } from './store.ts'
import type { ConsoleRemote, ConsoleStatus } from './console-types.ts'
import type { AttachmentStore } from './attachments.ts'
import { ApiChannels, apiChannelInputSchema, type ApiChannelInput } from './api-channels.ts'
import { ChannelAvailability } from './channel-runtime.ts'
import { chatStatus } from './console-evidence.ts'
import { queryUsage, usageQuerySchema, type UsageQuery } from './model-usage.ts'
import { functionalPromptCatalog } from './functional-prompts.ts'
import { projectLayerMonitor } from './layer-monitor.ts'
import { toolsFor } from './tool-registry.ts'
import type { ModelAvailability } from './model-state.ts'

const feedbackSchema = z.object({ conversation: z.string().min(1), messageId: z.string().min(1), text: z.string().trim().min(1).max(4000) }).strict()

/** Typed BFF implementation; HTTP origin checks belong to its transport, on the loopback console. */
export class ConsoleService implements ConsoleRemote {
  constructor(private store: Store, private application: { status: ConsoleStatus; availability: ModelAvailability },
    private now: () => number = Date.now, private media?: Partial<Pick<AttachmentStore, 'imageBytes' | 'storedBytes'>>,
    private channels?: ApiChannels) {}

  /** Read model settings and non-secret provider metadata without message bodies. */
  async modelSettings() {
    const settings = this.store.settings()
    return { revision: this.store.settingsRevision(), value: modelSettingsSchema.strip().parse(settings), requestLimits: chatRequestLimits,
      apiChannels: this.channels?.views() ?? [],
      projectModels: this.channels?.models() ?? Object.values(roles).map(model =>
        ({ id: model, model, channelId: '', channelName: 'Local gateway', listed: this.application.availability.observation(model).listed })),
      chatStatus: chatStatus(settings.chatInference.chat.model, this.application.availability, this.channels),
      calls: this.store.callStatistics(new Date(this.now()).setHours(0, 0, 0, 0)),
      callStates: Object.fromEntries(this.store.db.prepare('SELECT state,count(*) n FROM calls GROUP BY state').all().map(row => [String(row.state), Number(row.n)])) }
  }
  /** List archive metadata without starting an adapter. */
  async conversations(query: { offset: number; limit: number }) { return new ConsoleHistory(this.store).list(query) }
  /** Read one retained archive page. */
  async history(id: string, before?: number, limit?: number) { return new ConsoleHistory(this.store).history(id, before, limit) }
  /** Read selected current context and job state. */
  async conversationContext(id: string) { return new ConsoleHistory(this.store).context(id) }
  /** Download only an attachment referenced by a retained message in this archive. */
  async attachment(conversation: string, id: string) {
    const history = new ConsoleHistory(this.store); history.require(conversation); z.uuid().parse(id)
    const referenced = () => !!this.store.db.prepare(`SELECT m.seq FROM messages m,json_each(m.body,'$.segments') s
      WHERE m.conversation=? AND json_extract(s.value,'$.data.attachmentId')=? LIMIT 1`).get(conversation, id)
    if (!referenced() || !this.media?.storedBytes) throw new BotError('ATTACHMENT_DENIED', 'Attachment is unavailable in this archive')
    const item = await this.media.storedBytes(conversation, id)
    history.require(conversation)
    if (!referenced()) throw new BotError('ATTACHMENT_DENIED', 'Attachment is no longer available')
    return item
  }
  /** Save model-local presets after checking their independent revision. */
  async modelPresets(input: z.input<typeof presetWriteSchema>) { return this.requireChannels().savePresets(input) }

  /** List request identities without loading their retained request or response payloads.
   * @param query - Offset and bounded page size.
   * @returns Total count and the requested metadata page.
   */
  async calls(query: { offset: number; limit: number }) {
    const { offset, limit } = z.object({ offset: z.number().int().nonnegative(), limit: z.number().int().min(1).max(200) }).strict().parse(query)
    const items = this.store.db.prepare('SELECT id,role,ir_id,time,state,coalesce((SELECT purged FROM conversation_calls WHERE call_id=calls.id),0) content_deleted FROM calls ORDER BY time DESC,id DESC LIMIT ? OFFSET ?').all(limit, offset)
      .map(row => ({ id: String(row.id), role: String(row.role), taskId: row.ir_id === null ? null : String(row.ir_id),
        time: Number(row.time), state: String(row.state), ...(row.content_deleted === 1 ? { contentDeleted: true } : {}) }))
    return { items, total: Number(this.store.db.prepare('SELECT count(*) n FROM calls').get()?.n), offset, limit }
  }

  /** Read one retained request only after an explicit local request.
   * @param id - Durable request identity.
   * @returns The original stored evidence, without removing or truncating fields.
   */
  async call(id: string): Promise<unknown> {
    z.string().min(1).max(256).parse(id)
    const row = this.store.db.prepare('SELECT id,role,ir_id,time,state,body FROM calls WHERE id=?').get(id)
    if (!row) throw new BotError('CALL_NOT_FOUND', 'The requested model record does not exist')
    return { id: String(row.id), role: String(row.role), taskId: row.ir_id === null ? null : String(row.ir_id),
      time: Number(row.time), state: String(row.state), body: JSON.parse(String(row.body)) }
  }

  /** Return the same fixed window supplied to Chat, without audit-log reconstruction. */
  async context(conversation: string) { return this.store.visibleContext(z.string().min(1).parse(conversation)) }

  /** Query token accounting without exposing private request or response bodies.
   * @param query - Validated time, identity and pagination filters.
   * @returns Provider-reported measurements and their completeness.
   */
  async usage(query: UsageQuery) { return queryUsage(this.store.db, usageQuerySchema.parse(query)) }

  /** Preview only raster references still visible in the requested retained conversation window.
   * @param conversation - Owner of the visible conversation message.
   * @param id - Controller-issued attachment ID, never a filename or URL.
   * @returns Bounded raster bytes; clearing or window eviction denies later access.
   */
  async image(conversation: string, id: string): Promise<{ mime: string; bytes: Uint8Array }> {
    z.string().min(1).parse(conversation); z.uuid().parse(id)
    const visible = () => this.store.visibleContext(conversation).some(message =>
      message.segments.some(segment => segment.type === 'image' && segment.data.attachmentId === id))
    if (!visible()) throw new BotError('ATTACHMENT_DENIED', 'Image is not visible in this conversation')
    if (!this.media?.imageBytes) throw new BotError('CONSOLE_MEDIA_NOT_CONFIGURED', 'Image previews require the configured attachment reader')
    const image = await this.media.imageBytes(conversation, id)
    if (!visible()) throw new BotError('ATTACHMENT_DENIED', 'Image is no longer visible in this conversation')
    return image
  }

  /** Read templates and current values without scheduling model work. */
  async chatSettings() {
    const settings = this.store.settings()
    return { revision: this.store.settingsRevision(), value: projectChatSettings(settings),
      catalog: functionalPromptCatalog(settings.functionalPrompts) }
  }
  /** Inspect one saved configuration without creating conversations, model requests or analysis work. */
  async layerMonitor() {
    const settings = this.store.settings(), revision = this.store.settingsRevision()
    const voice = toolsFor(this.store).list().some(tool => tool.id === 'send_voice' && tool.enabled && tool.state === 'running')
    return projectLayerMonitor(settings, revision, this.now(), { behavior: !!behaviorFor(this.store), voice })
  }
  /** Atomically save dashboard-owned fields; stale writes preserve current state. */
  async saveChatSettings(input: z.infer<typeof chatSettingsWriteSchema>): ReturnType<ConsoleRemote['chatSettings']> {
    const { revision, value } = chatSettingsWriteSchema.parse(input)
    this.store.transaction(() => {
      if (revision !== this.store.settingsRevision()) throw new BotError('SETTINGS_CONFLICT', 'Reload current settings before saving')
      this.store.saveSettings({ ...this.store.settings(), ...value })
        behaviorFor(this.store)?.invalidateDisabledTimers()
    })
    personaFor(this.store)?.bootstrap()
    return this.chatSettings()
  }
  /** Atomically save model-owned fields without resubmitting chat settings. */
  async saveModelSettings(input: { revision: number; value: z.infer<typeof modelSettingsSchema> }): Promise<void> {
    const { revision, value } = z.object({ revision: z.number().int().nonnegative(), value: modelSettingsSchema }).strict().parse(input)
    this.store.transaction(() => {
      if (revision !== this.store.settingsRevision()) throw new BotError('SETTINGS_CONFLICT', 'Reload current settings before saving')
      const current = this.store.settings()
      const models = this.channels?.models().map(item => item.id) ?? Object.values(roles)
      for (const key of inferenceFunctions) {
        const model = value.chatInference[key].model ?? value.chatInference.chat.model
        const previous = current.chatInference[key].model ?? current.chatInference.chat.model
        if (model !== previous && !models.some(id => id === model)) throw new BotError('PROTECTED_SETTINGS', 'Select an enabled project model')
      }
      captureInference(this.store, { ...current, ...value })
      this.store.saveSettings({ ...current, ...value })
    })
  }

  /** Save a channel behind the normal console's same-origin mutation checks. */
  async apiChannel(value: ApiChannelInput): Promise<void> { this.requireChannels().save(apiChannelInputSchema.parse(value)) }
  /** Validate selected model IDs against that channel's known directory. */
  async apiModels(value: { id: string; revision: number; models: string[] }): Promise<void> {
    this.requireChannels().select(value.id, value.revision, value.models)
  }
  /** Refresh only the requested provider and synchronize its independent admission state. */
  async apiRefresh(id: string): Promise<void> {
    try { await this.requireChannels().refresh(id) }
    finally { if (this.application.availability instanceof ChannelAvailability) this.application.availability.synchronize(id) }
  }
  /** Remove credentials and selections without changing any role's frozen model. */
  async apiRemove(value: { id: string; revision: number }): Promise<void> { this.requireChannels().remove(value.id, value.revision) }
  private requireChannels(): ApiChannels {
    if (!this.channels) throw new BotError('API_CHANNELS_NOT_CONFIGURED', 'API management is not configured for this controller')
    return this.channels
  }

  /** Feedback must refer to a currently visible message in its own conversation. */
  async feedback(value: z.infer<typeof feedbackSchema>): Promise<void> {
    const input = feedbackSchema.parse(value)
    if (!this.store.visibleContext(input.conversation).some(message => message.id === input.messageId))
      throw new BotError('FEEDBACK_MESSAGE', 'Feedback message is outside this conversation window')
    this.store.transaction(() => {
      const feedback = z.array(feedbackSchema.extend({ time: z.number().nonnegative() })).parse(this.store.getMeta('feedback', []))
      this.store.setMeta('feedback', [...feedback, { ...input, time: this.now() }])
      this.store.audit('human_feedback', input)
    })
  }
}
