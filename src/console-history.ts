/** Read-only archive browsing does not instantiate adapters or schedule Chat work. */
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Store } from './store.ts'
import { conversationMessageSchema } from './chat-window.ts'
import { readChatMemory } from './chat-memory.ts'
import { readChatJob } from './chat-jobs.ts'
import { chatDeliverySchema } from './chat-delivery.ts'
import { readWindowEntries, windowEntryCount } from './window-entries.ts'
import { activePersonEntries } from './window-augmentation.ts'

/** Bounded conversation-list pagination. */
export const conversationListSchema = z.object({ offset: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict()
/** Metadata includes empty registered conversations and retained unregistered archives. */
export class ConsoleHistory {
  constructor(private store: Store) {}
  /** List indexed metadata without reading message or request bodies.
   * @param query - Bounded metadata page.
   * @returns Conversation metadata and total count.
   */
  list(query: z.input<typeof conversationListSchema>) {
    const { offset, limit } = conversationListSchema.parse(query)
    const source = `WITH ids AS (SELECT id FROM companion_conversations UNION SELECT conversation FROM messages), counts AS
      (SELECT conversation,count(*) n,max(seq) latest FROM messages GROUP BY conversation)
      SELECT ids.id,coalesce(c.name,ids.id) name,coalesce(c.adapter,'archive') adapter,coalesce(c.kind,'archive') kind,
      coalesce(c.state,'active') state,coalesce(m.n,0) count FROM ids LEFT JOIN companion_conversations c ON c.id=ids.id
      LEFT JOIN counts m ON m.conversation=ids.id`
    const items = this.store.db.prepare(`${source} ORDER BY coalesce(m.latest,0) DESC,ids.id LIMIT ? OFFSET ?`).all(limit, offset)
      .map(row => ({ id: String(row.id), name: String(row.name), adapter: String(row.adapter), kind: String(row.kind), state: String(row.state), count: Number(row.count) }))
    return { items, offset, limit, total: Number(this.store.db.prepare(`SELECT count(*) n FROM (${source})`).get()?.n) }
  }
  /** Reject missing and deleting archives before each read.
   * @param id - Exact stored conversation identity.
   */
  require(id: string): void {
    z.string().min(1).max(512).parse(id)
    const row = this.store.db.prepare('SELECT state FROM companion_conversations WHERE id=?').get(id)
    if (row && row.state !== 'active') throw new BotError('CONVERSATION_DELETING', 'Conversation deletion is in progress')
    if (!row && !this.store.db.prepare('SELECT seq FROM messages WHERE conversation=? LIMIT 1').get(id))
      throw new BotError('CONVERSATION_GONE', 'Conversation is unavailable')
  }
  /** Read one page in receipt order, independently of the active model window.
   * @param id - Stored conversation identity.
   * @param before - Exclusive receipt sequence.
   * @param limit - Page size.
   * @returns Messages and the next older cursor.
   */
  history(id: string, before?: number, limit = 100) {
    this.require(id); z.number().int().min(1).max(500).parse(limit)
    if (before !== undefined) z.number().int().positive().parse(before)
    const rows = this.store.db.prepare('SELECT seq,body FROM messages WHERE conversation=? AND seq<? ORDER BY seq DESC LIMIT ?').all(id, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
    const page = rows.slice(0, limit).reverse()
    return { epoch: this.store.contextEpoch(id), messages: page.map(row => conversationMessageSchema.parse(JSON.parse(String(row.body)))),
      before: rows.length > limit ? Number(page[0]!.seq) : null, latest: this.store.messageSequence(id),
      recalledMessages: this.store.db.prepare('SELECT message FROM qq_recalls WHERE conversation=?').all(id).map(row => String(row.message)) }
  }
  /** Read only the selected conversation's active window and background state.
   * @param id - Stored conversation identity.
   * @returns Current messages, summaries, queue and delivery status.
   */
  context(id: string) {
    this.require(id)
    const saved = readWindowEntries(this.store, id), entries = saved ? activePersonEntries(this.store, saved, id) : null
    return { messages: this.store.visibleContext(id), memory: readChatMemory(this.store, id),
      ...(entries ? { entries, windowCount: windowEntryCount(entries) } : {}),
      work: this.store.db.prepare('SELECT id FROM chat_jobs WHERE conversation=? ORDER BY rowid DESC LIMIT 8').all(id)
        .map(row => readChatJob(this.store, String(row.id))!).map(job => ({ kind: job.kind, state: job.state, retries: job.body.retries, nextAt: job.body.nextAt, error: job.body.error })),
      delivery: this.store.db.prepare('SELECT state,body FROM chat_deliveries WHERE conversation=? ORDER BY rowid DESC LIMIT 5').all(id).map(row => {
        const body = chatDeliverySchema.parse(JSON.parse(String(row.body)))
        return { state: String(row.state), sent: body.items.filter(item => item.state === 'sent').length, total: body.items.length, nextAt: body.items.find(item => item.state !== 'sent')?.nextAt ?? null }
      }) }
  }
}
