/** Platform accounts retain their original identity when verified people are linked. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError } from './config.ts'
import type { ChatScene } from './chat-presets.ts'
import { PersonMemories } from './person-memory.ts'

/** Resolve an adapter-owned scene even when event memory is disabled.
 * @param store - Controller scene and account records.
 * @param conversation - Registered conversation identity.
 * @returns Authoritative scene; unregistered conversations reject.
 */
export function resolveChatScene(store: Store, conversation: string): ChatScene {
  if (store.db.prepare('SELECT 1 FROM memory_contexts WHERE conversation=?').get(conversation))
    return new MemoryIdentities(store).scene(conversation)
  const registered = store.db.prepare('SELECT adapter FROM companion_conversations WHERE id=?').get(conversation)
  if (registered?.adapter === 'internal') return 'owner_private'
  throw new BotError('CHAT_SCENE_MISSING', 'Register the conversation scene before generating a reply')
}

/** Scene classification is supplied by the adapter, with owner privilege resolved locally. */
export const memoryContextSchema = z.object({ conversation: z.string().min(1), namespace: z.string().min(1),
  platform: z.string().min(1), kind: z.enum(['private', 'group', 'social']), peer: z.string().min(1),
  adapter: z.string().min(1) }).strict()
/** Persisted adapter scene; debug namespaces never share account mappings. */
export type MemoryContext = z.infer<typeof memoryContextSchema>
/** Authoritative platform account, independent of its current person mapping. */
export interface MemoryAccount { namespace: string; platform: string; account: string; person: string; name: string; owner: number }
/** A confirmed private notification must return the platform message identity. */
export type IdentityNotify = (platform: string, account: string, text: string, id: string) => Promise<string>

/** Own account resolution and binding mutations; model text cannot grant owner privilege. */
export class MemoryIdentities {
  constructor(readonly store: Store) {}

  /** Register a scene before accepting its first input.
   * @param input - Validated adapter registration.
   * @returns The registered scene.
   */
  register(input: MemoryContext): MemoryContext {
    const value = memoryContextSchema.parse(input)
    this.store.db.prepare(`INSERT INTO memory_contexts VALUES(?,?,?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET
      namespace=excluded.namespace,platform=excluded.platform,kind=excluded.kind,peer=excluded.peer,adapter=excluded.adapter`)
      .run(value.conversation, value.namespace, value.platform, value.kind, value.peer, value.adapter)
    return value
  }
  /** Resolve a previously admitted scene; unknown conversations have no memory access. */
  context(conversation: string): MemoryContext {
    const row = this.store.db.prepare('SELECT * FROM memory_contexts WHERE conversation=?').get(conversation)
    if (!row) throw new BotError('MEMORY_SCENE_MISSING', 'Conversation has no registered memory scene')
    return memoryContextSchema.parse(row)
  }
  /** Observe an account without trusting display names or granting any privilege. */
  observe(namespace: string, platform: string, account: string, name = account): MemoryAccount {
    if (!this.account(namespace, platform, account)) {
      const person = randomUUID()
      this.store.transaction(() => {
        this.store.db.prepare('INSERT INTO memory_people VALUES(?,?,0)').run(person, namespace)
        this.store.db.prepare('INSERT INTO memory_accounts VALUES(?,?,?,?,?)').run(namespace, platform, account, person, name)
      })
    }
    return this.account(namespace, platform, account)!
  }
  /** Return a platform account only inside the specified memory namespace. */
  account(namespace: string, platform: string, account: string): MemoryAccount | null {
    const row = this.store.db.prepare(`SELECT a.*,p.owner FROM memory_accounts a JOIN memory_people p ON p.id=a.person
      WHERE a.namespace=? AND a.platform=? AND a.account=?`).get(namespace, platform, account)
    return row ? { namespace: String(row.namespace), platform: String(row.platform), account: String(row.account),
      person: String(row.person), name: String(row.name), owner: Number(row.owner) } : null
  }
  /** Administrator-only account binding; ordinary identity requests never call this method. */
  owner(namespace: string, platform: string, account: string): void {
    if (this.account(namespace, platform, account)?.person === `owner:${namespace}`) return
    this.observe(namespace, platform, account)
    const person = `owner:${namespace}`
    this.store.transaction(() => {
      this.store.db.prepare('INSERT OR IGNORE INTO memory_people VALUES(?,?,1)').run(person, namespace)
      this.store.db.prepare('UPDATE memory_accounts SET person=? WHERE namespace=? AND platform=? AND account=?')
        .run(person, namespace, platform, account)
      this.store.db.prepare("DELETE FROM meta WHERE key LIKE 'behavior.force-wake.%' AND json_extract(value,'$.namespace')=?").run(namespace)
      this.store.audit('memory_owner_binding', { namespace, platform, account })
      this.policyChanged(namespace)
    })
  }
  /** Classify the scene without treating the owner's group messages as owner-private access. */
  scene(conversation: string): 'owner_private' | 'other_private' | 'group' | 'social' {
    const context = this.context(conversation)
    return context.kind === 'private'
      ? this.account(context.namespace, context.platform, context.peer)?.owner === 1 ? 'owner_private' : 'other_private'
      : context.kind
  }
  /** Check origin access afresh, including account unbinding since the initial search. */
  visible(requestConversation: string, sourceConversation: string): boolean {
    const request = this.context(requestConversation), source = this.context(sourceConversation)
    if (request.namespace !== source.namespace) return false
    if (this.scene(requestConversation) === 'owner_private') return true
    if (request.kind !== 'private') return requestConversation === sourceConversation
    if (source.kind !== 'private') return false
    const a = this.account(request.namespace, request.platform, request.peer)
    const b = this.account(source.namespace, source.platform, source.peer)
    return !!a && !!b && a.person === b.person
  }
  /** List accounts and pending requests for the local administrator. */
  list(namespace: string) {
    return { accounts: this.store.db.prepare(`SELECT a.*,p.owner FROM memory_accounts a JOIN memory_people p ON p.id=a.person
      WHERE a.namespace=? ORDER BY a.platform,a.account`).all(namespace),
    bindings: this.store.db.prepare('SELECT * FROM memory_bindings WHERE namespace=? ORDER BY created_at DESC LIMIT 200').all(namespace) }
  }
  /** Return only claims involving the current private account for its frozen reply context. */
  conversationBindings(conversation: string) {
    const context = this.context(conversation)
    if (context.kind !== 'private') return []
    return this.store.db.prepare(`SELECT id,state,source_platform,source_account,target_platform,target_account,expires_at
      FROM memory_bindings WHERE namespace=? AND ((source_platform=? AND source_account=?) OR (target_platform=? AND target_account=?))
      ORDER BY created_at DESC LIMIT 8`).all(context.namespace, context.platform, context.peer, context.platform, context.peer)
  }
  /** Start a claim from a private scene; target identity must already have been observed. */
  async request(conversation: string, targetPlatform: string, targetAccount: string, notify: IdentityNotify, now = Date.now()): Promise<string> {
    const context = this.context(conversation)
    if (context.kind !== 'private') throw new BotError('IDENTITY_PRIVATE_REQUIRED', 'Request identity binding in a private conversation')
    const source = this.account(context.namespace, context.platform, context.peer)
    const target = this.account(context.namespace, targetPlatform, targetAccount)
    if (!source || !target || source.owner || target.owner || source.person === target.person)
      throw new BotError('IDENTITY_ACCOUNT_DENIED', 'Select two known non-owner accounts belonging to different people')
    if (this.store.db.prepare(`SELECT id FROM memory_bindings WHERE namespace=? AND state IN ('sending','pending','unknown')
      AND source_platform=? AND source_account=? AND target_platform=? AND target_account=? AND expires_at>?`)
      .get(context.namespace, source.platform, source.account, targetPlatform, targetAccount, now))
      throw new BotError('IDENTITY_REQUEST_PENDING', 'This binding already has an unresolved request')
    const id = randomUUID()
    this.store.db.prepare('INSERT INTO memory_bindings VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, context.namespace, 'sending',
      source.platform, source.account, targetPlatform, targetAccount, now, now + this.store.settings().eventMemory.bindingTtlMs, null, null)
    try {
      const message = await notify(targetPlatform, targetAccount,
        `账号绑定申请 ${id}：${source.platform} 平台账号 ${source.account} 声称与你是同一个人。请明确回复同意或拒绝；多个申请时请带上申请编号。确认后关联私聊事件记忆，并跨会话共享人物摘要。`, id)
      this.store.db.prepare("UPDATE memory_bindings SET state='pending',message_id=? WHERE id=?").run(message, id)
      return id
    } catch (error) {
      this.store.db.prepare("UPDATE memory_bindings SET state='unknown',error='IDENTITY_SEND_UNKNOWN' WHERE id=?").run(id)
      throw new BotError('IDENTITY_SEND_UNKNOWN', 'Binding notification outcome needs inspection; it will not be resent', { cause: error })
    }
  }
  /** Apply an explicit decision from the target account, never from its display name. */
  decide(conversation: string, id: string | undefined, decision: 'accept' | 'reject', now = Date.now()): string {
    const context = this.context(conversation)
    if (context.kind !== 'private') throw new BotError('IDENTITY_PRIVATE_REQUIRED', 'Confirm in the original private conversation')
    const rows = this.store.db.prepare(`SELECT * FROM memory_bindings WHERE namespace=? AND target_platform=? AND target_account=?
      AND state='pending' AND expires_at>?`).all(context.namespace, context.platform, context.peer, now)
      .filter(row => id === undefined || row.id === id)
    if (rows.length !== 1) throw new BotError('IDENTITY_AMBIGUOUS', 'Name the exact pending request; nothing was bound')
    const row = rows[0]!, request = String(row.id)
    this.store.transaction(() => {
      const source = this.account(context.namespace, String(row.source_platform), String(row.source_account))
      const target = this.account(context.namespace, context.platform, context.peer)
      if (!source || !target || source.owner || target.owner) throw new BotError('IDENTITY_ACCOUNT_DENIED', 'Owner identity cannot be claimed')
      if (decision === 'accept') {
        new PersonMemories(this.store).merge(context.namespace, source.person, target.person)
        this.store.db.prepare('UPDATE memory_accounts SET person=? WHERE person=? AND namespace=?')
          .run(target.person, source.person, context.namespace)
      }
      this.store.db.prepare('UPDATE memory_bindings SET state=? WHERE id=?').run(decision === 'accept' ? 'accepted' : 'rejected', request)
      this.store.audit('identity_binding_decision', { request, decision })
      if (decision === 'accept') this.policyChanged(context.namespace)
    })
    return request
  }
  /** Detach one account; historical platform sources remain unchanged. */
  unlink(namespace: string, platform: string, account: string, configuredOwner = false): void {
    const current = this.account(namespace, platform, account)
    if (!current) throw new BotError('IDENTITY_ACCOUNT_MISSING', 'Account does not exist')
    if (current.owner && !configuredOwner) throw new BotError('IDENTITY_OWNER_CONFIGURED', 'Change the owner account in its adapter configuration')
    this.store.transaction(() => {
      const person = randomUUID()
      this.store.db.prepare('INSERT INTO memory_people VALUES(?,?,0)').run(person, namespace)
      this.store.db.prepare('UPDATE memory_accounts SET person=? WHERE namespace=? AND platform=? AND account=?').run(person, namespace, platform, account)
      this.store.audit('identity_account_unlinked', { namespace, platform, account })
      this.policyChanged(namespace)
    })
  }
  /** Revoke a pending claim without merging any accounts. */
  revoke(id: string): void {
    this.store.db.prepare("UPDATE memory_bindings SET state='revoked' WHERE id=? AND state IN ('pending','sending','unknown')").run(id)
  }
  /** Monotonic access revision invalidates in-flight tool continuations after an account remap. */
  policyRevision(namespace: string): number { return this.store.getMeta<number>(`memory.access.${namespace}`, 0) }
  private policyChanged(namespace: string): void { this.store.setMeta(`memory.access.${namespace}`, this.policyRevision(namespace) + 1) }
}
