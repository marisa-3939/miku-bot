import { schema10Fixture } from './fixtures/schema10.ts'
import { afterEach, expect, it } from 'vitest'
import { Store } from '../../src/store.ts'
import { normalizeUsage, queryUsage, usageQuerySchema } from '../../src/model-usage.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const stores: Store[] = []
const roots: string[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() { const store = new Store(':memory:'); stores.push(store); return store }

it('distinguishes reported zero, missing and invalid fields without adding reasoning to output', () => {
  expect(normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 75,
    completion_tokens_details: { reasoning_tokens: 10 } })).toEqual({ input: 100, output: 20, total: 120,
    cacheHit: 75, cacheMiss: 25, reasoning: 10, derived: ['total', 'cacheMiss'], invalid: [] })
  expect(normalizeUsage({ prompt_tokens: 0, completion_tokens: -1 })).toMatchObject({ input: 0, output: null,
    total: null, cacheHit: null, cacheMiss: null, invalid: ['output'] })
  expect(normalizeUsage({ prompt_tokens: 2, prompt_cache_hit_tokens: 3 })).toMatchObject({ cacheHit: null, cacheMiss: null })
})

it('counts retries and failed usage once per call and preserves unknown-request coverage', () => {
  const store = fixture(), first = store.reserveCall('chat')
  const evidence = { model: 'deepseek-flash', runId: 'run-1', executionId: 'exec-1', response: { usage: {
    prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 } } }
  store.finishCall(first, 'completed', evidence)
  store.finishCall(first, 'completed', evidence)
  const failed = store.reserveCall('chat')
  store.finishCall(failed, 'failed', { model: 'deepseek-flash', runId: 'run-1', executionId: 'exec-2', retry: true,
    failed: { gateway: { usage: { prompt_tokens: 10, completion_tokens: 0, prompt_cache_hit_tokens: 0 } } } })
  store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run('historical-supervisor', 'supervisor', null, 1, 'failed', '{}')
  const report = queryUsage(store.db, usageQuerySchema.parse({ limit: 1 }))
  expect(report.total).toBe(3)
  expect(report.details).toHaveLength(1)
  expect(report.summary.tokens.total).toEqual({ value: 130, known: 2, unknown: 1 })
  expect(report.summary.cacheHitRate).toBe(80 / 110)
  const filtered = queryUsage(store.db, usageQuerySchema.parse({ runId: 'run-1' }))
  expect(filtered.total).toBe(2)
  expect(filtered.roles[0]?.role).toBe('chat')
})

it('rolls usage back with request evidence and filters local reporting ranges', () => {
  const store = fixture(), id = store.reserveCall('chat')
  expect(() => store.transaction(() => {
    store.finishCall(id, 'completed', { response: { usage: { total_tokens: 999 } } })
    throw new Error('rollback')
  })).toThrow('rollback')
  expect(queryUsage(store.db, usageQuerySchema.parse({})).summary.tokens.total).toEqual({ value: 0, known: 0, unknown: 1 })
  expect(queryUsage(store.db, usageQuerySchema.parse({ from: Date.now() + 1000 })).total).toBe(0)
})

it('reports retained historical roles without granting new evolution execution', () => {
  const store = fixture()
  const historicalRoles = ['chat', 'supervisor', 'planning', 'test', 'coding', 'judge', 'review']
  for (const role of historicalRoles) {
    const id = `historical-${role}`
    store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run(id, role, role === 'chat' ? null : 'historical-task', 1, 'completed', '{}')
    store.finishCall(id, 'completed', { runId: `run-${role}`, executionId: `execution-${role}`,
      response: { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } })
  }
  const result = queryUsage(store.db, usageQuerySchema.parse({}))
  expect(Object.fromEntries(result.roles.map(row => [row.role, row.summary.tokens.total.value])))
    .toEqual(Object.fromEntries(historicalRoles.map(role => [role, 12])))
  expect(result.runs).toHaveLength(7)
  expect(result.summary.tokens.total.value).toBe(84)
  expect(() => store.reserveCall('planning', 'historical-task')).toThrow('retired')
})

it('backfills retry markers once from schema 9 without rewriting historical request bodies', () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-migration-')); roots.push(root)
  const path = join(root, 'controller.sqlite'), original = new Store(path)
  const id = original.reserveCall('chat')
  original.finishCall(id, 'completed', { model: 'fixture-model', runId: 'fixture-run', retry: true, response: { usage: { total_tokens: 123 } },
    request: { messages: [{ role: 'user', content: 'Retained private evidence' }] } })
  const before = original.db.prepare('SELECT body FROM calls WHERE id=?').get(id)?.body
  schema10Fixture(original.db)
  original.db.exec('DELETE FROM call_retry; PRAGMA user_version=9')
  original.close()
  const upgraded = new Store(path); stores.push(upgraded)
  expect(upgraded.db.prepare('SELECT body FROM calls WHERE id=?').get(id)?.body).toBe(before)
  const usage = queryUsage(upgraded.db, usageQuerySchema.parse({}))
  expect(usage.summary.tokens.total).toEqual({ value: 123, known: 1, unknown: 0 })
  expect(usage.summary.tokens.input).toEqual({ value: 0, known: 0, unknown: 1 })
  expect(upgraded.callStatistics(0).retries).toBe(1)
  upgraded.db.function('json_type', () => { throw new Error('Settled request body must not be scanned') })
  expect(upgraded.callStatistics(0).retries).toBe(1)
})

it('aligns every role on one time range and keeps unknown-token buckets distinct from idle buckets', () => {
  const store = fixture(), from = 1700000000000, to = from + 3600000
  for (const [index, time] of [from, from + 600000, to].entries()) {
    const id = store.reserveCall('chat')
    store.db.prepare('UPDATE calls SET time=? WHERE id=?').run(time, id)
    if (index === 0) store.finishCall(id, 'completed', { response: { usage: { completion_tokens: 20,
      prompt_tokens: 100, prompt_cache_hit_tokens: 75, prompt_cache_miss_tokens: 25 } } })
  }
  const report = queryUsage(store.db, usageQuerySchema.parse({ from, to }))
  const chat = report.timeline.roles.find(row => row.role === 'chat')!
  expect(report.timeline).toMatchObject({ from, to })
  expect(chat.points.reduce((sum, point) => sum + point.requests, 0)).toBe(2)
  expect(chat.points.find(point => point.requests && point.output === null)).toBeDefined()
  expect(chat.points.find(point => !point.requests)).toMatchObject({ output: 0, cacheHit: 0, cacheMiss: 0 })
  expect(chat.unknownRequests).toBe(1)
  expect(report.timeline.roles.every(role => role.points.map(point => point.time).join() === chat.points.map(point => point.time).join())).toBe(true)
})
