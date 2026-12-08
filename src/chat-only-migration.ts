/** Offline retirement preserves ordinary Chat evidence before removing evolution state. */
import { backup, DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { legacyChatPresetsSchema } from './legacy-chat-presets.ts'
import { BotError, settingsSchema } from './config.ts'
import { legacyPersonaDefault } from './prompt-migration.ts'
import { backfillUsage, installUsage } from './model-usage.ts'

/** Counts and hashes permit verification without placing private text in a report. */
export interface PreservedRows { count: number; sha256: string }
/** Private migration evidence also identifies Sessions that must be exported before Docker cleanup. */
export interface ChatOnlyMigrationReport {
  schema: 10
  verified: true
  preserved: Record<string, PreservedRows>
  retainedCallIds: string[]
  retainedRunIds: string[]
  retainedExecutionIds: string[]
  removedCalls: number
  removedMetadata: number
  removedAudit: number
  removedAttachments: { id: string; path: string }[]
  unknown: { kind: 'metadata' | 'audit' | 'attachment'; key: string }[]
}

const chatTables = ['messages', 'tasks', 'attachments', 'chat_windows', 'chat_projections', 'chat_turns',
  'chat_jobs', 'chat_memory', 'chat_refreshes', 'chat_deliveries', 'companion_conversations',
  'companion_events', 'companion_receipts'] as const
const runSchema = z.object({ id: z.string(), role: z.string(), task: z.unknown().optional(), executionId: z.string().optional() }).loose()
const retiredPointers = new Set(['currentRelease', 'canaryRelease', 'stableReleases', 'runtimeRecovery', 'role.image',
  'role.composition', 'supervisorDate', 'supervisorSequence', 'feedback'])
const retiredPrefix = /^(supervisor\.|coding\.|ir\.|semantic\.|github\.|dependency\.|runtime\.|release\.|source\.|verification\.|legacy\.supervisor\.)/
const retiredAudit = /^(supervisor_|coding_|ir_|approval_|human_approved$|human_revised$|artifact_|source_|candidate_|business_documentation_|acceptance_frozen$|scope_expansion_|github_|release_|canary_|runtime_|approved_operation_|semantic_|verification_|operator_|manual_orphan_cleanup$|dsh_engine_migration$)/
const retiredTaskMetadata = /^(?:opencode\.serving-source|operator\.|review\.input\.).*IR-/
const sharedMetadata = /^(settings$|chat\.|context\.|random_reply:|migration\.|role\.(api(?:\.|-)|model-registry$|gateway-)|opencode\.(api(?:\.|-)|model-registry$|gateway-))/

function hashRows(database: DatabaseSync, sql: string, parameters: string[] = []): PreservedRows {
  const hash = createHash('sha256')
  let count = 0
  for (const row of database.prepare(sql).iterate(...parameters)) {
    const bytes = JSON.stringify(row)
    hash.update(String(Buffer.byteLength(bytes))); hash.update(':'); hash.update(bytes)
    count++
  }
  return { count, sha256: hash.digest('hex') }
}

function hasTable(database: DatabaseSync, name: string): boolean {
  return database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined
}

function migrateSettings(database: DatabaseSync): void {
  const row = database.prepare("SELECT value FROM meta WHERE key='settings'").get()
  if (!row) return
  const raw = z.record(z.string(), z.unknown()).parse(JSON.parse(String(row.value)))
  const models = z.object({ chat: z.string() }).loose().parse(raw.models)
  const reasoning = z.record(z.string(), z.string().optional()).safeParse(raw.reasoningEffort)
  const effort = reasoning.success && reasoning.data.chat ? { chat: reasoning.data.chat } : {}
  const migrated = settingsSchema.omit({ functionalPrompts: true, chatInference: true }).extend({ chatPresets: legacyChatPresetsSchema, models: z.object({chat:z.string()}), reasoningEffort: z.object({chat:z.string().optional()}), persona: z.string().min(1).default(legacyPersonaDefault) }).parse({
    enabled: raw.enabled,
    chatContext: raw.chatContext,
    chatDelivery: raw.chatDelivery,
    chatMemory: raw.chatMemory,
    chatRetry: raw.chatRetry,
    coalesceMs: raw.coalesceMs,
    persona: raw.persona,
    models,
    reasoningEffort: effort,
    chatPresets: raw.chatPresets,
    apiBase: raw.apiBase,
    requestTimeoutMs: raw.requestTimeoutMs,
    maxAttachmentBytes: raw.maxAttachmentBytes,
    chatRequestBudget: raw.chatRequestBudget,
  })
  database.prepare("UPDATE meta SET value=? WHERE key='settings'").run(JSON.stringify(migrated))
  database.prepare("INSERT INTO audit(time,kind,body) VALUES(?,?,?)")
    .run(Date.now(), 'chat_settings_retirement', JSON.stringify({ schema: 10 }))
}

/** Remove only classified evolution rows while checking every retained Chat row byte-for-byte.
 * @param database - Schema-10 private clone with no running application or active transaction.
 * @returns Verified private migration report; unknown associations are retained and named.
 */
export function retireEvolution(database: DatabaseSync): ChatOnlyMigrationReport {
  if (database.isTransaction || Number(database.prepare('PRAGMA user_version').get()?.user_version) !== 10)
    throw new BotError('CHAT_MIGRATION_SCHEMA', 'Retirement requires an idle schema-10 database clone')
  if (database.prepare("SELECT 1 FROM meta WHERE key='chat-only.retired'").get())
    throw new BotError('CHAT_MIGRATION_ALREADY_APPLIED', 'This database already has a retirement receipt')
  const unknown: ChatOnlyMigrationReport['unknown'] = []
  const runIds = new Set<string>(), executionIds = new Set<string>()
  const retiredRuns = new Set<string>(), retiredExecutions = new Set<string>()
  const ordinaryCallIds = database.prepare("SELECT id FROM calls WHERE role='chat' AND ir_id IS NULL ORDER BY id").all().map(row => String(row.id))
  for (const row of database.prepare(`SELECT u.run_id,u.execution_id FROM call_usage u JOIN calls c ON c.id=u.call_id
    WHERE c.role='chat' AND c.ir_id IS NULL`).all()) {
    if (typeof row.run_id === 'string') runIds.add(row.run_id)
    if (typeof row.execution_id === 'string') executionIds.add(row.execution_id)
  }
  // Older interrupted checkpoints can retain identity only in their original call envelope.
  for (const row of database.prepare(`SELECT c.id,
    coalesce(json_extract(c.body,'$.runId'),json_extract(c.body,'$.evidence.runId')) run_id,
    coalesce(json_extract(c.body,'$.executionId'),json_extract(c.body,'$.evidence.executionId')) execution_id
    FROM calls c LEFT JOIN call_usage u ON u.call_id=c.id
    WHERE c.role='chat' AND c.ir_id IS NULL AND (u.run_id IS NULL OR u.execution_id IS NULL)`).all()) {
    if (typeof row.run_id === 'string') runIds.add(row.run_id)
    if (typeof row.execution_id === 'string') executionIds.add(row.execution_id)
    if (typeof row.run_id !== 'string' || typeof row.execution_id !== 'string')
      unknown.push({ kind: 'metadata', key: `call:${String(row.id)}:incomplete-runtime-identity` })
  }
  const metadata = database.prepare('SELECT key,value FROM meta ORDER BY key').all()
  for (const row of metadata) {
    const key = String(row.key)
    if (!/^(role|opencode)\.run\./.test(key)) continue
    const parsed = runSchema.safeParse(JSON.parse(String(row.value)))
    if (!parsed.success) { unknown.push({ kind: 'metadata', key }); continue }
    const run = parsed.data
    const ordinary = run.role === 'chat' && (run.task === null || run.task === undefined)
    if (ordinary) { runIds.add(run.id); if (run.executionId) executionIds.add(run.executionId) }
    else { retiredRuns.add(run.id); if (run.executionId) retiredExecutions.add(run.executionId) }
  }
  for (const row of database.prepare(`SELECT u.run_id,u.execution_id FROM call_usage u JOIN calls c ON c.id=u.call_id
    WHERE c.role!='chat' OR c.ir_id IS NOT NULL`).all()) {
    if (typeof row.run_id === 'string') retiredRuns.add(row.run_id)
    if (typeof row.execution_id === 'string') retiredExecutions.add(row.execution_id)
  }
  const retainedIds = [...runIds, ...executionIds]
  const removedIds = [...retiredRuns, ...retiredExecutions]
  const removedKeys = new Set<string>()
  const retainedKeys: string[] = []
  for (const row of metadata) {
    const key = String(row.key)
    if (retiredPointers.has(key) || retiredPrefix.test(key) || retiredTaskMetadata.test(key)) { removedKeys.add(key); continue }
    if (sharedMetadata.test(key)) { retainedKeys.push(key); continue }
    const retained = retainedIds.some(id => key.includes(id))
    const retired = removedIds.some(id => key.includes(id))
    if (retained) { retainedKeys.push(key); if (retired) unknown.push({ kind: 'metadata', key }); continue }
    if (retired) { removedKeys.add(key); continue }
    if (/^(role|opencode)\./.test(key)) {
      const value = String(row.value)
      const retains = retainedIds.some(id => value.includes(id))
      const retires = removedIds.some(id => value.includes(id))
      if (retires && !retains) { removedKeys.add(key); continue }
    }
    retainedKeys.push(key)
    unknown.push({ kind: 'metadata', key })
  }
  const taskIds = hasTable(database, 'ir') ? database.prepare('SELECT id FROM ir').all().map(row => String(row.id)) : []
  const isEvaluation = (conversation: string) => taskIds.some(id => conversation.startsWith(`evaluation:${id}:`))
  const evaluationConversations = new Set<string>()
  for (const table of chatTables.filter(table => table !== 'companion_receipts')) {
    if (!hasTable(database, table)) continue
    const column = table === 'companion_conversations' ? 'id' : 'conversation'
    for (const row of database.prepare(`SELECT DISTINCT ${column} conversation FROM ${table}`).all())
      if (isEvaluation(String(row.conversation))) evaluationConversations.add(String(row.conversation))
  }
  const removedAttachments = database.prepare('SELECT id,path,conversation FROM attachments').all()
    .filter(row => evaluationConversations.has(String(row.conversation)))
    .map(row => ({ id: String(row.id), path: String(row.path) }))
  const snapshots = () => {
    const values: Record<string, PreservedRows> = {}
    for (const table of chatTables) {
      if (!hasTable(database, table)) continue
      const field = table === 'companion_conversations' ? 'id' : table === 'companion_receipts' ? null : 'conversation'
      const clause = field && evaluationConversations.size
        ? ` WHERE ${field} NOT IN (${[...evaluationConversations].map(() => '?').join(',')})` : ''
      values[table] = hashRows(database, `SELECT * FROM ${table}${clause} ORDER BY rowid`, clause ? [...evaluationConversations] : [])
    }
    values.calls = hashRows(database, "SELECT * FROM calls WHERE role='chat' AND ir_id IS NULL ORDER BY id")
    values.call_usage = hashRows(database, `SELECT u.* FROM call_usage u JOIN calls c ON c.id=u.call_id
      WHERE c.role='chat' AND c.ir_id IS NULL ORDER BY u.call_id`)
    const metaHash = createHash('sha256')
    for (const key of retainedKeys) metaHash.update(JSON.stringify(database.prepare('SELECT key,value FROM meta WHERE key=?').get(key)))
    values.metadata = { count: retainedKeys.length, sha256: metaHash.digest('hex') }
    return values
  }
  database.exec('BEGIN IMMEDIATE')
  try {
    migrateSettings(database)
    const preserved = snapshots()
    const removedCalls = Number(database.prepare("DELETE FROM calls WHERE role!='chat' OR ir_id IS NOT NULL").run().changes)
    database.exec('DELETE FROM call_usage WHERE call_id NOT IN (SELECT id FROM calls); DELETE FROM call_retry WHERE call_id NOT IN (SELECT id FROM calls);')
    for (const key of removedKeys) database.prepare('DELETE FROM meta WHERE key=?').run(key)
    for (const table of ['approvals', 'releases', 'ir']) if (hasTable(database, table)) database.exec(`DELETE FROM ${table}`)
    for (const table of chatTables.filter(table => table !== 'companion_receipts')) {
      if (!hasTable(database, table)) continue
      const field = table === 'companion_conversations' ? 'id' : 'conversation'
      for (const conversation of evaluationConversations) database.prepare(`DELETE FROM ${table} WHERE ${field}=?`).run(conversation)
    }
    let removedAudit = 0
    for (const row of database.prepare('SELECT seq,kind FROM audit').all()) {
      if (retiredAudit.test(String(row.kind))) removedAudit += Number(database.prepare('DELETE FROM audit WHERE seq=?').run(Number(row.seq)).changes)
      else if (!/^(chat_|qq_|napcat_|companion_|context_|settings_|attachment_|human_feedback$|layered_chat_migration$|controller_)/.test(String(row.kind)))
        unknown.push({ kind: 'audit', key: String(row.seq) })
    }
    const after = snapshots()
    if (JSON.stringify(preserved) !== JSON.stringify(after))
      throw new BotError('CHAT_MIGRATION_MISMATCH', 'Retained Chat data changed during evolution retirement')
    const integrity = database.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length)
      throw new BotError('CHAT_MIGRATION_INTEGRITY', 'The migrated database did not pass SQLite integrity checks')
    for (const table of ['approvals', 'releases', 'ir']) database.exec(`DROP TABLE IF EXISTS ${table}`)
    database.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('chat-only.retired', JSON.stringify({ schema: 10, time: Date.now() }))
    database.exec('COMMIT')
    return { schema: 10, verified: true, preserved, retainedCallIds: ordinaryCallIds,
      retainedRunIds: [...runIds].sort(), retainedExecutionIds: [...executionIds].sort(), removedCalls,
      removedMetadata: removedKeys.size, removedAudit, removedAttachments, unknown }
  } catch (error) { database.exec('ROLLBACK'); throw error }
}

/** Create a consistent separate database before applying irreversible evolution retirement.
 * @param sourcePath - Administrator-selected existing schema-9 or schema-10 database.
 * @param targetPath - New absolute filename; an existing file is never overwritten.
 * @returns Verified report for the new database. The source is never modified or switched.
 */
export async function prepareChatOnlyDatabase(sourcePath: string, targetPath: string): Promise<ChatOnlyMigrationReport> {
  if (!isAbsolute(sourcePath) || !isAbsolute(targetPath) || resolve(sourcePath) === resolve(targetPath))
    throw new BotError('CHAT_MIGRATION_PATH', 'Select distinct absolute source and target database paths')
  try { await lstat(targetPath); throw new BotError('CHAT_MIGRATION_TARGET_EXISTS', 'The migration target already exists') }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
  await mkdir(dirname(targetPath), { recursive: true })
  const source = new DatabaseSync(sourcePath, { readOnly: true })
  let hasUsage: boolean
  try {
    const version = Number(source.prepare('PRAGMA user_version').get()?.user_version)
    if (version !== 9 && version !== 10) throw new BotError('CHAT_MIGRATION_SCHEMA', 'Source database must use schema 9 or 10')
    hasUsage = hasTable(source, 'call_usage')
    try {
      const owned = await open(targetPath, 'wx', 0o600)
      await owned.close()
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST')
        throw new BotError('CHAT_MIGRATION_TARGET_EXISTS', 'The migration target already exists')
      throw error
    }
    await backup(source, targetPath)
  } finally { source.close() }
  // This offline converter owns schema 10, independently of later controller migrations.
  const target = new DatabaseSync(targetPath)
  try {
    target.exec('BEGIN IMMEDIATE')
    try {
      installUsage(target)
      target.exec(`INSERT INTO call_retry(call_id,retry,dirty)
        SELECT id,coalesce(json_type(body,'$.retry')='true',0),0 FROM calls WHERE 1
        ON CONFLICT(call_id) DO UPDATE SET retry=excluded.retry,dirty=0;
        PRAGMA user_version=10;`)
      if (!hasUsage) backfillUsage(target)
      target.exec('COMMIT')
    } catch (error) { target.exec('ROLLBACK'); throw error }
    return retireEvolution(target)
  }
  finally { target.close() }
}
