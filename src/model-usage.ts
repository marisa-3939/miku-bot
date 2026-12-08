/** Provider-reported token accounting is separate from private request and response evidence. */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const metrics = ['input', 'output', 'total', 'cacheHit', 'cacheMiss', 'reasoning'] as const
type Metric = typeof metrics[number]
/** Nullable measurements distinguish missing provider fields from an explicitly reported zero. */
export type TokenUsage = Record<Metric, number | null> & { derived: Metric[]; invalid: Metric[] }
/** A sum always carries its number of known and unknown requests. */
export interface UsageSummary {
  requests: number
  tokens: Record<Metric, { value: number; known: number; unknown: number }>
  cacheHitRate: number | null
}
/** Filters shared by summary and paginated per-request accounting. */
export const usageQuerySchema = z.object({ from: count.default(0), to: count.default(Number.MAX_SAFE_INTEGER),
  role: z.string().optional(), model: z.string().optional(), runId: z.string().optional(), executionId: z.string().optional(),
  offset: count.default(0), limit: z.number().int().min(1).max(200).default(50) }).strict()
/** Validated local usage query. */
export type UsageQuery = z.infer<typeof usageQuerySchema>
/** Credential-free request and context metadata, with provider token measurements. */
export interface UsageDetail {
  callId: string; role: string; model: string | null; runId: string | null; executionId: string | null
  taskId: string | null; time: number; state: string; usage: TokenUsage
  context: { generation: number; reason: string; messages: number; fingerprint: string } | null
}
/** Aggregates use the full selected range; pagination affects details only. */
export interface UsageReport {
  summary: UsageSummary
  roles: { role: string; summary: UsageSummary }[]
  runs: { runId: string; role: string; model: string | null; summary: UsageSummary }[]
  runTotal: number
  details: UsageDetail[]
  total: number
  timeZone: string
  dayStart: number
  timeline: UsageTimeline
}

/** A common time range and bucket width keep every agent chart aligned. */
export interface UsageTimeline {
  from: number
  to: number
  intervalMs: number
  roles: { role: string; unknownRequests: number; points: UsagePoint[] }[]
}
/** Null token values identify buckets with calls but no reported value for that series. */
export interface UsagePoint {
  time: number
  requests: number
  output: number | null
  cacheHit: number | null
  cacheMiss: number | null
}

/** Parse usage without treating incomplete or malformed accounting as a failed model reply.
 * @param raw - Untrusted provider usage object.
 * @returns Per-field reported values, validated derivations and invalid-field indicators.
 */
export function normalizeUsage(raw: unknown): TokenUsage {
  const value = z.record(z.string(), z.unknown()).safeParse(raw)
  const source = value.success ? value.data : {}
  const promptDetails = z.record(z.string(), z.unknown()).safeParse(source.prompt_tokens_details)
  const completionDetails = z.record(z.string(), z.unknown()).safeParse(source.completion_tokens_details)
  const values: Record<Metric, unknown> = { input: source.prompt_tokens, output: source.completion_tokens,
    total: source.total_tokens, cacheHit: source.prompt_cache_hit_tokens ?? (promptDetails.success ? promptDetails.data.cached_tokens : undefined),
    cacheMiss: source.prompt_cache_miss_tokens, reasoning: completionDetails.success ? completionDetails.data.reasoning_tokens : undefined }
  const result: TokenUsage = { input: null, output: null, total: null, cacheHit: null, cacheMiss: null, reasoning: null, derived: [], invalid: [] }
  for (const metric of metrics) {
    const parsed = count.safeParse(values[metric])
    if (parsed.success) result[metric] = parsed.data
    else if (values[metric] !== undefined && values[metric] !== null) result.invalid.push(metric)
  }
  const derive = (metric: Metric, value: number) => {
    if (result[metric] === null && !result.invalid.includes(metric) && Number.isSafeInteger(value) && value >= 0) {
      result[metric] = value; result.derived.push(metric)
    }
  }
  if (result.input !== null && result.output !== null) derive('total', result.input + result.output)
  if (result.input !== null && result.cacheHit !== null) derive('cacheMiss', result.input - result.cacheHit)
  if (result.input !== null && result.cacheHit !== null && result.cacheHit > result.input) {
    result.cacheHit = null; result.invalid.push('cacheHit')
  }
  if (result.input !== null && result.cacheHit !== null && result.cacheMiss !== null && result.cacheHit + result.cacheMiss !== result.input) {
    result.cacheHit = null; result.cacheMiss = null; result.invalid.push('cacheHit', 'cacheMiss')
  }
  return result
}

/** Create indexed accounting storage without altering any raw evidence.
 * @param db - Controller-owned SQLite connection.
 */
export function installUsage(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS call_usage(call_id TEXT PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
    model TEXT,run_id TEXT,execution_id TEXT,input INTEGER,output INTEGER,total INTEGER,cache_hit INTEGER,cache_miss INTEGER,reasoning INTEGER,
    details TEXT NOT NULL,context TEXT);
    CREATE INDEX IF NOT EXISTS call_usage_run ON call_usage(run_id);
    CREATE INDEX IF NOT EXISTS call_usage_model ON call_usage(model);
    CREATE INDEX IF NOT EXISTS calls_usage_time ON calls(time);
    CREATE TABLE IF NOT EXISTS call_retry(call_id TEXT PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
      retry INTEGER NOT NULL DEFAULT 0 CHECK(retry IN (0,1)),dirty INTEGER NOT NULL DEFAULT 0 CHECK(dirty IN (0,1)));
    CREATE TRIGGER IF NOT EXISTS calls_retry_insert AFTER INSERT ON calls BEGIN
      INSERT INTO call_retry(call_id,retry,dirty) VALUES(NEW.id,0,CASE WHEN NEW.body='{}' THEN 0 ELSE 1 END); END;
    CREATE TRIGGER IF NOT EXISTS calls_retry_update AFTER UPDATE OF body ON calls BEGIN
      UPDATE call_retry SET dirty=1 WHERE call_id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS calls_retry_delete AFTER DELETE ON calls BEGIN
      DELETE FROM call_retry WHERE call_id=OLD.id; END;`)
}

/** Upsert one call's current accounting; repeated checkpoint writes do not add consumption.
 * @param db - Controller-owned database, sharing the request checkpoint transaction.
 * @param id - Durable counted call identity.
 * @param raw - Request evidence containing provider response or failure metadata.
 */
export function recordUsage(db: DatabaseSync, id: string, raw: unknown): void {
  const envelope = z.object({ model: z.string().optional(), runId: z.string().optional(), executionId: z.string().optional(),
    response: z.object({ usage: z.unknown().optional() }).loose().optional(),
    failed: z.object({ gateway: z.object({ usage: z.unknown().optional() }).loose().optional() }).loose().optional(),
    context: z.object({ generation: count, reason: z.string(), messages: count, fingerprint: z.string() }).optional(), retry: z.unknown().optional(),
  }).loose().safeParse(raw)
  const value = envelope.success ? envelope.data : {}
  const usage = normalizeUsage(value.response?.usage ?? value.failed?.gateway?.usage)
  db.prepare('INSERT INTO call_retry(call_id,retry,dirty) VALUES(?,?,0) ON CONFLICT(call_id) DO UPDATE SET retry=excluded.retry,dirty=0')
    .run(id, Number(value.retry === true))
  db.prepare(`INSERT INTO call_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(call_id) DO UPDATE SET
    model=excluded.model,run_id=excluded.run_id,execution_id=excluded.execution_id,input=excluded.input,output=excluded.output,total=excluded.total,
    cache_hit=excluded.cache_hit,cache_miss=excluded.cache_miss,reasoning=excluded.reasoning,details=excluded.details,context=excluded.context`)
    .run(id, value.model ?? null, value.runId ?? null, value.executionId ?? null, usage.input, usage.output, usage.total,
      usage.cacheHit, usage.cacheMiss, usage.reasoning, JSON.stringify({ derived: usage.derived, invalid: usage.invalid }),
      value.context ? JSON.stringify(value.context) : null)
}

/** Backfill only accounting and identity fields, without loading prompts or image data.
 * @param db - Controller database inside its schema migration transaction.
 */
export function backfillUsage(db: DatabaseSync): void {
  const rows = db.prepare(`SELECT id,json_object('model',json_extract(body,'$.model'),'runId',json_extract(body,'$.runId'),
    'executionId',json_extract(body,'$.executionId'),'response',json_object('usage',json_extract(body,'$.response.usage')),
    'failed',json_object('gateway',json_object('usage',json_extract(body,'$.failed.gateway.usage')))) accounting
    FROM calls WHERE json_valid(body)`)
  for (const row of rows.iterate()) {
    const value: Record<string, unknown> = JSON.parse(String(row.accounting))
    for (const key of ['model', 'runId', 'executionId']) if (value[key] === null) delete value[key]
    recordUsage(db, String(row.id), value)
  }
}

function summarize(rows: readonly UsageDetail[]): UsageSummary {
  const tokens = Object.fromEntries(metrics.map(metric => [metric, { value: 0, known: 0, unknown: 0 }])) as UsageSummary['tokens']
  let hit = 0, miss = 0
  for (const row of rows) {
    for (const metric of metrics) {
      const value = row.usage[metric], target = tokens[metric]
      if (value === null) target.unknown++
      else { target.value += value; target.known++ }
    }
    if (row.usage.cacheHit !== null && row.usage.cacheMiss !== null) { hit += row.usage.cacheHit; miss += row.usage.cacheMiss }
  }
  return { requests: rows.length, tokens, cacheHitRate: hit + miss ? hit / (hit + miss) : null }
}

function timeline(rows: readonly UsageDetail[], query: UsageQuery, dayStart: number): UsageTimeline {
  const from = query.from || rows.reduce((first, row) => Math.min(first, row.time), dayStart)
  const to = query.to === Number.MAX_SAFE_INTEGER ? rows.reduce((last, row) => Math.max(last, row.time + 1), Date.now()) : query.to
  const duration = Math.max(1, to - from)
  const intervalMs = [60000, 300000, 900000, 3600000, 21600000, 86400000, 604800000]
    .find(value => duration / value <= 96) ?? Math.ceil(duration / 96 / 86400000) * 86400000
  const names = ['chat']
  return { from, to, intervalMs, roles: names.map(role => {
    const matching = rows.filter(row => row.role === role)
    const points: UsagePoint[] = Array.from({ length: Math.max(1, Math.ceil(duration / intervalMs)) }, (_, index) => {
      const time = from + index * intervalMs
      const bucket = matching.filter(row => row.time >= time && row.time < time + intervalMs)
      const sum = (metric: 'output' | 'cacheHit' | 'cacheMiss') => {
        const known = bucket.flatMap(row => row.usage[metric] === null ? [] : [row.usage[metric]])
        return bucket.length && !known.length ? null : known.reduce((total, value) => total + value, 0)
      }
      return { time, requests: bucket.length, output: sum('output'), cacheHit: sum('cacheHit'), cacheMiss: sum('cacheMiss') }
    })
    return { role, points, unknownRequests: matching.filter(row =>
      row.usage.output === null || row.usage.cacheHit === null || row.usage.cacheMiss === null).length }
  }) }
}

/** Query compact usage records without reading private call bodies.
 * @param db - Controller-owned database.
 * @param input - Time, role, model and run filters plus detail pagination.
 * @returns Full-range role totals and one page of credential-free request details.
 */
export function queryUsage(db: DatabaseSync, input: UsageQuery): UsageReport {
  const query = usageQuerySchema.parse(input)
  const rows = db.prepare(`SELECT c.id,c.role,c.ir_id,c.time,c.state,u.* FROM calls c LEFT JOIN call_usage u ON u.call_id=c.id
    WHERE c.time>=? AND c.time<? AND (? IS NULL OR c.role=?) AND (? IS NULL OR u.model=?)
    AND (? IS NULL OR u.run_id=?) AND (? IS NULL OR u.execution_id=?) ORDER BY c.time DESC,c.rowid DESC`)
    .all(query.from, query.to, query.role ?? null, query.role ?? null, query.model ?? null, query.model ?? null,
      query.runId ?? null, query.runId ?? null, query.executionId ?? null, query.executionId ?? null)
  const mapped: UsageDetail[] = rows.map(row => ({ callId: String(row.id), role: String(row.role),
    taskId: row.ir_id === null ? null : String(row.ir_id), time: Number(row.time), state: String(row.state),
    model: row.model === null ? null : String(row.model), runId: row.run_id === null ? null : String(row.run_id),
    executionId: row.execution_id === null ? null : String(row.execution_id),
    usage: { input: row.input === null ? null : Number(row.input), output: row.output === null ? null : Number(row.output),
      total: row.total === null ? null : Number(row.total), cacheHit: row.cache_hit === null ? null : Number(row.cache_hit),
      cacheMiss: row.cache_miss === null ? null : Number(row.cache_miss), reasoning: row.reasoning === null ? null : Number(row.reasoning),
      ...(row.details === null ? { derived: [], invalid: [] } : JSON.parse(String(row.details))) },
    context: row.context === null ? null : JSON.parse(String(row.context)),
  }))
  const runs = new Map<string, UsageDetail[]>()
  for (const row of mapped) if (row.runId !== null) {
    const existing = runs.get(row.runId)
    if (existing) existing.push(row)
    else runs.set(row.runId, [row])
  }
  const localDay = new Date(); localDay.setHours(0, 0, 0, 0)
  return { summary: summarize(mapped), roles: [...new Set(['chat', ...mapped.map(row => row.role)])].map(role =>
    ({ role, summary: summarize(mapped.filter(row => row.role === role)) })),
    runs: [...runs].slice(query.offset, query.offset + query.limit).map(([runId, rows]) =>
      ({ runId, role: rows[0]!.role, model: rows[0]!.model, summary: summarize(rows) })), runTotal: runs.size,
    details: mapped.slice(query.offset, query.offset + query.limit), total: mapped.length,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, dayStart: localDay.getTime(), timeline: timeline(mapped, query, localDay.getTime()) }
}
