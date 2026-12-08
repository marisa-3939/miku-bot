import { afterEach, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../src/store.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose() })
function fixture() {
  const store = new Store(':memory:')
  cleanup.push(() => store.close())
  return store
}
function diskFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'evolve-call-statistics-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'counts.sqlite')
  const store = new Store(path)
  cleanup.push(() => store.close())
  const writer = new DatabaseSync(path)
  cleanup.push(() => writer.close())
  return { store, writer }
}

it('keeps exact day, role and retry counts while retaining large private trace bytes', () => {
  const store = fixture()
  const start = Date.now() - 1000
  const first = store.reserveCall('chat')
  store.db.prepare('UPDATE calls SET time=? WHERE id=?').run(start - 1, first)
  const trace = JSON.stringify({ retry: true, request: { content: 'private-trace'.repeat(100000) } })
  store.db.prepare('UPDATE calls SET body=? WHERE id=?').run(trace, first)
  const second = 'legacy-supervisor'
  store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run(second, 'supervisor', null, Date.now(), 'failed', '{}')
  store.finishCall(second, 'failed', { retry: false })
  expect(store.callStatistics(start)).toEqual({ total: 2, today: 1, retries: 1, roles: { chat: 1, supervisor: 1 } })
  const detached = store.callStatistics(start)
  detached.roles.chat = 99
  expect(store.callStatistics(start).roles.chat).toBe(1)
  store.reserveCall('chat')
  expect(store.callStatistics(start)).toEqual({ total: 3, today: 2, retries: 1, roles: { chat: 2, supervisor: 1 } })
  store.finishCall(second, 'failed', { retry: true })
  expect(store.callStatistics(start).retries).toBe(2)
  expect(store.callStatistics(start + 86400000).today).toBe(0)
  expect(store.db.prepare('SELECT body FROM calls WHERE id=?').get(first)?.body).toBe(trace)
})

it('neither reuses pretransaction values nor publishes uncommitted statistics after rollback', () => {
  const store = fixture()
  const id = store.reserveCall('chat')
  expect(store.callStatistics(0).retries).toBe(0)
  expect(() => store.transaction(() => {
    store.finishCall(id, 'failed', { retry: true })
    expect(store.callStatistics(0).retries).toBe(1)
    throw new Error('rollback fixture')
  })).toThrow('rollback fixture')
  expect(store.callStatistics(0).retries).toBe(0)
  store.transaction(() => {
    store.finishCall(id, 'failed', { retry: true })
    expect(store.callStatistics(0).retries).toBe(1)
  })
  expect(store.callStatistics(0).retries).toBe(1)
})

it('observes commits from another SQLite connection instead of serving stale cached counts', () => {
  const { store, writer } = diskFixture()
  const id = store.reserveCall('chat')
  expect(store.callStatistics(0).retries).toBe(0)
  writer.prepare('UPDATE calls SET body=? WHERE id=?').run(JSON.stringify({ retry: true }), id)
  expect(store.callStatistics(0).retries).toBe(1)
  writer.prepare('UPDATE calls SET body=? WHERE id=?').run(JSON.stringify({ retry: false }), id)
  store.finishCall(id, 'completed', { retry: true })
  expect(store.callStatistics(0).retries).toBe(1)
})

it('keeps cached call counts across unrelated metadata writes but refreshes direct call updates and deletes', () => {
  const store = fixture(), id = store.reserveCall('chat')
  store.finishCall(id, 'completed', { retry: true })
  let bodyReads = 0
  store.db.function('json_type', (_value, _path) => { bodyReads++; return 'true' })
  expect(store.callStatistics(0).retries).toBe(1)
  expect(bodyReads).toBe(0)
  store.finishCall(id, 'failed', { retry: true })
  const afterWrite = bodyReads
  expect(afterWrite).toBe(0)
  expect(store.callStatistics(0).retries).toBe(1)
  expect(bodyReads).toBe(afterWrite)
  store.setMeta('directory-observation', { listed: true })
  store.audit('directory_observed', { time: 1 })
  expect(store.callStatistics(0).retries).toBe(1)
  expect(bodyReads).toBe(afterWrite)
  store.db.prepare('UPDATE calls SET state=? WHERE id=?').run('failed', id)
  expect(store.callStatistics(0).retries).toBe(1)
  expect(bodyReads).toBe(afterWrite)
  store.db.prepare('DELETE FROM calls WHERE id=?').run(id)
  expect(store.callStatistics(0).total).toBe(0)
})

it('refreshes the retry total when an external commit lands between the cache check and read snapshot', () => {
  const { store, writer } = diskFixture(), id = store.reserveCall('chat')
  store.finishCall(id, 'completed', { retry: false })
  expect(store.callStatistics(0).retries).toBe(0)
  store.db.prepare('UPDATE calls SET state=? WHERE id=?').run('failed', id)
  const prepare = store.db.prepare.bind(store.db)
  let changed = false
  const intercept = vi.spyOn(store.db, 'prepare').mockImplementation(sql => {
    if (!changed && sql.startsWith('SELECT count(*) total,')) {
      changed = true
      writer.prepare('UPDATE calls SET body=? WHERE id=?').run(JSON.stringify({ retry: true }), id)
    }
    return prepare(sql)
  })
  try {
    expect(store.callStatistics(0).retries).toBe(1)
    expect(changed).toBe(true)
    expect(store.callStatistics(0).retries).toBe(1)
  } finally { intercept.mockRestore() }
})

it('keeps totals and role counts in one read snapshot when an external writer commits during aggregation', () => {
  const { store, writer } = diskFixture()
  store.reserveCall('chat')
  let inserted = false
  const prepare = store.db.prepare.bind(store.db)
  const intercept = vi.spyOn(store.db, 'prepare').mockImplementation(sql => {
    if (!inserted && sql.startsWith('SELECT role,count(*)')) {
      inserted = true
      writer.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run('concurrent-call', 'supervisor', null, 1, 'failed', '{}')
    }
    return prepare(sql)
  })
  cleanup.push(() => intercept.mockRestore())
  expect(store.callStatistics(0)).toEqual({ total: 1, today: 1, retries: 0, roles: { chat: 1 } })
  expect(inserted).toBe(true)
  expect(store.callStatistics(0)).toEqual({ total: 2, today: 2, retries: 0, roles: { chat: 1, supervisor: 1 } })
})

it('reports empty counts and counts only JSON boolean retry markers', () => {
  const store = fixture()
  expect(store.callStatistics(0)).toEqual({ total: 0, today: 0, retries: 0, roles: {} })
  for (const retry of [true, false, 1, 'true', null]) {
    const id = store.reserveCall('chat')
    store.finishCall(id, 'failed', { retry })
  }
  expect(store.callStatistics(0)).toEqual({ total: 5, today: 5, retries: 1, roles: { chat: 5 } })
})
