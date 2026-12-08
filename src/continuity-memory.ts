/** Source-attributed continuity state. This module never dispatches inference or modifies chat history. */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError } from './config.ts'
import { MemoryIdentities } from './memory-identities.ts'
import { PersonMemories } from './person-memory.ts'

/** Projection horizons do not delete evidence or expire current facts and commitments. */
export const continuityConfigSchema = z.object({
  enabled: z.boolean().default(false), syncMs: z.number().int().min(10000).max(3600000).default(120000),
  shortMs: z.number().int().positive().default(259200000), mediumMs: z.number().int().positive().default(2592000000),
  moodMs: z.number().int().positive().max(86400000).default(7200000),
  projectionBytes: z.number().int().min(1024).max(262144).default(16384),
}).strict()
const sourceSchema = z.object({ conversation: z.string().min(1), message: z.string().min(1) }).strict()
const subjectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('self') }).strict(),
  z.object({ kind: z.literal('account'), platform: z.string().min(1), account: z.string().min(1) }).strict(),
])
/** Subject accounts remain immutable; canonical person IDs are resolved at read time. */
export const continuityValueSchema = z.object({
  subject: subjectSchema, kind: z.enum(['fact', 'episode', 'topic', 'commitment', 'relationship', 'mood']),
  content: z.string().trim().min(1).max(4000),
  epistemic: z.enum(['asserted', 'confirmed', 'inferred']),
  status: z.enum(['active', 'completed', 'cancelled', 'withdrawn', 'uncertain']),
  occurredAt: z.number().int().nonnegative(),
  sources: z.array(sourceSchema).min(1).max(32),
  sharing: z.enum(['source', 'mood', 'attitude']),
}).strict().superRefine((value, ctx) => {
  if (value.sharing === 'mood' && (value.kind !== 'mood' || value.subject.kind !== 'self' || !['calm','happy','low','tired'].includes(value.content)))
    ctx.addIssue({ code: 'custom', path: ['sharing'], message: 'Shared mood requires a self subject and a finite mood label' })
  if (value.sharing === 'attitude' && (value.kind !== 'relationship' || value.subject.kind !== 'account' || !['familiar','ordinary','cautious'].includes(value.content)))
    ctx.addIssue({ code: 'custom', path: ['sharing'], message: 'Shared attitude requires an account and a finite attitude label' })
})
export const continuityItemSchema = z.object({ id: z.string().uuid(), namespace: z.string().min(1),
  person: z.string().min(1),
  revision: z.number().int().positive(), supersedes: z.number().int().nonnegative(),
  committedAt: z.number().int().nonnegative(), value: continuityValueSchema }).strict()
export type ContinuityItem = z.infer<typeof continuityItemSchema>
export type ContinuityValue = z.infer<typeof continuityValueSchema>
const operationSchema = z.object({ id: z.string().uuid().optional(), revision: z.number().int().nonnegative(), value: continuityValueSchema }).strict()
const batchSchema = z.array(operationSchema).min(1).max(64)

/** Install only from the owning schema migration transaction. */
export function installContinuityMemory(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS continuity_revisions(revision INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL,
    namespace TEXT NOT NULL,body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS continuity_revision_scope ON continuity_revisions(namespace,revision);
    CREATE TABLE IF NOT EXISTS continuity_items(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS continuity_item_scope ON continuity_items(namespace);
    CREATE TABLE IF NOT EXISTS continuity_batches(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,input TEXT NOT NULL,result TEXT NOT NULL);`)
}

/** Atomic versioned writes and deterministic, source-filtered reads shared by both context routes. */
export class ContinuityMemory {
  readonly identities: MemoryIdentities
  constructor(readonly store: Store) { this.identities = new MemoryIdentities(store) }

  /** Return a detached validated current record; absence is not an empty fact. */
  get(id: string): ContinuityItem | null {
    const row = this.store.db.prepare('SELECT body FROM continuity_items WHERE id=?').get(id)
    return row ? continuityItemSchema.parse(JSON.parse(String(row.body))) : null
  }

  /** Reusing a batch identity is idempotent only for the identical validated input. */
  commit(namespace: string, batchId: string, input: unknown, now = Date.now()): ContinuityItem[] {
    z.string().min(1).parse(namespace); z.string().min(1).max(240).parse(batchId)
    z.number().int().nonnegative().parse(now)
    const operations = batchSchema.parse(input), encoded = JSON.stringify(operations)
    return this.store.transaction(() => {
      const prior = this.store.db.prepare('SELECT * FROM continuity_batches WHERE id=?').get(batchId)
      if (prior) {
        if (prior.namespace !== namespace || prior.input !== encoded) throw new BotError('CONTINUITY_BATCH_CONFLICT', 'Batch identity already belongs to different input')
        return z.array(continuityItemSchema).parse(JSON.parse(String(prior.result)))
      }
      const ids = new Set<string>()
      // Validate the complete batch before the first state change.
      for (const operation of operations) {
        if (operation.id && ids.has(operation.id)) throw new BotError('CONTINUITY_DUPLICATE', 'An item occurs twice in one batch')
        if (operation.id) ids.add(operation.id)
        const old = operation.id ? this.get(operation.id) : null
        if (operation.id ? !old || old.namespace !== namespace || old.revision !== operation.revision : operation.revision !== 0)
          throw new BotError('CONTINUITY_CONFLICT', 'Read current state and reconcile all evidence before retrying')
        if (old && JSON.stringify(old.value.subject) !== JSON.stringify(operation.value.subject))
          throw new BotError('CONTINUITY_SUBJECT_CHANGED', 'A revision cannot transfer a memory to another subject')
        if (old && old.value.sharing !== operation.value.sharing)
          throw new BotError('CONTINUITY_SCOPE_CHANGED', 'A revision cannot widen or change its sharing class')
        if (old && old.value.sources.some(source => !operation.value.sources.some(next => next.conversation === source.conversation && next.message === source.message)))
          throw new BotError('CONTINUITY_SOURCE_DROPPED', 'A revision must retain its prior source restrictions')
        if (operation.value.subject.kind === 'account' && !this.identities.account(namespace, operation.value.subject.platform, operation.value.subject.account))
          throw new BotError('CONTINUITY_SUBJECT_MISSING', 'The subject must be a verified observed account')
        for (const source of operation.value.sources) {
          if (this.identities.context(source.conversation).namespace !== namespace)
            throw new BotError('CONTINUITY_SOURCE_DENIED', 'A source belongs to another namespace')
          if (!this.store.db.prepare('SELECT 1 FROM context_messages WHERE conversation=? AND id=?').get(source.conversation, source.message))
            throw new BotError('CONTINUITY_SOURCE_MISSING', 'A source must be retained received or delivered chat evidence')
        }
      }
      const result = operations.map(operation => {
        const id = operation.id ?? randomUUID()
        const inserted = this.store.db.prepare('INSERT INTO continuity_revisions(id,namespace,body) VALUES(?,?,?)').run(id, namespace, '{}')
        const item = continuityItemSchema.parse({ id, namespace, revision: Number(inserted.lastInsertRowid),
          person: operation.id ? this.get(operation.id)!.person : operation.value.subject.kind === 'self' ? 'self'
            : this.identities.account(namespace, operation.value.subject.platform, operation.value.subject.account)!.person,
          supersedes: operation.revision, committedAt: now, value: operation.value })
        const body = JSON.stringify(item)
        this.store.db.prepare('UPDATE continuity_revisions SET body=? WHERE revision=?').run(body, item.revision)
        this.store.db.prepare('INSERT INTO continuity_items VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,body=excluded.body')
          .run(id, namespace, item.revision, body)
        return item
      })
      this.store.db.prepare('INSERT INTO continuity_batches VALUES(?,?,?,?)').run(batchId, namespace, encoded, JSON.stringify(result))
      return result
    })
  }

  /** Freeze a revision watermark synchronously when admitting a new turn. */
  watermark(namespace: string): number {
    return Number(this.store.db.prepare('SELECT max(revision) n FROM continuity_revisions WHERE namespace=?').get(namespace)?.n ?? 0)
  }

  /** Read current-at-cutoff state, filtering sources before exposing any free text. */
  project(conversation: string, people: readonly string[], cutoff: number, now: number,
    configuration: unknown = {}): { watermark: number; items: Record<string, unknown>[]; omitted: number } {
    const config = continuityConfigSchema.parse(configuration), context = this.identities.context(conversation)
    z.number().int().nonnegative().parse(cutoff); z.number().int().nonnegative().parse(now)
    const rows = this.store.db.prepare(`SELECT r.body FROM continuity_revisions r JOIN
      (SELECT id,max(revision) revision FROM continuity_revisions WHERE namespace=? AND revision<=? GROUP BY id) v
      ON r.id=v.id AND r.revision=v.revision ORDER BY r.revision`).all(context.namespace, cutoff)
    const selected: { priority: number; item: Record<string, unknown> }[] = []
    for (const row of rows) {
      const item = continuityItemSchema.parse(JSON.parse(String(row.body))), value = item.value
      const person = item.person === 'self' ? 'self' : new PersonMemories(this.store).canonical(context.namespace, item.person)
      if (!person || person !== 'self' && !people.includes(person)) continue
      if (value.sharing === 'source' && !value.sources.every(source => {
        const known = this.store.db.prepare('SELECT 1 FROM memory_contexts WHERE conversation=?').get(source.conversation)
        return !!known && this.identities.visible(conversation, source.conversation)
      })) continue
      const age = Math.max(0, now - item.committedAt)
      const inactive = value.status !== 'active' && value.status !== 'uncertain'
      if (!inactive && (value.kind === 'mood' && age >= config.moodMs || ['topic','episode'].includes(value.kind) && age > config.shortMs
        || value.kind === 'relationship' && age > config.mediumMs)) continue
      // Shared finite labels intentionally omit source identities, causes and account aliases.
      const projected: Record<string, unknown> = { id: item.id, revision: item.revision, supersedes: item.supersedes,
        person, kind: value.kind, content: value.content, status: value.status, epistemic: value.epistemic }
      if (value.sharing === 'source') { projected.sources = value.sources; projected.occurredAt = value.occurredAt }
      if (value.kind === 'mood') projected.expiresAt = item.committedAt + config.moodMs
      selected.push({ priority: inactive || item.supersedes ? 0 : value.kind === 'commitment' ? 1 : value.kind === 'relationship' ? 2 : 3, item: projected })
    }
    selected.sort((a,b) => a.priority-b.priority || Number(b.item.revision)-Number(a.item.revision))
    const items: Record<string, unknown>[] = []; let bytes = 2, omitted = 0
    for (const entry of selected) {
      const size = Buffer.byteLength(JSON.stringify(entry.item)) + (items.length ? 1 : 0)
      if (bytes + size > config.projectionBytes) { omitted++; continue }
      bytes += size; items.push(entry.item)
    }
    return { watermark: cutoff, items, omitted }
  }

  /** Debug deletion removes only the explicitly owned namespace, never normal shared evidence. */
  deleteDebugNamespace(namespace: string): void {
    if (!namespace.startsWith('debug:')) throw new BotError('CONTINUITY_DELETE_DENIED', 'Only an owned debug namespace can be removed')
    this.store.transaction(() => {
      for (const table of ['continuity_items','continuity_revisions','continuity_batches'])
        this.store.db.prepare(`DELETE FROM ${table} WHERE namespace=?`).run(namespace)
    })
  }
}
