/** Pokes have durable action receipts even when OneBot returns no message identity. */
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Store } from './store.ts'

/** Execute an explicitly requested poke once; unknown outcomes require inspection.
 * @param store - Durable action owner.
 * @param conversation - Authorized target conversation.
 * @param target - Exact QQ participant account.
 * @param identity - Caller-owned operation identity.
 * @param authorize - Rechecked before dispatch.
 * @param call - Authenticated OneBot transport.
 * @returns Confirmation without a fabricated external message ID.
 */
export async function sendPoke(store: Store, conversation: string, target: string, identity: string,
  authorize: () => void, call: (action: string, params: Record<string, unknown>) => Promise<unknown>): Promise<void> {
  z.string().regex(/^\d+$/).parse(target); z.string().min(1).parse(identity); authorize()
  const body = JSON.stringify({ target }), old = store.db.prepare('SELECT * FROM qq_actions WHERE id=?').get(identity)
  if (old) {
    if (old.conversation !== conversation || old.body !== body) throw new BotError('QQ_ACTION_CONFLICT', 'Poke identity belongs to different input')
    if (old.state === 'sent') return
    if (old.state !== 'ready') throw new BotError('QQ_ACTION_STOPPED', 'Inspect the prior poke result before creating another operation')
  }
  if (old) store.db.prepare("UPDATE qq_actions SET state='sending' WHERE id=?").run(identity)
  else store.db.prepare("INSERT INTO qq_actions VALUES(?,?,'sending',?,NULL)").run(identity, conversation, body)
  try {
    const parts = conversation.split(':')
    await call(parts[2] === 'group' ? 'group_poke' : 'friend_poke',
      { user_id: target, ...(parts[2] === 'group' ? { group_id: parts[3] } : {}) })
    store.db.prepare("UPDATE qq_actions SET state='sent' WHERE id=?").run(identity)
  } catch (error) {
    const code = error instanceof BotError ? error.code : 'ONEBOT_OUTCOME_UNKNOWN'
    store.db.prepare('UPDATE qq_actions SET state=?,error=? WHERE id=?')
      .run(['ONEBOT_REJECTED','ONEBOT_OFFLINE'].includes(code) ? 'failed' : 'unknown', code, identity)
    store.audit('qq_poke_failed', { conversation, identity, code }); throw error
  }
}
