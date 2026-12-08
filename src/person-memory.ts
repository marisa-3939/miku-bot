import { submitPersonaText } from './persona-outbox.ts'
/** Namespace-scoped person summaries retain revisions independently of conversation history. */
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Store, ConversationMessage } from './store.ts'

/** Three distinct dimensions share the configured soft token target. */
export const personDescriptionSchema = z.object({ description: z.string().trim().min(1).max(12000),
  impression: z.string().trim().min(1).max(12000), recentChange: z.string().trim().min(1).max(12000) }).strict()
/** Current summary, including a deletion marker that survives later regeneration. */
export const personMemorySchema = z.object({ description: z.string().max(12000), impression: z.string().max(12000),
  recentChange: z.string().max(12000), namespace: z.string(), person: z.string(),
  revision: z.number().int().positive(), updatedAt: z.number(), through: z.number().int().nonnegative(),
  deletedAfter: z.number().int().nonnegative(), invalidatedRevision: z.number().int().nonnegative(), deleted: z.boolean() }).strict()
  .refine(value => value.deleted || [value.description, value.impression, value.recentChange].every(field => field.trim().length > 0),
    'Active person memories require all three dimensions')
/** A revision is globally ordered by SQLite rather than wall-clock timestamps. */
export type PersonMemory = z.infer<typeof personMemorySchema>
/** Frozen summary inputs include the current base revision and original receipt identities. */
export const personCandidateSchema = z.object({ person: z.string(), revision: z.number().int().nonnegative(),
  through: z.number().int().nonnegative(), after: z.number().int().nonnegative(), messages: z.number().int(), characters: z.number().int(),
  previous: personMemorySchema.nullable() }).strict()

/** Own summary replacement, deletion and optimistic concurrency in the controller database. */
export class PersonMemories {
  constructor(readonly store: Store) {}

  /** Read current state, including tombstones, without creating a person.
   * @param namespace - Isolated account namespace.
   * @param person - Existing canonical person identity.
   * @returns Last committed summary or deletion marker, if present.
   */
  get(namespace: string, person: string): PersonMemory | null {
    const row = this.store.db.prepare('SELECT body FROM person_memories WHERE namespace=? AND person=?').get(namespace, person)
    return row ? personMemorySchema.parse(JSON.parse(String(row.body))) : null
  }
  /** Resolve a known account using the current canonical mapping.
   * @param namespace - Account namespace.
   * @param platform - Adapter platform identity.
   * @param account - Exact participant account.
   * @returns Person and owner flag; absent accounts are never guessed.
   */
  account(namespace: string, platform: string, account: string): { person: string; owner: boolean } | null {
    const row = this.store.db.prepare(`SELECT p.id,p.owner FROM memory_accounts a JOIN memory_people p ON p.id=a.person
      WHERE a.namespace=? AND a.platform=? AND a.account=?`).get(namespace, platform, account)
    return row ? { person: String(row.id), owner: Boolean(row.owner) } : null
  }
  /** List lightweight account and summary records for an administrator.
   * @param namespace - Selected production or debug namespace.
   * @param query - Literal person, account or display-name substring.
   * @param offset - Bounded page offset.
   * @returns At most one hundred current summaries with their associated accounts.
   */
  list(namespace: string, query = '', offset = 0) {
    const rows = this.store.db.prepare(`SELECT m.body FROM person_memories m JOIN memory_people p ON p.id=m.person
      WHERE m.namespace=? AND p.owner=0 AND json_extract(m.body,'$.deleted')=0
      AND EXISTS(SELECT 1 FROM memory_accounts a WHERE a.namespace=m.namespace AND a.person=m.person) AND
      (instr(m.person,?)>0 OR EXISTS(SELECT 1 FROM memory_accounts a WHERE a.person=m.person AND a.namespace=m.namespace
      AND (instr(a.account,?)>0 OR instr(a.name,?)>0))) ORDER BY m.revision DESC LIMIT 100 OFFSET ?`)
      .all(namespace, query, query, query, offset)
    return rows.map(row => {
      const memory = personMemorySchema.parse(JSON.parse(String(row.body)))
      const accounts = this.store.db.prepare('SELECT platform,account,name FROM memory_accounts WHERE namespace=? AND person=? ORDER BY platform,account')
        .all(namespace, memory.person).map(account => ({ platform: String(account.platform), account: String(account.account), name: String(account.name) }))
      return { ...memory, accounts }
    })
  }
  /** Replace one current revision atomically; deleted or edited inputs reject stale inference.
   * Joins an active caller transaction; that caller owns rollback on failure.
   * @param namespace - Account namespace.
   * @param person - Non-owner canonical person.
   * @param revision - Captured base revision, or zero for a new summary.
   * @param content - Validated three-dimensional summary.
   * @param through - Latest contributing original receipt.
   * @param operation - Summary or explicit administrator edit.
   * @param source - Conversation and complete processed window cutoff, committed with the revision.
   * @returns Newly committed revision.
   */
  save(namespace: string, person: string, revision: number, content: z.infer<typeof personDescriptionSchema>, through: number,
    operation: 'summary' | 'edit' = 'summary', source?: { conversation: string; through: number }): PersonMemory {
    const write = () => {
      const owner = this.store.db.prepare('SELECT owner FROM memory_people WHERE namespace=? AND id=?').get(namespace, person)
      if (!owner || owner.owner) throw new BotError('PERSON_MEMORY_DENIED', 'Select an existing non-owner person')
      const old = this.get(namespace, person)
      if ((old?.revision ?? 0) !== revision)
        throw new BotError('PERSON_MEMORY_CONFLICT', 'Person memory changed; reload the current revision')
      const time = Date.now(), fields = personDescriptionSchema.parse(content)
      const seq = Number(this.store.db.prepare('INSERT INTO person_memory_revisions(namespace,person,operation,time,body) VALUES(?,?,?,?,?)')
        .run(namespace, person, operation, time, JSON.stringify(fields)).lastInsertRowid)
      const value: PersonMemory = { ...fields, namespace, person, revision: seq, updatedAt: time, through: Math.max(through, old?.through ?? 0),
        deletedAfter: old?.deletedAfter ?? 0, invalidatedRevision: old?.invalidatedRevision ?? 0, deleted: false }
      this.write(value)
      if (source !== undefined) this.store.db.prepare(`INSERT INTO person_memory_sources VALUES(?,?,?,?)
        ON CONFLICT(namespace,person,conversation) DO UPDATE SET through_seq=max(through_seq,excluded.through_seq)`)
        .run(namespace, person, source.conversation, source.through)
      const submissionConversation=source?.conversation??this.store.db.prepare('SELECT conversation FROM memory_contexts WHERE namespace=? ORDER BY conversation LIMIT 1').get(namespace)?.conversation
      if(submissionConversation)submitPersonaText(this.store,String(submissionConversation),'person',person,seq,0,source?.through??through,JSON.stringify(value),[],true)
      return value
    }
    return this.store.db.isTransaction ? write() : this.store.transaction(write)
  }
  private write(value: PersonMemory): void {
    this.store.db.prepare(`INSERT INTO person_memories VALUES(?,?,?,?) ON CONFLICT(namespace,person) DO UPDATE SET
      revision=excluded.revision,body=excluded.body`).run(value.namespace, value.person, value.revision, JSON.stringify(value))
  }
  /** Delete the active summary and fence all earlier receipts and in-flight snapshots.
   * @param namespace - Account namespace.
   * @param person - Current person.
   * @param revision - Administrator-observed revision.
   */
  delete(namespace: string, person: string, revision: number): void {
    this.store.transaction(() => {
      const old = this.get(namespace, person)
      if (!old || old.revision !== revision) throw new BotError('PERSON_MEMORY_CONFLICT', 'Reload this person before deleting')
      const cutoff = Number(this.store.db.prepare('SELECT coalesce(max(seq),0) n FROM context_messages').get()?.n)
      const seq = Number(this.store.db.prepare("INSERT INTO person_memory_revisions(namespace,person,operation,time,body) VALUES(?,?,'delete',?,'{}')")
        .run(namespace, person, Date.now()).lastInsertRowid)
      this.write({ ...old, description: '', impression: '', recentChange: '', revision: seq, invalidatedRevision: seq,
        updatedAt: Date.now(), deletedAfter: cutoff, through: cutoff, deleted: true })
      this.store.setMeta(`person.access.${namespace}`, this.accessRevision(namespace) + 1)
      const context=this.store.db.prepare('SELECT conversation FROM memory_contexts WHERE namespace=? ORDER BY conversation LIMIT 1').get(namespace)
      if(context)submitPersonaText(this.store,String(context.conversation),'person',person,seq,0,cutoff,JSON.stringify({person,revision:seq,deleted:true}),[],true)
    })
  }
  /** Read the invalidation generation captured by a frozen reply.
   * @param namespace - Isolated memory namespace.
   * @returns Monotonic deletion generation.
   */
  accessRevision(namespace: string): number { return this.store.getMeta<number>(`person.access.${namespace}`, 0) }

  /** Resolve recorded person merges without treating an account unlink as a merge.
   * @param namespace - Isolated memory namespace.
   * @param person - Identity captured by a retained note.
   * @returns Current surviving person identity.
   */
  canonical(namespace: string, person: string): string {
    const visited = new Set<string>()
    for (;;) {
      if (visited.has(person)) throw new BotError('PERSON_MEMORY_MERGE_CYCLE', 'Person identity records require inspection')
      visited.add(person)
      const row = this.store.db.prepare('SELECT target FROM person_memory_merges WHERE namespace=? AND source=?').get(namespace, person)
      if (!row) return person
      person = String(row.target)
    }
  }

  /** Choose one complete newer revision during the owning identity transaction.
   * @param namespace - Shared namespace.
   * @param source - Person being merged away.
   * @param target - Surviving canonical person.
   */
  merge(namespace: string, source: string, target: string): void {
    if (source === target) return
    this.store.db.prepare('INSERT INTO person_memory_merges VALUES(?,?,?)').run(namespace, source, target)
    const a = this.get(namespace, source), b = this.get(namespace, target)
    if (a && (!b || a.revision > b.revision)) this.write({ ...a, person: target })
    this.store.db.prepare(`INSERT INTO person_memory_sources SELECT namespace,?,conversation,through_seq FROM person_memory_sources
      WHERE namespace=? AND person=? ON CONFLICT(namespace,person,conversation) DO UPDATE SET through_seq=max(through_seq,excluded.through_seq)`)
      .run(target, namespace, source)
    this.store.db.prepare('DELETE FROM person_memory_sources WHERE namespace=? AND person=?').run(namespace, source)
    this.store.db.prepare('DELETE FROM person_memories WHERE namespace=? AND person=?').run(namespace, source)
  }
  /** Count only original human messages after an explicit deletion.
   * @param conversation - Registered scene supplying platform and namespace.
   * @param rows - Full original window, without supplementary replay records.
   * @returns Eligible canonical people with their frozen base revisions.
   */
  candidates(conversation: string, rows: readonly { seq: number; message: ConversationMessage }[],
    config = this.store.settings().personMemory): z.infer<typeof personCandidateSchema>[] {
    const context = this.store.db.prepare('SELECT namespace,platform FROM memory_contexts WHERE conversation=?').get(conversation)
    if (!context) return []
    const namespace = String(context.namespace)
    const found = new Map<string, z.infer<typeof personCandidateSchema>>()
    for (const { seq, message } of rows) {
      if (message.direction !== 'in' || message.sender === message.selfId || message.segments.some(s => s.type === 'system')) continue
      const account = this.account(namespace, String(context.platform), message.sender)
      if (!account || account.owner) continue
      const old = this.get(namespace, account.person)
      if (seq <= (old?.deletedAfter ?? 0)) continue
      const item = found.get(account.person) ?? { person: account.person, revision: old?.revision ?? 0, previous: old,
        messages: 0, characters: 0, through: 0, after: Math.max(old?.deletedAfter ?? 0,
          Number(this.store.db.prepare('SELECT through_seq FROM person_memory_sources WHERE namespace=? AND person=? AND conversation=?')
            .get(namespace, account.person, conversation)?.through_seq ?? 0)) }
      item.messages++
      item.through = Math.max(item.through, seq)
      item.characters += Array.from(message.segments.filter(s => s.type === 'text' || s.type === 'record' && s.data.status === 'ready')
        .map(s => String(s.data.text ?? '')).join('').replace(/\s/gu, '')).length
      found.set(account.person, item)
    }
    return [...found.values()].filter(item => item.messages > config.minimumMessages || item.characters > config.minimumCharacters)
  }
}
