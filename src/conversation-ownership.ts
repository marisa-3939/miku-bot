/** Exact metadata ownership keeps debug deletion separate from ordinary retained Chat evidence. */
import type { DatabaseSync } from 'node:sqlite'

/** Record supported execution metadata keys after their run has a declared conversation.
 * @param db - Controller database.
 * @param key - Controller-generated metadata identity.
 * @param value - JSON checkpoint being written.
 */
export function trackConversationMetadata(db: DatabaseSync, key: string, value: unknown): void {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 11) return
  const identity = /^(?:role\.(?:run|run-tools|execution|execution-event|process|sdk|session|sdk-diagnostic|execution\.requests|session-event|tool-batch)|chat\.context)\.([a-f0-9-]{36})(?:[.:]|$)/.exec(key)?.[1]
  const owner = identity ? db.prepare('SELECT conversation FROM conversation_runs WHERE run_id=? OR execution_id=? LIMIT 1').get(identity, identity) : undefined
  const conversation = owner?.conversation ?? (key.startsWith('chat.dispatch.v2.') && typeof value === 'object' && value !== null && 'conversation' in value && typeof value.conversation === 'string' ? value.conversation : undefined)
  if (conversation) db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key, String(conversation))
}
