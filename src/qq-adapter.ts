import { storyFor } from './story-runtime.ts'
import { pluginsFor } from './conversation-plugins.ts'
import { storyPaused } from './story-state.ts'
/** NapCat messages and notices use durable admission, bounded media and acknowledged delivery. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Store, Segment } from './store.ts'
import type { AdapterPlugin } from './adapter-registry.ts'
import { ConversationService, companionConfigSchema } from './companion.ts'
import type { AdapterId, ConversationId, ParticipantId, MessageId } from './chat-platform.ts'
import type { AttachmentStore } from './attachments.ts'
import type { ChatGenerator } from './chat-engine.ts'
import type { ManagedServices } from './managed-services.ts'
import { MemoryIdentities } from './memory-identities.ts'
import type { MemoryRuntime } from './memory-runtime.ts'
import { qqMessageSchema, qqNoticeSchema } from './qq-events.ts'
import { QqMedia } from './qq-media.ts'
import { sendPoke } from './qq-poke.ts'
import { chatDeliverySchema } from './chat-delivery.ts'
import { typingConversations } from './chat-inference.ts'
import { behaviorFor } from './behavior.ts'
import { QqTyping } from './qq-typing.ts'
import { publishMasterProfile } from './master-template.ts'
import type { StickerCache } from './stickers.ts'

/** Adapter policy never contains process paths or private transport credentials. */
export const qqConfigSchema = z.object({ ownerAccount: z.string().regex(/^\d+$/).nullable().default(null),
  groups: z.array(z.string().regex(/^\d+$/)).default([]), probability: z.number().min(0).max(1).optional(),
  reconnectMs: z.number().int().min(100).max(60000).default(3000), requestTimeoutMs: z.number().int().min(1000).max(120000).default(15000),
  mediaTimeoutMs: z.number().int().min(1000).max(600000).default(120000),
  typingEnabled: z.boolean().default(true), typingPollMs: z.number().int().min(100).max(5000).default(500),
  typingRefreshMs: z.number().int().min(1000).max(30000).default(5000),
  typingTimeoutMs: z.number().int().min(100).max(15000).default(3000),
}).strict()

const controllerReplyPrefixSchema = z.tuple([
  z.object({ type: z.literal('reply'), data: z.object({ id: z.string().regex(/^-?\d+$/) }).strict() }).strict(),
  z.object({ type: z.literal('at'), data: z.object({ qq: z.string().regex(/^\d+$/) }).strict() }).strict(),
  z.object({ type: z.literal('text'), data: z.object({ text: z.literal(' ') }).strict() }).strict(),
])

/** One connection owns correlation IDs; a lost acknowledgement is never automatically replayed. */
export class QqAdapter implements AdapterPlugin {
  readonly id = 'qq'
  readonly name = 'QQ / NapCat'
  readonly version = 2
  readonly defaultEnabled = false
  readonly capabilities = { debugConversations: false, attachments: true, audioOutput: true, stickerClassification: true }
  readonly configuration = qqConfigSchema
  private config = qqConfigSchema.parse({})
  private socket: WebSocket | undefined
  private reconnect: ReturnType<typeof setTimeout> | undefined
  private closed = true
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private receiving = new Set<Promise<void>>()
  private openConversation: ((conversation: ConversationId, name: string) => ConversationService) | undefined
  private bot = ''
  private friends = new Set<string>()
  private friendsReady = false
  private identities: MemoryIdentities
  private media: QqMedia
  private lifetime = new AbortController()
  private queues = new Map<string, Promise<void>>()
  private conversations = new Map<string, ConversationService>()
  private typing: QqTyping | undefined
  private actions = new Map<string, { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void }>()
  constructor(private store: Store, private attachments: AttachmentStore, private generate: ChatGenerator,
    private services: ManagedServices, private memory: MemoryRuntime, stickers?: StickerCache) {
    this.identities = memory.events.identities
    this.media = new QqMedia(store, attachments, services, (action, params) => this.call(action, params), stickers)
  }
  /** Ready requires authenticated protocol access and an admitted friend directory. */
  get connected(): boolean { return !this.closed && this.socket?.readyState === WebSocket.OPEN && this.friendsReady }
  start(service: ConversationService): void { if (this.connected) service.resume() }
  stop(service: ConversationService): Promise<void> { return service.stop() }
  create(conversation: ConversationId, available: () => boolean): ConversationService {
    const parts = conversation.split(':'), kind = parts[2] === 'group' ? 'group' : 'private', peer = parts[3] ?? ''
    const service = new ConversationService(this.store, this.attachments, this.generate, companionConfigSchema.parse({}), conversation,
      { adapter: 'qq' as AdapterId, bot: (parts[1] ?? '') as ParticipantId, owner: peer as ParticipantId }, available,
      { kind: 'external', selfId: parts[1] ?? '', audioOutput: true, checkAudio: () => this.checkAudio(), owns: id => id === conversation,
        allowed: (_id, settings) => settings.enabled && available() && !this.closed && (kind === 'private' || this.config.groups.includes(peer)),
        settled: id => {
          if (!id.startsWith('qq-action:')) return
          const identity = id.slice('qq-action:'.length), waiter = this.actions.get(identity)
          const state = this.store.db.prepare('SELECT state FROM qq_actions WHERE id=?').get(identity)?.state
          if (state === 'sent') waiter?.resolve()
          else {
            this.store.db.prepare("UPDATE qq_actions SET state='failed',error='QQ_ACTION_CANCELLED' WHERE id=? AND state='ready'").run(identity)
            waiter?.reject(new BotError('QQ_ACTION_STOPPED', 'QQ action did not complete; inspect its receipt'))
          }
          this.actions.delete(identity)
        },
        validate: async (_owner, messages) => {
          for (const [index, segments] of messages.entries()) {
            this.validateReplyPrefix(conversation, segments, index === 0)
            for (const segment of segments) {
              if (segment.type === 'record') {
                if (segments.length !== 1 || segment.data.source !== 'tts' || segment.data.status !== 'ready')
                  throw new BotError('ATTACHMENT_DENIED', 'Only a controller-generated voice may be sent')
                await this.checkAudio()
                const item = await this.attachments.storedBytes(conversation, String(segment.data.attachmentId ?? ''))
                if (item.mime !== 'audio/wav') throw new BotError('ATTACHMENT_DENIED', 'Voice must be a stored WAV')
              }
              if (segment.type === 'image') {
                const id = String(segment.data.attachmentId ?? '')
                if (!this.store.visibleContext(conversation).some(message => message.segments.some(part =>
                  part.type === 'image' && part.data.attachmentId === id))) throw new BotError('ATTACHMENT_DENIED', 'Image is outside the current conversation window')
                await this.attachments.imageBytes(conversation, id)
              }
            }
          }
        },
        send: async (route, text, identity, content) => {
          if (content?.length === 1 && content[0]?.type === 'poke') {
            const action = String(content[0].data.action ?? ''), target = String(content[0].data.target ?? '')
            await sendPoke(this.store, conversation, target, action, () => this.authorizePoke(conversation, target),
              (name, params) => this.call(name, params))
            return null
          }
          const epoch = this.store.contextEpoch(conversation)
          this.validateReplyPrefix(conversation, content ?? [], identity.endsWith(':reply:0'))
          const normalized: Segment[] = []
          for (const segment of content ?? [{ type: 'text', data: { text } }]) {
            if (segment.type === 'record') {
              if (content?.length !== 1 || segment.data.source !== 'tts' || segment.data.status !== 'ready')
                throw new BotError('ATTACHMENT_DENIED', 'Only a controller-generated voice may be sent')
              await this.checkAudio()
              const { bytes, mime } = await this.attachments.storedBytes(conversation, String(segment.data.attachmentId ?? ''))
              if (mime !== 'audio/wav') throw new BotError('ATTACHMENT_DENIED', 'Voice must be a stored WAV')
              normalized.push({type:'record',data:{file:`base64://${bytes.toString('base64')}`}})
            } else if (segment.type === 'image') {
              const id = String(segment.data.attachmentId ?? '')
              if (!this.store.visibleContext(conversation).some(message => message.segments.some(part =>
                part.type === 'image' && part.data.attachmentId === id))) throw new BotError('ATTACHMENT_DENIED', 'Image is outside the current conversation window')
              const { bytes } = await this.attachments.imageBytes(conversation, id)
              normalized.push({ type: 'image', data: { file: `base64://${bytes.toString('base64')}` } })
            } else if (['text','face','reply','at'].includes(segment.type)) normalized.push(segment)
            else throw new BotError('QQ_AUDIO_OUTPUT_DISABLED', 'Unsupported outgoing segment')
          }
          const message: Segment[] = route.mention && kind === 'group' && !normalized.some(segment => ['record','reply'].includes(segment.type))
            ? [{ type: 'at', data: { qq: route.target.split('/')[1] ?? '' } }, { type: 'text', data: { text: ' ' } }, ...normalized] : normalized
          this.validateReplyPrefix(conversation, content ?? [], identity.endsWith(':reply:0'))
          if (epoch !== this.store.contextEpoch(conversation) || !available() || !this.store.settings().enabled || this.closed ||
            kind === 'group' && !this.config.groups.includes(peer))
            throw new BotError('ONEBOT_NOT_DISPATCHED', 'QQ delivery authorization changed before dispatch')
          const result = await this.call(kind === 'group' ? 'send_group_msg' : 'send_private_msg',
            { [kind === 'group' ? 'group_id' : 'user_id']: peer, message })
          return String(z.object({ message_id: z.union([z.string(), z.number()]) }).parse(result).message_id)
        } })
    this.conversations.set(conversation, service)
    return service
  }
  /** Only the controller's first-bubble prefix may quote a local incoming message. */
  private validateReplyPrefix(conversation: string, segments: readonly Segment[], first: boolean): void {
    if (!segments.some(segment => segment.type === 'reply' || segment.type === 'at')) return
    const prefix = controllerReplyPrefixSchema.safeParse(segments.slice(0, 3))
    const parts = conversation.split(':')
    if (!first || parts[2] !== 'group' || !prefix.success || segments.length < 4 ||
      segments.slice(3).some(segment => ['reply','at','record'].includes(segment.type)))
      throw new BotError('ONEBOT_NOT_DISPATCHED', 'Invalid controller-owned group reply prefix')
    const messageId = prefix.data[0].data.id, sender = prefix.data[1].data.qq
    const target = this.store.db.prepare(`SELECT body FROM messages m WHERE conversation=? AND id=?
      AND NOT EXISTS(SELECT 1 FROM qq_recalls r WHERE r.conversation=m.conversation AND r.message=m.id)`).get(conversation, messageId)
    const stored = target ? z.object({ direction: z.literal('in'), sender: z.literal(sender), selfId: z.literal(parts[1] ?? '') })
      .loose().safeParse(JSON.parse(String(target.body))) : null
    if (!stored?.success) throw new BotError('ONEBOT_NOT_DISPATCHED', 'Group reply target is unavailable or its sender changed')
  }
  private async checkAudio(): Promise<void> {
    if (!this.connected) throw new BotError('AUDIO_UNAVAILABLE', 'QQ is not connected')
    const result = z.object({yes:z.boolean()}).parse(await this.call('can_send_record', {}))
    if (!result.yes) throw new BotError('AUDIO_UNAVAILABLE', 'QQ cannot send voice messages')
  }
  async activate(raw: unknown, open: (conversation: ConversationId, name: string) => ConversationService): Promise<void> {
    this.config = qqConfigSchema.parse(raw); this.openConversation = open; this.closed = false
    publishMasterProfile(this.store, this.id, null)
    this.lifetime = new AbortController()
    for (const row of this.store.db.prepare(`SELECT a.account FROM memory_accounts a JOIN memory_people p ON p.id=a.person
      WHERE a.namespace='main' AND a.platform='qq' AND p.owner=1`).all())
      if (row.account !== this.config.ownerAccount) this.identities.unlink('main', 'qq', String(row.account), true)
    if (this.config.ownerAccount) this.identities.owner('main', 'qq', this.config.ownerAccount)
    await this.connect()
  }
  /** Synchronize global sleep state without changing it on a transport failure. */
  async syncOnline(sleeping: boolean): Promise<void> {
    const desired = sleeping ? 1016 : 0
    if (!this.connected || this.store.getMeta<number>('qq.online.confirmed', -1) === desired) return
    this.store.setMeta('qq.online.desired',desired)
    try { await this.call('set_online_status',{ status:10,ext_status:desired,battery_status:0 }); this.store.setMeta('qq.online.confirmed',desired);this.store.setMeta('qq.online.error',null) }
    catch (error) {this.store.setMeta('qq.online.error',error instanceof BotError ? error.code : 'QQ_STATUS_FAILED')}
  }
  private async connect(): Promise<void> {
        if (this.closed) return
    const connection = await this.services.onebot()
    if (!connection) { this.store.setMeta('qq.connection', { connected: false, error: 'NAPCAT_UNCONFIGURED' }); return }
    if (this.closed) return
    const url = new URL(connection.url)
    url.searchParams.set('access_token', connection.token)
    const socket = new WebSocket(url)
    this.socket = socket
    socket.addEventListener('open', () => {
      this.friendsReady = false
      publishMasterProfile(this.store, this.id, null)
      this.store.setMeta('qq.connection', { connected: false, error: 'ONEBOT_INITIALIZING' })
      void this.call('get_login_info', {}).then(async value => {
        this.bot = String(z.object({ user_id: z.union([z.string(), z.number()]) }).parse(value).user_id)
        const friends = z.array(z.object({ user_id: z.union([z.string(), z.number()]) }).loose()).parse(await this.call('get_friend_list', {}))
        await this.refreshMasterProfile(friends, socket)
        if (this.closed || this.socket !== socket) return
        this.friends = new Set(friends.map(friend => String(friend.user_id))); this.friendsReady = true
        this.store.setMeta('qq.connection', { connected: true, error: null, account: this.bot })
        this.store.setMeta('qq.online.confirmed',-1)
        this.startTyping()
        for (const service of this.conversations.values()) service.resume()
        for (const row of this.store.db.prepare("SELECT DISTINCT conversation FROM qq_receipts WHERE state IN ('pending','preparing','prepared') ORDER BY seq").all())
          this.enqueue(String(row.conversation))
      }).catch(() => {
        this.store.setMeta('qq.connection', { connected: false, error: 'ONEBOT_LOGIN_FAILED' })
        if (socket.readyState === WebSocket.OPEN) socket.close()
      })
    })
    socket.addEventListener('message', event => {
      const work = this.receive(String(event.data)).catch(error => this.store.audit('qq_input_failed', { code: error instanceof BotError ? error.code : 'ONEBOT_INPUT_INVALID' }))
      this.receiving.add(work); void work.finally(() => this.receiving.delete(work))
    })
    socket.addEventListener('error', () => { this.store.setMeta('qq.connection', { connected: false, error: 'ONEBOT_CONNECTION_FAILED' }) })
    socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new BotError('ONEBOT_OUTCOME_UNKNOWN', 'Connection closed before acknowledgement')) }
      this.pending.clear()
      const typing = this.typing
      this.typing = undefined
      if (typing) {
        const stopped = typing.stop(false)
        this.receiving.add(stopped); void stopped.finally(() => this.receiving.delete(stopped))
      }
      this.store.setMeta('qq.connection', { connected: false, error: this.closed ? null : 'ONEBOT_DISCONNECTED' })
      if (!this.closed) this.reconnect = setTimeout(() => { void this.connect().catch(() => {
        this.store.setMeta('qq.connection', { connected: false, error: 'ONEBOT_RECONNECT_FAILED' })
      }) }, this.config.reconnectMs)
    })
  }
  private async refreshMasterProfile(friends: readonly { user_id: string | number; [key: string]: unknown }[], socket: WebSocket): Promise<void> {
    const account = this.config.ownerAccount
    if (!account) return
    let nickname: string
    try {
      const friend = friends.find(item => String(item.user_id) === account)
      const cached = z.string().trim().min(1).safeParse(friend?.nickname)
      if (cached.success) nickname = cached.data
      else {
        const profile = z.object({ user_id: z.union([z.string(), z.number()]).transform(String),
          nickname: z.string().trim().min(1) }).loose().parse(await this.call('get_stranger_info', { user_id: account, no_cache: true }))
        if (profile.user_id !== account) throw new BotError('MASTER_PROFILE_ACCOUNT_MISMATCH', 'QQ returned another account profile')
        nickname = profile.nickname
      }
    } catch (error) {
      if (!(error instanceof BotError) && !(error instanceof z.ZodError)) throw error
      if (!this.closed && this.socket === socket) this.store.audit('master_profile_unavailable', {
        adapter: this.id, code: error instanceof BotError ? error.code : 'MASTER_PROFILE_INVALID',
      })
      return
    }
    if (!this.closed && this.socket === socket && this.config.ownerAccount === account)
      publishMasterProfile(this.store, this.id, { account, nickname, platform: 'QQ' })
  }
  private startTyping(): void {
    if (!this.config.typingEnabled) return
    this.typing = new QqTyping(() => {
      if (!this.connected || !this.store.settings().enabled) return new Set<string>()
      const peers = new Set<string>()
      for (const conversation of typingConversations(this.store)) {
        const [adapter, bot, kind, peer, extra] = conversation.split(':')
        if (adapter === 'qq' && bot === this.bot && kind === 'private' && peer && extra === undefined && this.friends.has(peer))
          peers.add(peer)
      }
      return peers
    }, async (peer, active) => {
      await this.call('set_input_status', { user_id: peer, event_type: active ? 1 : 0 }, this.config.typingTimeoutMs)
    }, (peer, error) => {
      this.store.audit('qq_typing_failed', { peer, code: error instanceof BotError ? error.code : 'QQ_TYPING_FAILED' })
    }, { pollMs: this.config.typingPollMs, refreshMs: this.config.typingRefreshMs })
    this.typing.start()
  }

  /** Execute one OneBot action; timeout means unknown rather than safe retry.
   * @param action - Protocol action selected by the adapter.
   * @param params - Validated action parameters.
   * @param timeoutMs - Request deadline; transient input status uses its own shorter deadline.
   * @returns Acknowledged protocol result without a fabricated message ID.
   */
  call(action: string, params: Record<string, unknown>, timeoutMs = this.config.requestTimeoutMs): Promise<unknown> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new BotError('ONEBOT_OFFLINE', 'QQ is not connected'))
    const echo = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(echo); reject(new BotError('ONEBOT_OUTCOME_UNKNOWN', 'QQ acknowledgement timed out')) }, timeoutMs)
      this.pending.set(echo, { resolve, reject, timer })
      try { this.socket!.send(JSON.stringify({ action, params, echo })) }
      catch (error) { clearTimeout(timer); this.pending.delete(echo); reject(error) }
    })
  }
  private async receive(raw: string): Promise<void> {
    const value: unknown = JSON.parse(raw)
    const response = z.object({ echo: z.string(), status: z.string(), retcode: z.number(), data: z.unknown().optional() }).loose().safeParse(value)
    if (response.success) {
      const pending = this.pending.get(response.data.echo)
      if (pending) {
        clearTimeout(pending.timer); this.pending.delete(response.data.echo)
        if (response.data.status === 'ok' && response.data.retcode === 0) pending.resolve(response.data.data)
        else pending.reject(new BotError('ONEBOT_REJECTED', 'QQ rejected this operation'))
      }
      return
    }
    if (this.closed) return
    const notice = qqNoticeSchema.safeParse(value)
    if (notice.success) { await this.notice(notice.data); return }
    const parsed = qqMessageSchema.safeParse(value)
    if (!parsed.success) return
    const message = parsed.data, bot = String(message.self_id), user = String(message.user_id)
    if (this.bot && this.bot !== bot || user === bot) return
    this.bot = bot
    if (message.message_type === 'private' && (!this.friendsReady || !this.friends.has(user))) return
    const peer = message.message_type === 'group' ? String(message.group_id ?? '') : user
    if (message.message_type === 'group' && !this.config.groups.includes(peer)) return
    const conversation = `qq:${bot}:${message.message_type}:${peer}` as ConversationId
    if (this.store.db.prepare('SELECT id FROM messages WHERE conversation=? AND id=?').get(conversation, String(message.message_id))) return
    if (this.store.db.prepare('SELECT id FROM qq_receipts WHERE conversation=? AND id=?').get(conversation, message.message_id)) return
    this.identities.register({ conversation, namespace: 'main', platform: 'qq', kind: message.message_type, peer, adapter: 'qq' })
    this.identities.observe('main', 'qq', user, message.sender.card || message.sender.nickname || user)
    if (user === this.config.ownerAccount && message.sender.nickname?.trim())
      publishMasterProfile(this.store, this.id, { account: user, nickname: message.sender.nickname.trim(), platform: 'QQ' })
    if (this.config.ownerAccount) this.identities.owner('main', 'qq', this.config.ownerAccount)
    const service = this.openConversation?.(conversation, `${message.message_type === 'group' ? 'QQ Group' : 'QQ'} ${peer}`)
    if (!service) throw new BotError('ADAPTER_UNAVAILABLE', 'QQ conversation factory is unavailable')
    this.memory.seed(conversation)
    const mention = message.message.some(segment => segment.type === 'at' && String(segment.data.qq) === bot)
    const text = message.message.filter(segment => segment.type === 'text').map(segment => String(segment.data.text ?? '')).join('')
    this.conversations.set(conversation, service)
    const pluginCommand = pluginsFor(this.store).matches(message.message, bot)
    let bindingHandled = false
    if (!pluginCommand && !storyPaused(this.store,conversation) && message.message_type === 'private' && /^(?:同意|确认绑定|拒绝)(?:绑定)?(?:\s+[a-f0-9-]{36})?[。！!\s]*$/.test(text.trim())) {
      try {
        this.identities.decide(conversation, text.match(/[a-f0-9-]{36}/)?.[0], text.startsWith('拒绝') ? 'reject' : 'accept')
        bindingHandled = true
      } catch (error) {
        if (!(error instanceof BotError) || error.code !== 'IDENTITY_AMBIGUOUS') throw error
      }
    }
    const selected = true
    void bindingHandled; void mention
    this.store.transaction(() => {
    this.store.db.prepare("INSERT OR IGNORE INTO qq_receipts(conversation,id,state,selected,body) VALUES(?,?,'pending',?,?)")
      .run(conversation, message.message_id, selected ? 1 : 0, JSON.stringify(message))
    if(!pluginCommand && !storyPaused(this.store,conversation)) behaviorFor(this.store)?.air.receipt(conversation,message.message_id)
    if(!pluginCommand && !storyPaused(this.store,conversation)) behaviorFor(this.store)?.incomingTurns.changed(conversation)
    if (!pluginCommand && !storyPaused(this.store,conversation) && message.message.some(segment => ['text','image','file','record'].includes(segment.type)))
      behaviorFor(this.store)?.ownerMessage(conversation, message.message_id, Date.now())
    if(!pluginCommand) storyFor(this.store)?.receipt(conversation,message.message_id,message.message.some(segment=>['text','image','file','record'].includes(segment.type)))
    })
    this.enqueue(conversation)
  }
  private enqueue(conversation: string): void {
    if (this.queues.has(conversation) || this.closed) return
    const work = this.drain(conversation).catch(error => {
      this.store.audit('qq_receipt_failed', { conversation, code: error instanceof BotError ? error.code : 'QQ_RECEIPT_FAILED' })
    }).finally(() => { this.queues.delete(conversation) })
    this.queues.set(conversation, work)
  }
  private async drain(conversation: string): Promise<void> {
    for (;;) {
      if (this.closed) return
      const row = this.store.db.prepare("SELECT * FROM qq_receipts WHERE conversation=? AND state IN ('pending','preparing','prepared') ORDER BY seq LIMIT 1").get(conversation)
      if (!row) return
      const message = qqMessageSchema.parse(JSON.parse(String(row.body))), peer = message.group_id ?? message.user_id
      if (message.self_id !== this.bot || message.message_type === 'private' && !this.friends.has(message.user_id) ||
        message.message_type === 'group' && !this.config.groups.includes(peer)) {
        this.store.db.prepare("UPDATE qq_receipts SET state='denied' WHERE seq=?").run(Number(row.seq)); continue
      }
      const service = this.conversations.get(conversation) ?? this.openConversation?.(conversation as ConversationId, `QQ ${peer}`)
      if (!service) throw new BotError('ADAPTER_UNAVAILABLE', 'QQ conversation is unavailable')
      this.conversations.set(conversation, service)
      let segments: Segment[] = row.segments ? z.array(z.object({ type: z.string(), data: z.record(z.string(),
        z.union([z.string(),z.number(),z.boolean()])) })).parse(JSON.parse(String(row.segments))) : []
      if (row.state !== 'prepared' && pluginsFor(this.store).matches(message.message,message.self_id)) {
        segments = message.message
        this.store.db.prepare("UPDATE qq_receipts SET state='prepared',segments=? WHERE seq=?").run(JSON.stringify(segments),Number(row.seq))
      } else if (row.state !== 'prepared') {
        this.store.db.prepare("UPDATE qq_receipts SET state='preparing' WHERE seq=?").run(Number(row.seq))
        try {
          segments = await this.media.prepare(conversation, message, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.config.mediaTimeoutMs)]),
            progress => { this.store.db.prepare('UPDATE qq_receipts SET segments=? WHERE seq=?').run(JSON.stringify(progress), Number(row.seq)) }, segments)
        } catch (error) {
          if (this.closed) return
          const code = error instanceof BotError ? error.code : 'QQ_MEDIA_TIMEOUT'
          const progress = this.store.db.prepare('SELECT segments FROM qq_receipts WHERE seq=?').get(Number(row.seq))?.segments
          if (typeof progress === 'string') segments = z.array(z.object({ type: z.string(), data: z.record(z.string(),
            z.union([z.string(),z.number(),z.boolean()])) })).parse(JSON.parse(progress))
          segments = segments.map(segment => segment.data.status === 'preparing'
            ? { ...segment, data: { ...segment.data, status: 'failed', error: code } } : segment)
          segments.push(...message.message.slice(segments.length).map(segment => ({ type: segment.type === 'record' ? 'record' : 'unsupported',
            data: { originalType: segment.type, status: 'failed', error: code } })))
          this.store.audit('qq_media_failed', { conversation, message: message.message_id, code })
        }
        this.store.db.prepare("UPDATE qq_receipts SET state='prepared',segments=? WHERE seq=?").run(JSON.stringify(segments), Number(row.seq))
      }
      const recalled = this.store.db.prepare('SELECT seq FROM qq_recalls WHERE conversation=? AND message=?').get(conversation, message.message_id)
      const mention = message.message.some(segment => segment.type === 'at' && String(segment.data.qq) === message.self_id)
      service.receive({ adapter: 'qq' as AdapterId, conversation: conversation as ConversationId, id: message.message_id as MessageId,
          participant: message.user_id as ParticipantId, role: 'user', name: message.sender.card || message.sender.nickname || message.user_id,
          time: message.time * 1000, segments }, { target: `${peer}/${message.user_id}`, type: message.message_type, mention }, Boolean(row.selected) && !recalled,
        () => { this.store.db.prepare("UPDATE qq_receipts SET state='committed' WHERE seq=?").run(Number(row.seq)) })
      void this.typing?.refresh()
    }
  }
  private async notice(notice: z.infer<typeof qqNoticeSchema>): Promise<void> {
    if (notice.self_id !== this.bot) return
    const kind = notice.group_id ? 'group' : 'private', peer = notice.group_id ?? (notice.user_id === this.bot ? notice.target_id : notice.user_id)
    if (!peer || kind === 'group' && !this.config.groups.includes(peer) || kind === 'private' && !this.friends.has(peer)) return
    const conversation = `qq:${this.bot}:${kind}:${peer}` as ConversationId
    if (notice.notice_type === 'group_upload' || notice.notice_type === 'offline_file') {
      const file = z.object({ id: z.string(), name: z.string(), busid: z.union([z.number(),z.string()]).optional() }).loose().safeParse(notice.file)
      if (!file.success) { this.store.audit('qq_file_notice_invalid', { conversation }); return }
      await this.receive(JSON.stringify({ post_type: 'message', message_type: kind, self_id: notice.self_id, user_id: notice.user_id,
        ...(notice.group_id ? { group_id: notice.group_id } : {}), message_id: notice.message_id ?? `file:${file.data.id}`, time: notice.time,
        sender: { nickname: notice.user_id }, message: [{ type: 'file', data: { file_id: file.data.id, name: file.data.name, busid: file.data.busid ?? 0 } }] }))
      return
    }
    if (notice.notice_type === 'group_recall' || notice.notice_type === 'friend_recall') {
      if (!notice.message_id) return
      this.store.db.prepare('INSERT OR IGNORE INTO qq_recalls(conversation,message,operator,time,epoch) VALUES(?,?,?,?,?)')
        .run(conversation, notice.message_id, notice.operator_id ?? notice.user_id, notice.time * 1000, this.store.contextEpoch(conversation))
      behaviorFor(this.store)?.recallOwnerMessage(conversation, notice.message_id)
      await this.conversations.get(conversation)?.recall(notice.message_id)
      return
    }
    if (notice.notice_type === 'notify' && notice.sub_type === 'poke' && notice.user_id !== this.bot && notice.target_id) {
      await this.receive(JSON.stringify({ post_type: 'message', message_type: kind, self_id: notice.self_id, user_id: notice.user_id,
        ...(notice.group_id ? { group_id: notice.group_id } : {}), message_id: `poke:${randomUUID()}`, time: notice.time,
        sender: { nickname: notice.user_id }, message: [{ type: 'poke', data: { qq: notice.target_id } }] }))
    }
  }
  /** Persist one explicit poke without adding an automatic response policy.
   * @param conversation - Admitted private or group conversation.
   * @param target - Current participant account, or the incoming poke's actor for a reply.
   * @param identity - Caller-owned idempotency key.
   * @returns Confirmed action status; OneBot need not return a message ID.
   */
  poke(conversation: ConversationId, target: string, identity: string): Promise<void> {
    this.authorizePoke(conversation, target)
    z.string().min(1).parse(identity)
    const existing = this.store.db.prepare('SELECT * FROM qq_actions WHERE id=?').get(identity), body = JSON.stringify({ target })
    if (existing && (existing.conversation !== conversation || existing.body !== body))
      throw new BotError('QQ_ACTION_CONFLICT', 'Poke identity belongs to different input')
    if (existing?.state === 'sent') return Promise.resolve()
    if (existing && !['ready','sending'].includes(String(existing.state)))
      throw new BotError('QQ_ACTION_STOPPED', 'Inspect the prior poke result before creating another operation')
    const waiting = this.actions.get(identity)
    if (waiting) return waiting.promise
    const service = this.conversations.get(conversation)
    if (!service) throw new BotError('ADAPTER_UNAVAILABLE', 'QQ conversation has not been admitted')
    if (!existing) this.store.transaction(() => {
      this.store.db.prepare("INSERT INTO qq_actions VALUES(?,?,'ready',?,NULL)").run(identity, conversation, body)
      const parts = conversation.split(':')
      const delivery = chatDeliverySchema.parse({ ids: [`qq-action:${identity}`], target: `${parts[3]}/${target}`, type: parts[2], mention: false,
        version: null, minimumDelayMs: 0, maximumDelayMs: 0,
        items: [{ text: '', segments: [{ type: 'poke', data: { action: identity, target } }], state: 'pending', nextAt: null, messageId: null }] })
      this.store.db.prepare("INSERT INTO chat_deliveries VALUES(?,?,?,'ready',?)")
        .run(`qq-action:${identity}`, conversation, this.store.contextEpoch(conversation), JSON.stringify(delivery))
    })
    const promise = new Promise<void>((resolve, reject) => { this.actions.set(identity, { promise: Promise.resolve(), resolve, reject }) })
    this.actions.get(identity)!.promise = promise
    service.resume()
    return promise
  }
  private authorizePoke(conversation: ConversationId, target: string): void {
      z.string().regex(/^\d+$/).parse(target)
      const parts = conversation.split(':'), peer = parts[3]
      if (this.closed || !this.connected || parts[1] !== this.bot || !peer || !this.store.settings().enabled ||
        parts[2] === 'group' && !this.config.groups.includes(peer) || parts[2] === 'private' && (!this.friends.has(peer) || target !== peer))
        throw new BotError('CHAT_ACCESS_DENIED', 'QQ poke target is unavailable')
      if (parts[2] === 'group' && !this.store.db.prepare("SELECT id FROM messages WHERE conversation=? AND json_extract(body,'$.sender')=? LIMIT 1").get(conversation, target))
        throw new BotError('CHAT_ACCESS_DENIED', 'Poke target is not a known participant in this group')
  }
  /** Send an account-binding notice through the same connected platform with durable caller ownership. */
  async notify(platform: string, account: string, text: string): Promise<string> {
    if (platform !== 'qq') throw new BotError('IDENTITY_PLATFORM_UNAVAILABLE', 'This platform cannot receive confirmation messages')
    const result = await this.call('send_private_msg', { user_id: account, message: [{ type: 'text', data: { text } }] })
    return String(z.object({ message_id: z.union([z.string(), z.number()]) }).parse(result).message_id)
  }
  async deactivate(): Promise<void> {
    this.closed = true
    this.lifetime.abort()
    await this.typing?.stop()
    this.typing = undefined
    for (const action of this.actions.values()) action.reject(new BotError('ADAPTER_STOPPED', 'QQ adapter is stopping'))
    this.actions.clear()
    if (this.reconnect) clearTimeout(this.reconnect)
    const socket = this.socket
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>(resolve => {
        socket.addEventListener('close', () => resolve(), { once: true }); socket.close()
      })
    }
    await Promise.allSettled(this.receiving)
    await Promise.allSettled(this.queues.values())
    this.store.db.prepare("UPDATE qq_actions SET state='failed',error='ADAPTER_STOPPED' WHERE state='ready'").run()
    this.conversations.clear()
    this.socket = undefined
  }
}
