import { hideStoryMessage, currentStory } from './story-state.ts'
/** Per-message send checkpoints distinguish confirmed delivery from an ambiguous transport outcome. */
import { z } from 'zod'
import type { Store, Segment } from './store.ts'
import { BotError } from './config.ts'
import { behaviorFor } from './behavior.ts'
import type { Settings } from './config.ts'
import type { ChatRoute } from './chat-engine.ts'
import { waitForChat } from './chat-jobs.ts'
import { EventMemory } from './event-memory.ts'
import { ChatParticipation } from './chat-participation.ts'
import { ChatEmotion } from './chat-emotion.ts'

/** A local provider commits its reply in the message transaction; external providers require an acknowledgement. */
export type ChatDeliveryProvider = {
  audioOutput?: boolean
  checkAudio?(): Promise<void>
  selfId: string
  owns(conversation: string): boolean
  allowed(conversation: string, settings: Settings, route: ChatRoute): boolean
  committed?(conversation: string, route: ChatRoute): void
  /** Notify an explicit-action waiter after its terminal delivery state is committed. */
  settled?(identity: string): void
  validate?(conversation: string, messages: Segment[][]): Promise<void>
} & ({ kind: 'local' } | { kind: 'external'; send(route: ChatRoute, text: string, identity: string, segments?: Segment[]): Promise<string | null> })

/** Persisted reply batch; an in-flight send is never replayed after restart. */
export const chatDeliverySchema = z.object({ story: z.string().optional(), control: z.boolean().optional(), dispatchId: z.string().optional(), concludesTurn: z.boolean().optional(), intermediate: z.boolean().optional(), ids: z.array(z.string()).min(1), target: z.string(),
  type: z.string(), mention: z.boolean(), version: z.string().nullable(),
  minimumDelayMs: z.number().nonnegative(), maximumDelayMs: z.number().nonnegative(),
  items: z.array(z.object({ text: z.string(), segments: z.array(z.object({ type: z.string(),
    data: z.record(z.string(), z.union([z.string(),z.number(),z.boolean(),z.undefined()])) }).strict()).min(1).optional(), state: z.enum(['pending', 'sending', 'sent']),
    nextAt: z.number().nullable(), messageId: z.string().nullable() }).strict()).min(1) }).strict().refine(
      body => !body.intermediate || Boolean(body.dispatchId) && body.concludesTurn !== true,
      'Intermediate delivery requires an owning dispatch and must keep it open')

/** Send or resume one durable batch; the caller serializes its conversation.
 * @param store - Authoritative delivery and message state.
 * @param transport - Owning platform delivery and authorization.
 * @param id - Original dispatch identity.
 * @param signal - Controller lifetime; shutdown retains unsent items.
 */
export async function deliverChatBatch(store: Store, transport: ChatDeliveryProvider, id: string,
  signal: AbortSignal): Promise<void> {
  const row = store.db.prepare('SELECT * FROM chat_deliveries WHERE id=?').get(id)
  if (!row || !['ready', 'waiting'].includes(String(row.state))) return
  const conversation = String(row.conversation), epoch = Number(row.epoch)
  const body = chatDeliverySchema.parse(JSON.parse(String(row.body)))
  if (!body.story && !body.control) behaviorFor(store)?.air.bind(conversation,body.dispatchId??id)
  const save = (state: string) => store.db.prepare('UPDATE chat_deliveries SET state=?,body=? WHERE id=?')
    .run(state, JSON.stringify(body), id)
  const mark = (state: string, error?: string) => {
    if (body.intermediate && state === 'sent') {
      for (const taskId of body.ids) store.db.prepare("UPDATE tasks SET state='generating',result=?,error=NULL WHERE id=?")
        .run(JSON.stringify({dispatchId:body.dispatchId}), taskId)
      return
    }
    for (const taskId of body.ids) store.db.prepare('UPDATE tasks SET state=?,result=?,error=? WHERE id=?')
      .run(state, JSON.stringify({ messages: body.items.map(item => ({ text: item.text, messageId: item.messageId, state: item.state })) }), error ?? null, taskId)
  }
  const authorized = () => {
    const settings = store.settings()
    const mode=currentStory(store,conversation)
    if (!body.control && mode && (!body.story || mode.id!==body.story || mode.state!=='active')) return false
    if (store.db.prepare('SELECT state FROM chat_deliveries WHERE id=?').get(id)?.state==='cancelled') return false
    return ((!body.control && !body.story ? behaviorFor(store)?.deliveryAllowed(conversation,body.ids) : true) ?? true) && !signal.aborted && transport.allowed(conversation, settings, body) && store.contextEpoch(conversation) === epoch
  }
  try {
    for (const [index, item] of body.items.entries()) {
      if (item.state === 'sent') continue
      if (!authorized()) { if (!signal.aborted) { save('cancelled'); mark('cancelled'); transport.settled?.(id) }; return }
      if (item.nextAt !== null) await waitForChat(Math.max(0, item.nextAt - Date.now()), signal)
      if (!authorized()) { if (!signal.aborted) { save('cancelled'); mark('cancelled'); transport.settled?.(id) }; return }
      const identity = `${id}:reply:${index}`
      let messageId: string | null
      if (transport.kind === 'external') {
        store.transaction(() => { item.state = 'sending'; save('sending'); mark('sending') })
        messageId = await transport.send({ ...body, mention: index === 0 && body.mention }, item.text, identity, item.segments)
      } else messageId = identity
      store.transaction(() => {
        item.state = 'sent'; item.messageId = messageId
        const retain = store.contextEpoch(conversation) === epoch
        if (retain && messageId !== null) store.append({ id: messageId, conversation, selfId: transport.selfId,
          sender: transport.selfId, name: 'Miku', time: Date.now(), direction: 'out',
          segments: item.segments ?? [{ type: 'text', data: { text: item.text } }] })
        if (retain && messageId !== null && (body.story || body.control)) hideStoryMessage(store,conversation,messageId,body.story ?? null,body.control ? 'notice' : 'story')
        if(!body.story&&!body.control&&retain&&messageId!==null&&!item.segments?.every(segment=>segment.type==='poke'))
          new ChatParticipation(store).delivered(conversation,body.dispatchId??id,messageId)
        if(!body.story && !body.control && retain && messageId!==null && !item.segments?.every(segment=>segment.type==='poke'))
          behaviorFor(store)?.air.bubble(conversation,body.dispatchId??id,identity)
        const next = body.items[index + 1]
        if (next) next.nextAt = Date.now() + body.minimumDelayMs + Math.floor(Math.random() * (body.maximumDelayMs - body.minimumDelayMs + 1))
        const cancelled = signal.aborted && signal.reason instanceof BotError && signal.reason.code === 'QQ_MESSAGE_RECALLED'
        save(next ? cancelled ? 'cancelled' : 'waiting' : 'sent'); mark(next ? cancelled ? 'cancelled' : 'delivering' : 'sent')
        if (!next && body.concludesTurn && body.dispatchId) {
          const result = {delivered:true,deliveryId:id}
          store.db.prepare("UPDATE chat_jobs SET state='completed',body=json_set(body,'$.result',json(?),'$.nextAt',NULL,'$.error',NULL) WHERE id=? AND kind='reply'")
            .run(JSON.stringify(result),`${body.dispatchId}:reply`)
        }
        if (!body.story && !body.control && !next && retain && !body.intermediate) { new EventMemory(store).delivered(body.dispatchId ?? id); behaviorFor(store)?.delivered(conversation,body.dispatchId ?? id) }
        if (!body.story && !body.control && !next && !body.intermediate && authorized()) new ChatEmotion(store).settle(conversation, body.dispatchId ?? id, id)
        transport.committed?.(conversation, body)
        if (!retain) store.audit('chat_reply_ack_after_clear', { conversation, messageId: messageId })
      })
      if (!body.items[index + 1]) transport.settled?.(id)
    }
  } catch (error) {
    const current = store.db.prepare('SELECT state FROM chat_deliveries WHERE id=?').get(id)?.state
    if (signal.aborted && current !== 'sending') return
    const state = current === 'sending' ? error instanceof BotError &&
      ['ONEBOT_REJECTED','ONEBOT_OFFLINE','ONEBOT_NOT_DISPATCHED','ATTACHMENT_DENIED','QQ_AUDIO_OUTPUT_DISABLED','AUDIO_UNAVAILABLE'].includes(error.code) ? 'failed' : 'unknown' : 'cancelled'
    store.transaction(() => { save(state); mark(state, error instanceof Error ? error.message : String(error)) })
    transport.settled?.(id)
    throw error
  }
}
