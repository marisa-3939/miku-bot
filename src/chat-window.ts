/** Receipt-ordered Chat windows retain immutable projections across replies and process restarts. */
import { z } from 'zod'
import { BotError, digest, type Settings } from './config.ts'
import type { Store, ConversationMessage } from './store.ts'
import type { NativeMessage } from './conversation-context.ts'
import { readChatMemory, projectChatMemory } from './chat-memory.ts'
import { prepareAugmentedWindow } from './augmented-window.ts'
import type { WindowAugmentation } from './window-augmentation.ts'
import type { WindowEntry } from './window-entries.ts'
import { nativeMessageSchema as nativeSchema, conversationMessageSchema } from './window-entries.ts'
export { conversationMessageSchema } from './window-entries.ts'

const budgetSchema = z.object({ files: z.number().int().nonnegative(), segmentInput: z.number().int().nonnegative(),
  segmentOutput: z.number().int().nonnegative() }).strict()

/** Bytes admitted to preprocessing in the retained window generation. */
export type ChatProjectionBudget = z.infer<typeof budgetSchema>

/** Read the auxiliary budget identity without exposing a conversation in metadata keys.
 * @param conversation - Isolated conversation conversation.
 * @returns Controller-owned metadata key for its current window budget.
 */
export function chatBudgetKey(conversation: string): string { return `chat.projection-budget.v1.${digest(conversation)}` }

const messageSchema = conversationMessageSchema
const turnSchema = z.object({ sequences: z.array(z.number().int().nonnegative()),
  prefix: z.array(nativeSchema), suffix: z.array(nativeSchema),
  reason: z.enum(['initial', 'threshold', 'configuration', 'append']), fingerprint: z.string() }).strict()

/** Frozen per-reply history and diagnostic metadata, without another copy of image bytes. */
export interface ChatWindowSnapshot {
  messages: NativeMessage[]
  window: ConversationMessage[]
  generation: number
  reason: z.infer<typeof turnSchema>['reason']
  fingerprint: string
  entries?: WindowEntry[]
  count?: number
}

/** Restore or prepare one reply's immutable static, history and active messages.
 * @param store - Controller-owned database.
 * @param input - Dispatch identity, conversation, clear epoch, cutoff and frozen projection configuration.
 * @param project - Project new records with the complete retained window for reply attribution.
 * @param surround - Build static and active messages once for this reply.
 * @returns A snapshot whose prefix remains identical through tool continuations.
 */
export async function prepareChatWindow(store: Store, input: {
  id: string; conversation: string; epoch: number; cutoff: number; fingerprint: string; config: Settings['chatContext']; augmentation?: WindowAugmentation
}, project: (added: readonly ConversationMessage[], window: readonly ConversationMessage[], budget: ChatProjectionBudget) => Promise<NativeMessage[]>,
surround: (window: readonly ConversationMessage[]) => { prefix: NativeMessage[]; suffix: NativeMessage[] }): Promise<ChatWindowSnapshot> {
  if (input.augmentation) return prepareAugmentedWindow(store, { ...input, augmentation: input.augmentation }, project, surround)
  const authorize = () => {
    if (store.contextEpoch(input.conversation) !== input.epoch)
      throw new BotError('CHAT_CONTEXT_CLEARED', 'The conversation was cleared during reply preparation')
  }
  authorize()
  const restore = (): ChatWindowSnapshot | null => {
    const row = store.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(input.id)
    if (!row) return null
    if (row.conversation !== input.conversation || Number(row.epoch) !== input.epoch)
      throw new BotError('CHAT_TURN_CHANGED', 'The stored reply belongs to a different conversation generation')
    const saved = turnSchema.parse(JSON.parse(String(row.body)))
    const entries = store.db.prepare('SELECT seq,body,projection FROM chat_projections WHERE conversation=? AND generation=? ORDER BY seq')
      .all(input.conversation, Number(row.generation)).filter(entry => saved.sequences.includes(Number(entry.seq)))
    if (entries.length !== saved.sequences.length) throw new BotError('CHAT_WINDOW_MISSING', 'Reply history projections are incomplete')
    return { messages: [...saved.prefix, ...entries.map(entry => nativeSchema.parse(JSON.parse(String(entry.projection)))), ...saved.suffix],
      window: entries.map(entry => messageSchema.parse(JSON.parse(String(entry.body)))), generation: Number(row.generation),
      reason: saved.reason, fingerprint: saved.fingerprint }
  }
  const recovered = restore()
  if (recovered) return recovered
  const previous = store.db.prepare('SELECT * FROM chat_windows WHERE conversation=?').get(input.conversation)
  if (previous && Number(previous.through_seq) > input.cutoff)
    throw new BotError('CHAT_WINDOW_CUTOFF', 'A newer reply already advanced this conversation window')
  const fingerprint = digest({ version: 1, configuration: input.fingerprint, window: input.config })
  const memory = readChatMemory(store, input.conversation)
  let reason: ChatWindowSnapshot['reason'] = !previous ? 'initial' : previous.fingerprint !== fingerprint ? 'configuration' : 'append'
  let generation = previous ? Number(previous.generation) : 0
  let retained = reason === 'append' ? store.db.prepare('SELECT seq,body FROM chat_projections WHERE conversation=? AND generation=? ORDER BY seq')
    .all(input.conversation, generation) : []
  let added = reason === 'append' ? store.db.prepare('SELECT seq,body FROM context_messages WHERE conversation=? AND seq>? AND seq<=? ORDER BY seq')
    .all(input.conversation, Number(previous?.through_seq), input.cutoff) : []
  if (reason === 'append' && retained.length + added.length >= input.config.refreshAtMessages) reason = 'threshold'
  if (reason !== 'append') {
    generation++
    retained = []
    added = store.db.prepare('SELECT seq,body FROM context_messages WHERE conversation=? AND seq<=? ORDER BY seq DESC LIMIT ?')
      .all(input.conversation, input.cutoff, (!previous && store.getMeta<number>(`chat.seed.${input.conversation}`, 0)) ? Number.MAX_SAFE_INTEGER : input.config.retainedMessages).reverse()
  }
  const rows = [...retained, ...added]
  const budget = reason === 'append' ? budgetSchema.parse(store.getMeta(chatBudgetKey(input.conversation), null))
    : { files: 0, segmentInput: 0, segmentOutput: 0 }
  const window = rows.map(row => messageSchema.parse(JSON.parse(String(row.body))))
  const projected = await project(added.map(row => messageSchema.parse(JSON.parse(String(row.body)))), window, budget)
  authorize()
  if (projected.length !== added.length) throw new BotError('CHAT_PROJECTION_COUNT', 'Each conversation record requires one history projection')
  const framing = surround(window)
  framing.prefix = [...framing.prefix, ...projectChatMemory(memory)]
  store.transaction(() => {
    authorize()
    const current = store.db.prepare('SELECT * FROM chat_windows WHERE conversation=?').get(input.conversation)
    if (digest(current ?? null) !== digest(previous ?? null))
      throw new BotError('CHAT_WINDOW_CONFLICT', 'Another reply changed this conversation during preparation; inspect before retrying')
    for (const [index, row] of added.entries()) store.db.prepare('INSERT INTO chat_projections VALUES(?,?,?,?,?)')
      .run(input.conversation, generation, Number(row.seq), String(row.body), JSON.stringify(projected[index]))
    store.db.prepare('INSERT INTO chat_windows VALUES(?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET generation=excluded.generation,fingerprint=excluded.fingerprint,through_seq=excluded.through_seq')
      .run(input.conversation, generation, fingerprint, input.cutoff)
    store.setMeta(chatBudgetKey(input.conversation), budgetSchema.parse(budget))
    store.db.prepare('INSERT INTO chat_turns VALUES(?,?,?,?,?)').run(input.id, input.conversation, input.epoch, generation,
      JSON.stringify({ sequences: rows.map(row => Number(row.seq)), ...framing, reason, fingerprint }))
  })
  const snapshot = restore()
  if (!snapshot) throw new Error('Committed Chat snapshot is missing')
  return snapshot
}
