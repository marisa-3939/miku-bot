/** Confirmed replies bind summary evidence to the exact counted Chat request. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError, digest, frozenSettingsSchema } from './config.ts'
import { inferenceSnapshotSchema } from './inference-config.ts'
import { nativeMessageSchema, conversationMessageSchema, windowEntrySchema, projectWindowEntries, readWindowEntries } from './window-entries.ts'
import { windowAccess, authorizeWindowAccess } from './window-augmentation.ts'
import { projectNewMessages, conversationPresentation, type ConversationMedia, type NativeMessage } from './conversation-context.ts'

const accessSchema = z.object({ namespace: z.string(), identities: z.number(), deletions: z.number() }).nullable()
const bindingSchema = z.object({
  prefixLength: z.number().int().nonnegative(), prefixHash: z.string(), through: z.number().int().nonnegative(),
  access: accessSchema, settings: frozenSettingsSchema, inference: inferenceSnapshotSchema,
  settingsRevision: z.number().int().nonnegative(), sliding: z.boolean(),
  runtimeVersion: z.string().optional(),
}).strict()
const receiptSchema = z.object({ conversation: z.string(), epoch: z.number().int().nonnegative(), seq: z.number().int().positive(),
  dispatch: z.string(), call_id: z.string().nullable(), time: z.number() }).strict()
export type ReplyReceipt = z.infer<typeof receiptSchema>
const mediaReaders = new WeakMap<Store, ConversationMedia>()

/** Both background consumers use Chat's media projection rather than a text-only reconstruction. */
export function summaryMedia(store: Store, media: ConversationMedia): void { mediaReaders.set(store, media) }

export class ChatParticipation {
  constructor(readonly store: Store) {}

  /** Stored inside the actual request checkpoint transaction. Image bodies remain in calls only. */
  capture(dispatch: string, call: string, settings: z.infer<typeof frozenSettingsSchema>,
    inference: z.infer<typeof inferenceSnapshotSchema>, settingsRevision: number): void {
    const turn = this.store.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(dispatch)
    if (!turn) return
    const saved = z.object({ prefix: z.array(nativeMessageSchema), entries: z.array(windowEntrySchema), reason: z.string() })
      .loose().safeParse(JSON.parse(String(turn.body)))
    if (!saved.success) return
    const prefix = [...saved.data.prefix, ...projectWindowEntries(saved.data.entries)]
    const raw = saved.data.entries.filter(entry => entry.kind === 'message')
    const request = this.request(call, String(turn.conversation))
    if (digest(request.slice(0, prefix.length)) !== digest(prefix))
      throw new BotError('CHAT_PREFIX_CHANGED', 'The frozen record prefix differs from the counted request')
    const binding = bindingSchema.parse({ prefixLength: prefix.length, prefixHash: digest(prefix),
      through: raw.at(-1)?.seq ?? 0, access: windowAccess(this.store, String(turn.conversation)), settings, inference,
      settingsRevision, sliding: saved.data.reason === 'threshold',runtimeVersion:this.store.getMeta<string|undefined>('role.local-runtime',undefined) })
    this.store.db.prepare('INSERT OR IGNORE INTO chat_participation_requests VALUES(?,?,?,?,?,?)')
      .run(call, dispatch, String(turn.conversation), Number(turn.epoch), Number(turn.generation), JSON.stringify(binding))
  }

  private request(call: string, conversation: string): NativeMessage[] {
    const row = this.store.db.prepare(`SELECT c.body FROM calls c JOIN conversation_calls cc ON cc.call_id=c.id
      WHERE c.id=? AND cc.conversation=? AND cc.purged=0`).get(call, conversation)
    if (!row) throw new BotError('CHAT_PREFIX_MISSING', 'The owning counted Chat request is unavailable')
    return z.object({ request: z.object({ messages: z.array(nativeMessageSchema) }).loose() }).loose()
      .parse(JSON.parse(String(row.body))).request.messages
  }

  /** Called in the same transaction that commits a successful outbound message. */
  delivered(conversation: string, dispatch: string, message: string): ReplyReceipt | null {
    const epoch = this.store.contextEpoch(conversation)
    const row = this.store.db.prepare(`SELECT seq,json_extract(body,'$.time') time FROM context_messages
      WHERE conversation=? AND id=? AND json_extract(body,'$.direction')='out'`).get(conversation, message)
    if (!row) return null
    const request = this.store.db.prepare(`SELECT call_id FROM chat_participation_requests
      WHERE conversation=? AND dispatch=? AND epoch=? ORDER BY rowid DESC LIMIT 1`).get(conversation, dispatch, epoch)
    const receipt = receiptSchema.parse({ conversation, epoch, seq: Number(row.seq), dispatch,
      call_id: request?.call_id ?? null, time: Number(row.time) })
    this.store.db.prepare('INSERT OR IGNORE INTO chat_reply_receipts VALUES(?,?,?,?,?,?)')
      .run(conversation, epoch, receipt.seq, dispatch, receipt.call_id, receipt.time)
    this.store.db.prepare('UPDATE persona_guidance_positions SET seq=? WHERE conversation=? AND epoch=? AND seq=0')
      .run(receipt.seq,conversation,epoch)
    return receipt
  }

  receipts(conversation: string, after = 0): ReplyReceipt[] {
    return this.store.db.prepare('SELECT * FROM chat_reply_receipts WHERE conversation=? AND epoch=? AND seq>? ORDER BY seq')
      .all(conversation, this.store.contextEpoch(conversation), after).map(row => receiptSchema.parse(row))
  }

  rows(conversation: string, after: number, through = Number.MAX_SAFE_INTEGER) {
    return this.store.db.prepare(`SELECT seq,body FROM context_messages WHERE conversation=? AND seq>? AND seq<=?
      AND NOT EXISTS(SELECT 1 FROM json_each(body,'$.segments') WHERE json_extract(value,'$.type')='system') ORDER BY seq`)
      .all(conversation, after, through).map(row => ({ seq: Number(row.seq), message: conversationMessageSchema.parse(JSON.parse(String(row.body))) }))
  }

  /** A bounded evidence window ends at a real acknowledgement, independent of interleaved conversations. */
  range(receipt: ReplyReceipt, after = 0, count = this.store.settings().chatContext.retainedMessages) {
    return this.store.db.prepare(`SELECT seq,body FROM (SELECT seq,body FROM context_messages WHERE conversation=? AND seq<=?
      AND NOT EXISTS(SELECT 1 FROM json_each(body,'$.segments') WHERE json_extract(value,'$.type')='system')
      ORDER BY seq DESC LIMIT ?) ORDER BY seq`)
      .all(receipt.conversation, receipt.seq, count)
      .map(row => ({ seq: Number(row.seq), message: conversationMessageSchema.parse(JSON.parse(String(row.body))) }))
      .filter(row => row.seq > after)
  }

  binding(receipt: ReplyReceipt) {
    if (receipt.epoch !== this.store.contextEpoch(receipt.conversation))
      throw new BotError('CHAT_PREFIX_REVOKED', 'The reply belongs to an earlier conversation epoch')
    const row = receipt.call_id ? this.store.db.prepare('SELECT * FROM chat_participation_requests WHERE call_id=?').get(receipt.call_id) : undefined
    if (!row || row.conversation !== receipt.conversation || Number(row.epoch) !== receipt.epoch || row.dispatch !== receipt.dispatch)
      throw new BotError('CHAT_PREFIX_MISSING', 'No matching request was captured for this confirmed reply')
    const body = bindingSchema.parse(JSON.parse(String(row.body)))
    const message=this.store.db.prepare(`SELECT 1 FROM context_messages WHERE conversation=? AND seq=? AND json_extract(body,'$.direction')='out'`)
      .get(receipt.conversation,receipt.seq)
    if(!message)throw new BotError('CHAT_PREFIX_MISSING','The acknowledged outbound source is unavailable')
    try { authorizeWindowAccess(this.store, receipt.conversation, body.access) }
    catch(error){throw new BotError('CHAT_PREFIX_REVOKED','The captured Chat permissions were revoked',{cause:error})}
    return { ...body, generation: Number(row.generation) }
  }

  /** Require the exact acknowledgement that ended a frozen sliding-window summary. */
  requireSlidingReply(source: { conversation: string; epoch: number; generation: number; cutoff: number }): void {
    const row = this.store.db.prepare(`SELECT r.* FROM chat_reply_receipts r
      JOIN conversation_calls cc ON cc.call_id=r.call_id AND cc.conversation=r.conversation AND cc.purged=0
      JOIN calls c ON c.id=r.call_id
      WHERE r.conversation=? AND r.epoch=? AND r.seq=?`).get(source.conversation, source.epoch, source.cutoff)
    try {
      const binding = this.binding(receiptSchema.parse(row))
      if (binding.sliding && binding.generation === source.generation) return
    } catch (error) {
      throw new BotError('PARTICIPATION_REQUIRED', 'Window summary requires its confirmed sliding reply', { cause: error })
    }
    throw new BotError('PARTICIPATION_REQUIRED', 'Window summary requires its confirmed sliding reply')
  }

  async material(receipt: ReplyReceipt): Promise<{ messages: NativeMessage[]; binding: ReturnType<ChatParticipation['binding']> }> {
    const binding = this.binding(receipt)
    const prefix = this.request(receipt.call_id!, receipt.conversation).slice(0, binding.prefixLength)
    if (digest(prefix) !== binding.prefixHash) throw new BotError('CHAT_PREFIX_CHANGED', 'The counted record prefix failed verification')
    const visible=this.range(receipt,0,binding.settings.chatContext.retainedMessages)
    const added = visible.filter(row=>row.seq>binding.through).map(row => row.message)
    const media = mediaReaders.get(this.store)
    if (!media && added.some(message => message.segments.some(segment => segment.type === 'image' && message.direction === 'in')))
      throw new BotError('CHAT_PREFIX_MEDIA_MISSING', 'Chat media projection is not available')
    const projections = await projectNewMessages(media ?? { image: async () => { throw new BotError('CHAT_PREFIX_MEDIA_MISSING', 'No image reader') } },
      receipt.conversation, added, visible.map(row => row.message), undefined, conversationPresentation)
    this.binding(receipt)
    return { messages: [...prefix, ...projections], binding }
  }

  skipped(conversation: string, kind: string): number {
    const row = this.store.db.prepare('SELECT through_seq FROM chat_summary_skips WHERE conversation=? AND epoch=? AND kind=?')
      .get(conversation, this.store.contextEpoch(conversation), kind)
    return Number(row?.through_seq ?? 0)
  }

  skip(receipt: ReplyReceipt, kind: string, reason: string): void {
    this.store.transaction(()=>{
      this.store.db.prepare(`INSERT INTO chat_summary_skips VALUES(?,?,?,?,?) ON CONFLICT(conversation,epoch,kind)
        DO UPDATE SET through_seq=max(through_seq,excluded.through_seq),reason=excluded.reason`)
        .run(receipt.conversation, receipt.epoch, kind, receipt.seq, reason)
      this.store.db.prepare("UPDATE persona_pressure SET due_at=NULL,body=? WHERE conversation=? AND epoch=? AND kind=?")
        .run(JSON.stringify({count:0,first:0,last:0}),receipt.conversation,receipt.epoch,kind)
      this.store.audit('chat_summary_skipped', { conversation: receipt.conversation, kind, through: receipt.seq, reason })
    })
  }

  /** Preview only receipt identities, before freezing persona guidance or reading media. */
  windowStart(conversation: string, cutoff: number, persona?:{id:string;projection:NativeMessage}|null): number {
    const config = this.store.settings().chatContext
    const entries=readWindowEntries(this.store, conversation)??[]
    const old = entries.find(entry => entry.kind === 'message')
    const first = old?.kind === 'message' ? old.seq : Number.MAX_SAFE_INTEGER
    const rows = this.store.db.prepare(`SELECT seq FROM context_messages WHERE conversation=? AND seq<=?
      AND NOT EXISTS(SELECT 1 FROM json_each(body,'$.segments') WHERE json_extract(value,'$.type')='system') ORDER BY seq DESC LIMIT ?`)
      .all(conversation, cutoff, config.refreshAtMessages + 1)
    const span = rows.filter(row => Number(row.seq) >= first).length
    const source=this.store.db.prepare('SELECT body FROM chat_participation_requests WHERE conversation=? AND epoch=? ORDER BY rowid DESC LIMIT 1')
      .get(conversation,this.store.contextEpoch(conversation))
    const previous=source?bindingSchema.parse(JSON.parse(String(source.body))):null
    const settings=this.store.settings()
    const contextConfig=(value:Pick<z.infer<typeof frozenSettingsSchema>,'chatPresets'|'chatContext'|'quoteContext'|'personaMemory'>)=>
      ({presets:value.chatPresets,window:value.chatContext,quotes:value.quoteContext,persona:value.personaMemory})
    const changed=previous&&(previous.runtimeVersion!==this.store.getMeta('role.local-runtime',undefined)
      ||digest(contextConfig(previous.settings))!==digest(contextConfig(settings)))
    const guidance=entries.filter(entry=>entry.kind==='persona')
    if(persona&&!guidance.some(entry=>entry.id===persona.id))guidance.push({kind:'persona',...persona})
    const overflow=settings.personaMemory.enabled&&Buffer.byteLength(JSON.stringify(guidance))>settings.personaMemory.journalBytes
    if (!old || span >= config.refreshAtMessages || changed || overflow)
      return Number(rows[Math.min(rows.length, config.retainedMessages) - 1]?.seq ?? cutoff)
    return first
  }
}
