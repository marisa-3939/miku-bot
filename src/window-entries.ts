/** Frozen window entries distinguish original receipts from zero-cost person and counted quote material. */
import { z } from 'zod'
import type { ConversationMessage, Store } from './store.ts'
import type { NativeMessage } from './conversation-context.ts'
import { BotError } from './config.ts'
import { personDescriptionSchema } from './person-memory.ts'
import { emotionEntrySchema } from './chat-emotion.ts'

/** Native request messages are validated only when restored from durable JSON. */
export const nativeMessageSchema = z.object({ role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(z.record(z.string(), z.unknown())), z.null()]),
  reasoning_content: z.string().nullable().optional(),
  tool_calls: z.array(z.object({ id: z.string(), type: z.literal('function'),
    function: z.object({ name: z.string(), arguments: z.string() }) })).optional(), tool_call_id: z.string().optional() }).strict()
  .transform(({ tool_calls, tool_call_id, ...rest }): NativeMessage => ({ ...rest,
    ...(tool_calls === undefined ? {} : { tool_calls }), ...(tool_call_id === undefined ? {} : { tool_call_id }) }))
/** Original receipt identity remains unchanged when its body is replayed inside quote context. */
export const conversationMessageSchema = z.object({ id: z.string(), conversation: z.string(), selfId: z.string(), sender: z.string(),
  name: z.string(), time: z.number(), direction: z.enum(['in', 'out']), version: z.string().optional(),
  source: z.object({ adapter: z.string(), conversation: z.string(), message: z.string(), participant: z.string() }).strict().optional(),
  segments: z.array(z.object({ type: z.string(), data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) })) })
  .transform(({ version, source, ...rest }): ConversationMessage => ({ ...rest, ...(version === undefined ? {} : { version }),
    ...(source === undefined ? {} : { source }) }))
const projection = nativeMessageSchema.optional()
/** New entries may await projection; every committed entry must have a projection. */
export const windowEntrySchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('persona'),id:z.string(),projection:nativeMessageSchema}).strict(),
  emotionEntrySchema,
  z.object({ kind: z.literal('message'), seq: z.number().int().positive(), message: conversationMessageSchema, projection }).strict(),
  z.object({ kind: z.literal('quote'), anchor: z.string(), id: z.string(), messages: z.array(conversationMessageSchema), projection }).strict(),
  z.object({ kind: z.literal('person'), anchor: z.string(), namespace: z.string(), person: z.string(), revision: z.number().int().positive(),
    platform: z.string(), account: z.string(), content: personDescriptionSchema, projection: nativeMessageSchema }).strict(),
])
/** Ordered supplemental records are never inserted into the incoming-message table. */
export type WindowEntry = z.infer<typeof windowEntrySchema>

/** Read the last committed active entry list without scheduling work.
 * @param store - Controller state.
 * @param conversation - Selected conversation.
 * @returns Current entries or null for a pre-entry window.
 */
export function readWindowEntries(store: Store, conversation: string): WindowEntry[] | null {
  const row = store.db.prepare('SELECT body FROM chat_window_entries WHERE conversation=?').get(conversation)
  return row ? z.array(windowEntrySchema).parse(JSON.parse(String(row.body))) : null
}
/** Count original receipts and complete quote blocks; person summaries consume no window slots.
 * @param entries - Ordered retained entries.
 * @returns Count used by refresh and retention.
 */
export function windowEntryCount(entries: readonly WindowEntry[]): number { return entries.filter(item => item.kind === 'message' || item.kind === 'quote').length }
/** Trim by counted entries while retaining only person notes whose original anchor survives.
 * @param entries - Ordered candidate window.
 * @param count - Desired counted tail size.
 * @returns Retained suffix with zero-cost notes attached to their anchors.
 */
export function retainWindowEntries(entries: readonly WindowEntry[], count: number): WindowEntry[] {
  let start = entries.length, remaining = count
  while (start > 0 && remaining > 0) if (['message','quote'].includes(entries[--start]!.kind)) remaining--
  const tail = entries.slice(start), anchors = new Set(tail.flatMap(item => item.kind === 'message' ? [item.message.id] : []))
  const latestPersona=entries.findLastIndex(item=>item.kind==='persona')
  const latestEmotion=entries.findLastIndex(item=>item.kind==='emotion')
  return entries.filter((item, index) => item.kind === 'emotion' ? index>=start || index===latestEmotion : item.kind === 'persona' ? index===latestPersona : item.kind === 'person' ? anchors.has(item.anchor) : index >= start)
}

/** Reply-driven windows count real receipts; supplemental quotes follow surviving message anchors. */
export function retainRealWindowEntries(entries: readonly WindowEntry[], count: number): WindowEntry[] {
  const messages=entries.filter(entry=>entry.kind==='message').slice(-count)
  const ids=new Set(messages.map(entry=>entry.message.id))
  const latestPersona=entries.findLastIndex(entry=>entry.kind==='persona')
  const latestEmotion=entries.findLastIndex(entry=>entry.kind==='emotion')
  return entries.filter((entry,index)=>entry.kind==='message'?ids.has(entry.message.id)
    :entry.kind==='emotion'?index===latestEmotion || entry.cutoff>=(messages[0]?.seq??Infinity)
    :entry.kind==='persona'?index===latestPersona:ids.has(entry.anchor))
}
/** Return unique real source bodies admitted by an entry list for bounded attachment checks.
 * @param entries - Frozen or active entries.
 * @returns Original and restored source messages, without synthetic person messages.
 */
export function windowSourceMessages(entries: readonly WindowEntry[]): ConversationMessage[] {
  const sources = entries.flatMap(item => item.kind === 'message' ? [item.message] : item.kind === 'quote' ? item.messages : [])
  return [...new Map(sources.map(message => [message.id, message])).values()]
}
/** Require all projections before assembling a provider request.
 * @param entries - Fully prepared entries.
 * @returns Native messages in the persisted entry order.
 */
export function projectWindowEntries(entries: readonly WindowEntry[]): NativeMessage[] {
  return entries.map(item => {
    if (!item.projection) throw new BotError('CHAT_PROJECTION_MISSING', 'Window entry projection is missing')
    return item.projection
  })
}
