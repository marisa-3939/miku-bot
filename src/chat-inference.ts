/** Process-local reply admission never restores historical typing status. */
import { z } from 'zod'
import type { Store } from './store.ts'
const started = new WeakMap<Store, Set<string>>()
/** Mark an exact reply batch when its first gateway call begins.
 * @param store - Current controller.
 * @param dispatch - Reply batch identifier.
 */
export function markChatInference(store: Store, dispatch: string): void {
  let values = started.get(store)
  if (!values) { values = new Set(); started.set(store, values) }
  values.add(dispatch)
}
/** Project only live reply batches with a gateway call in this process.
 * @param store - Current controller.
 * @returns Conversations currently eligible for transient typing.
 */
export function typingConversations(store: Store): Set<string> {
  const values = started.get(store), active = new Set<string>(), conversations = new Set<string>()
  if (!values) return conversations
  for (const row of store.db.prepare("SELECT id,conversation,result FROM tasks WHERE state IN ('queued','generating','delivering','waiting_model','sending')").all()) {
    const result = row.result === null ? null : z.object({ dispatchId: z.string().optional() }).loose().parse(JSON.parse(String(row.result)))
    const dispatch = typeof result?.dispatchId === 'string' ? result.dispatchId : String(row.id)
    if (values.has(dispatch)) { active.add(dispatch); conversations.add(String(row.conversation)) }
  }
  for (const id of values) if (!active.has(id)) values.delete(id)
  return conversations
}
