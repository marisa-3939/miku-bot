/** Internal platform owns one durable companion conversation and browser-safe operations. */
import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { AdapterId, ConversationId, ParticipantId, MessageId } from './chat-platform.ts'
export type { AdapterId, ConversationId, ParticipantId, MessageId, CompanionAttachmentId } from './chat-platform.ts'
import { BotError, digest } from './config.ts'
import type { Store, ConversationMessage, Segment } from './store.ts'
import { AttachmentStore } from './attachments.ts'
import { ConversationChat, type ChatGenerator } from './chat-engine.ts'
import { readChatMemory } from './chat-memory.ts'
import type { ChatDeliveryProvider } from './chat-delivery.ts'
import type { PlatformMessage } from './chat-platform.ts'
import type { ChatRoute } from './chat-engine.ts'

/** The first platform exposes a fixed conversation, never a browser-selected arbitrary ID. */
export const internalConversation = 'internal:companion' as ConversationId
/** Bot identity is distinct from its first transport account. */
export const companionBot = 'companion:miku' as ParticipantId
/** The local operator continues the imported private-chat participant. */
export const companionOwner = 'internal:owner' as ParticipantId

/** Deployment-owned internal platform limits and explicit one-time history source. */
export const companionConfigSchema = z.object({
  eventPollMs: z.number().int().min(50).default(300),
  eventBatchSize: z.number().int().min(1).max(1000).default(200),
  historyPageSize: z.number().int().min(1).max(500).default(100),
  maximumTextCharacters: z.number().int().positive().default(100000),
  maximumAttachments: z.number().int().min(1).max(32).default(8),
  importConversation: z.string().min(1).optional(),
}).strict()
/** Internal send input is parsed before acceptance and never contains local paths. */
export const companionInputSchema = z.object({ requestId: z.uuid(), text: z.string(),
  attachments: z.array(z.uuid()).default([]) }).strict()
/** Accepted input receipt survives retry, refresh and restart. */
export interface CompanionReceipt { requestId: string; messageId: MessageId; acceptedAt: number }
/** Internal adapter configuration is resolved before the scheduler is started. */
export type CompanionConfig = z.infer<typeof companionConfigSchema>
/** Public history uses message fields without private attachment paths. */
export interface CompanionHistory { epoch: number; messages: ConversationMessage[]; before: number | null; latest: number; recalledMessages?: string[] }

/** One internal platform reuses the controller chat generator and local transactional delivery. */
export interface ConversationIdentity { adapter: AdapterId; bot: ParticipantId; owner: ParticipantId }
/** Shared conversation storage, attachments and scheduling; the provider supplies platform identity. */
export class ConversationService {
  private chat: ConversationChat
  private stopped = false
  private operations = new Set<Promise<unknown>>()
  constructor(private store: Store, private attachments: AttachmentStore, generate: ChatGenerator,
    readonly config: CompanionConfig, readonly conversation: ConversationId, private identity: ConversationIdentity,
    private available: () => boolean, transport?: ChatDeliveryProvider) {
    this.chat = new ConversationChat(store, generate, transport ?? { kind: 'local', selfId: this.identity.bot, audioOutput: true, checkAudio: async () => {
      if (this.stopped || !this.available()) throw new BotError('AUDIO_UNAVAILABLE', 'Conversation is unavailable')
    },
      owns: conversation => conversation === this.conversation,
      allowed: (conversation, settings) => conversation === this.conversation && settings.enabled && this.available(),
    }, { allowed: (conversation, settings) => conversation === this.conversation && settings.enabled && this.available() })
  }
  /** Whether the fixed conversation has live admitted work. */
  get busy(): boolean { return this.chat.busy }
  /** Cancel only replies whose trigger set includes a recalled platform message. */
  recall(message: string): Promise<void> { return this.chat.recall(this.conversation, message) }
  /** Admit an external platform message, retaining unselected group context without scheduling a reply. */
  receive(message: PlatformMessage & { role: 'user' }, route: ChatRoute, selected: boolean, committed?: () => void, meaningful=true): void {
    if (this.stopped || !this.available()) throw new BotError('ADAPTER_UNAVAILABLE', 'Adapter input is disabled')
    let inserted = false
    this.store.transaction(() => {
      if (selected) inserted = this.chat.admit(message, this.identity.bot, route, meaningful)
      else inserted = this.store.append({ id: message.id, conversation: message.conversation, selfId: this.identity.bot,
        sender: message.participant, name: message.name, time: message.time, direction: 'in', segments: message.segments })
      committed?.()
    })
    if (inserted && selected) this.chat.wake(message.conversation)
  }
  /** Empty participant mapping for a newly registered conversation, without inherited history. */
  emptyRegistration() {
    return { messages: 0, missingAttachments: 0, owner: this.identity.owner, bot: this.identity.bot,
      participants: [this.identity.owner, this.identity.bot].map(id => ({ id, external: [] })), source: null }
  }
  /** Create the fixed conversation and clone only the source's complete currently visible window.
   * @returns Import counts, also retained for idempotent later starts.
   */
  async initialize(): Promise<{ messages: number; missingAttachments: number }> {
    const existing = this.store.db.prepare('SELECT body FROM companion_conversations WHERE id=?').get(this.conversation)
    if (existing) return z.object({ messages: z.number(), missingAttachments: z.number() }).parse(JSON.parse(String(existing.body)))
    const source = this.config.importConversation
    const messages = source ? this.store.visibleContext(source) : []
    if (source && !messages.length) throw new BotError('COMPANION_IMPORT_EMPTY', 'The selected source window is empty; inspect it before migration')
    if (new Set(messages.filter(message => message.direction === 'in').map(message => message.sender)).size > 1)
      throw new BotError('COMPANION_IMPORT_PARTICIPANTS', 'Select a private window with one incoming participant')
    const participants = [
      { id: this.identity.owner, sources: [...new Set(messages.filter(message => message.direction === 'in').map(message => message.sender))] },
      { id: this.identity.bot, sources: [...new Set(messages.filter(message => message.direction === 'out').map(message => message.selfId))] },
    ].map(item => ({ id: item.id, external: item.sources.map(id => ({ adapter: 'qq', id })) }))
    const imported: ConversationMessage[] = [], metadata: { id: string; previous: string; available: boolean }[] = []
    const handles = new Map<string, string>()
    const messageIds = new Map(messages.map(message => [message.id, `import:${message.id}`]))
    let missingAttachments = 0
    for (const message of messages) {
      const segments: Segment[] = []
      for (const segment of message.segments) {
        const copied = structuredClone(segment)
        if (copied.type === 'reply') copied.data.id = messageIds.get(String(copied.data.id)) ?? `import:${String(copied.data.id)}`
        if (['image', 'file'].includes(copied.type)) {
          const previous = typeof copied.data.attachmentId === 'string' ? copied.data.attachmentId : null
          if (previous && handles.has(previous)) copied.data.attachmentId = handles.get(previous)!
          else {
            let available = false
            if (source && previous) {
              const row = this.store.db.prepare('SELECT * FROM attachments WHERE id=? AND conversation=?').get(previous, source)
              if (row) {
                try { const info = await lstat(String(row.path)); available = info.isFile() && !info.isSymbolicLink() && info.size === Number(row.bytes) }
                catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
              }
            }
            if (available && previous) {
              const id = randomUUID(); handles.set(previous, id); metadata.push({ id, previous, available }); copied.data.attachmentId = id
            } else {
              delete copied.data.attachmentId; copied.data.unavailable = true; missingAttachments++
            }
          }
          // Only controller-issued handles can resolve media in the imported conversation.
          for (const key of ['url', 'file', 'path']) delete copied.data[key]
        }
        segments.push(copied)
      }
      imported.push({ ...message, id: messageIds.get(message.id)!, conversation: this.conversation,
        selfId: this.identity.bot, sender: message.direction === 'out' ? this.identity.bot : this.identity.owner,
        segments, source: { adapter: 'qq', conversation: message.conversation, message: message.id, participant: message.sender } })
    }
    const counts = { messages: imported.length, missingAttachments }
    this.store.transaction(() => {
      this.store.db.prepare('INSERT INTO companion_conversations(id,adapter,body) VALUES(?,?,?)').run(this.conversation, this.identity.adapter, JSON.stringify({
        ...counts, participants, owner: this.identity.owner, bot: this.identity.bot, source: source ?? null, importedAt: Date.now() }))
      for (const item of metadata) this.store.db.prepare(`INSERT INTO attachments(id,conversation,path,name,mime,bytes,text)
        SELECT ?,?,path,name,mime,bytes,text FROM attachments WHERE id=? AND conversation=?`)
        .run(item.id, this.conversation, item.previous, source!)
      for (const message of imported) this.store.append(message)
      this.store.db.prepare('UPDATE companion_conversations SET created_at=? WHERE id=?').run(Date.now(), this.conversation)
      this.store.setMeta(`chat.seed.${this.conversation}`, this.store.messageSequence(this.conversation))
      this.store.audit('companion_window_imported', { conversation: this.conversation, source: source ?? null, ...counts })
    })
    return counts
  }
  /** Resume only this platform's persisted work after its registry and history are ready. */
  resume(): void { this.chat.resume() }
  /** Wake a mode transition without changing ordinary queued-input deadlines. */
  wakePending(): void { this.chat.wakePending(this.conversation) }
  /** Re-admit eligible exact-model waits without resampling accepted input. */
  resumeWaiting(eligible: (model: string) => boolean): void { this.chat.resumeWaiting(eligible) }
  /** Accept one idempotent input after validating every owned attachment.
   * @param raw - Browser JSON input; arbitrary conversation IDs are rejected by the strict parser.
   * @returns The original receipt for an identical repeated request.
   */
  send(raw: unknown): CompanionReceipt {
    if (this.stopped) throw new BotError('COMPANION_STOPPED', 'Companion is stopping')
    if (!this.available()) throw new BotError('ADAPTER_DISABLED', 'Adapter is disabled')
    const input = companionInputSchema.parse(raw), hash = digest(input)
    const previous = this.store.db.prepare('SELECT * FROM companion_receipts WHERE conversation=? AND id=?').get(this.conversation, input.requestId)
    if (previous) {
      if (previous.input_hash !== hash) throw new BotError('COMPANION_REQUEST_CHANGED', 'The request ID belongs to different input')
      return z.object({ requestId: z.uuid(), messageId: z.string().transform(value => value as MessageId), acceptedAt: z.number() }).strict().parse(JSON.parse(String(previous.body)))
    }
    if (this.stopped || !this.available() || !this.store.settings().enabled) throw new BotError('COMPANION_DISABLED', 'Companion replies are disabled')
    if ((!input.text.trim() && !input.attachments.length) || input.text.length > this.config.maximumTextCharacters || input.attachments.length > this.config.maximumAttachments)
      throw new BotError('COMPANION_INPUT', 'Enter text or attach files within the configured limits')
    const segments: Segment[] = input.text ? [{ type: 'text', data: { text: input.text } }] : []
    for (const id of input.attachments) {
      const ref = this.attachments.get(this.conversation, id)
      segments.push({ type: ref.mime.startsWith('image/') ? 'image' : 'file', data: { attachmentId: ref.id, name: ref.name, mime: ref.mime, bytes: ref.bytes } })
    }
    const receipt = { requestId: input.requestId, messageId: `${this.identity.adapter}:${input.requestId}` as MessageId, acceptedAt: Date.now() }
    this.store.transaction(() => {
      this.chat.admit({ adapter: this.identity.adapter, id: receipt.messageId, conversation: this.conversation,
        participant: this.identity.owner, role: 'user', name: 'Owner', time: receipt.acceptedAt, segments }, this.identity.bot,
        { target: this.identity.owner, type: 'internal', mention: false })
      this.store.db.prepare('INSERT INTO companion_receipts VALUES(?,?,?,?)').run(this.conversation, input.requestId, hash, JSON.stringify(receipt))
    })
    this.chat.resume()
    return receipt
  }
  /** Return a bounded page before a receipt-order sequence; omitted cursor selects the latest page. */
  history(before?: number, limit = this.config.historyPageSize): CompanionHistory {
    this.requireReadable()
    const rows = this.store.db.prepare('SELECT seq,body FROM messages WHERE conversation=? AND seq<? ORDER BY seq DESC LIMIT ?')
      .all(this.conversation, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit).reverse()
    return { epoch: this.store.contextEpoch(this.conversation), messages: page.map(row => JSON.parse(String(row.body)) as ConversationMessage),
      before: hasMore ? Number(page[0]?.seq) : null, latest: this.store.messageSequence(this.conversation),
      ...(this.identity.adapter === 'qq' ? { recalledMessages: this.store.db.prepare('SELECT message FROM qq_recalls WHERE conversation=?').all(this.conversation).map(row => String(row.message)) } : {}) }
  }
  /** Return persisted work, memory and global pause status without credentials or runtime leases. */
  status() {
    this.requireReadable()
    return { epoch: this.store.contextEpoch(this.conversation), conversation: this.conversation, adapter: this.identity.adapter, enabled: this.store.settings().enabled && this.available(),
      qqPaused: true, busy: this.busy || !!this.store.db.prepare("SELECT id FROM tasks WHERE conversation=? AND state IN ('queued','generating','delivering','waiting_model') LIMIT 1").get(this.conversation),
      model: this.store.settings().chatInference.chat.model,
      work: this.store.db.prepare('SELECT id,state,error FROM tasks WHERE conversation=? ORDER BY rowid DESC LIMIT 8').all(this.conversation),
      jobs: this.store.db.prepare("SELECT kind,state,json_extract(body,'$.retries') retries,json_extract(body,'$.nextAt') nextAt FROM chat_jobs WHERE conversation=? AND state NOT IN ('completed','cancelled','superseded') ORDER BY rowid DESC LIMIT 8").all(this.conversation),
      memory: readChatMemory(this.store, this.conversation),
      cursor: Number(this.store.db.prepare('SELECT coalesce(max(seq),0) n FROM companion_events WHERE conversation=?').get(this.conversation)?.n),
    }
  }
  /** Read durable event notifications after a sequence for SSE catch-up. */
  events(after: number) {
    this.requireReadable()
    return this.store.db.prepare('SELECT seq,kind,entity,state FROM companion_events WHERE conversation=? AND seq>? ORDER BY seq LIMIT ?')
      .all(this.conversation, after, this.config.eventBatchSize)
  }
  /** Upload bounded supported media; document extraction remains local and on demand. */
  upload(raw: unknown) {
    if (!this.available()) return Promise.reject(new BotError('ADAPTER_DISABLED', 'Adapter is disabled'))
    return this.own(() => this.uploadFile(raw))
  }
  private async uploadFile(raw: unknown) {
    const input = z.object({ name: z.string().min(1).max(255), mime: z.string().min(1).max(255), base64: z.string() }).strict().parse(raw)
    if (input.name.includes('/') || input.name.includes('\\')) throw new BotError('COMPANION_FILENAME', 'Use a display filename without a path')
    const bytes = Buffer.from(input.base64, 'base64')
    if (bytes.toString('base64') !== input.base64 || !bytes.length) throw new BotError('COMPANION_UPLOAD', 'Expected a nonempty base64 attachment')
    const name = input.name.toLowerCase()
    const image = input.mime.startsWith('image/')
    const imageMime = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png'
      : bytes[0] === 255 && bytes[1] === 216 ? 'image/jpeg'
      : ['GIF87a','GIF89a'].includes(bytes.subarray(0,6).toString('ascii')) ? 'image/gif'
      : bytes.subarray(0,4).toString('ascii') === 'RIFF' && bytes.subarray(8,12).toString('ascii') === 'WEBP' ? 'image/webp' : null
    if (image ? imageMime !== input.mime : !/\.(txt|md|csv|tsv|json|pdf|docx|xlsx)$/i.test(name) || input.mime.startsWith('audio/'))
      throw new BotError('COMPANION_MEDIA_TYPE', 'Choose a supported image or document; audio is unavailable')
    const ref = await this.attachments.put(this.conversation, input.name, input.mime, bytes)
    return { id: ref.id, name: ref.name, mime: ref.mime, bytes: ref.bytes }
  }
  /** Resolve only a file owned by the fixed internal conversation. */
  attachment(id: string) { this.requireReadable(); return this.attachments.get(this.conversation, z.uuid().parse(id)) }
  /** Read immutable owned media bytes without accepting a filesystem path. */
  download(id: string): Promise<{ bytes: Buffer; mime: string; name: string }> { return this.own(() => this.readAttachment(id)) }
  private async readAttachment(id: string): Promise<{ bytes: Buffer; mime: string; name: string }> {
    const item = this.attachment(id), info = await lstat(item.path)
    if (!info.isFile() || info.isSymbolicLink() || info.size !== item.bytes || info.size > this.store.settings().maxAttachmentBytes)
      throw new BotError('ATTACHMENT_CHANGED', 'The saved attachment is unavailable or changed')
    const bytes = await readFile(item.path)
    if (bytes.length !== item.bytes) throw new BotError('ATTACHMENT_CHANGED', 'The saved attachment changed while reading')
    return { bytes, mime: item.mime, name: item.name }
  }
  private requireReadable(): void {
    if (this.store.db.prepare("SELECT state FROM companion_conversations WHERE id=?").get(this.conversation)?.state !== 'active')
      throw new BotError('CONVERSATION_GONE', 'Conversation is being deleted or no longer exists')
  }
  private own<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new BotError('COMPANION_STOPPED', 'Companion is stopping'))
    const work = operation().finally(() => this.operations.delete(work))
    this.operations.add(work)
    return work
  }
  /** Stop only the current response batch. */
  cancel(): Promise<void> { return this.chat.cancel(this.conversation) }
  /** Cancel every admitted batch before plugin shutdown or permanent deletion. */
  async stop(): Promise<void> {
    this.store.db.prepare('DELETE FROM meta WHERE key=?').run(`behavior.force-wake.${this.conversation}`)
    this.stopped = true
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE tasks SET state='cancelled',error='ADAPTER_STOPPED' WHERE conversation=? AND state IN ('queued','generating','delivering','waiting_model')").run(this.conversation)
      this.store.db.prepare("UPDATE chat_jobs SET state='cancelled' WHERE conversation=? AND state NOT IN ('completed','failed','superseded')").run(this.conversation)
      this.store.db.prepare("UPDATE chat_deliveries SET state='cancelled' WHERE conversation=? AND state IN ('ready','waiting')").run(this.conversation)
    })
    await this.close()
  }
  /** Drain model work before the database closes. */
  async close(): Promise<void> {
    this.stopped = true
    await this.chat.close()
    await Promise.allSettled(this.operations)
  }
}

/** Internal adapter input normalization and compatibility main-conversation facade. */
export class Companion extends ConversationService {
  constructor(store: Store, attachments: AttachmentStore, generate: ChatGenerator, config: CompanionConfig,
    conversation: ConversationId = internalConversation, available: () => boolean = () => true) {
    super(store, attachments, generate, config, conversation,
      { adapter: 'internal' as AdapterId, bot: companionBot, owner: companionOwner }, available)
  }
}
