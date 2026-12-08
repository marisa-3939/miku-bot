import { schema10Fixture } from './fixtures/schema10.ts'
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Store, SCHEMA_VERSION } from '../../src/store.ts'
import { prepareChatOnlyDatabase, retireEvolution } from '../../src/chat-only-migration.ts'

const disposers: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose() },30000)
function fixture() { const store = new Store(':memory:'); schema10Fixture(store.db); disposers.push(() => store.close()); return store }
function call(store: Store, id: string, role: string, task: string | null, evidence: object) {
  store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run(id, role, task, 1, 'completed', '{}')
  store.finishCall(id, 'completed', evidence)
}

it('keeps ordinary and legacy Chat bytes while deleting task-bound Chat evaluations and their execution records', () => {
  const store = fixture()
  const ordinary = randomUUID(), old = randomUUID(), evaluation = randomUUID(), coding = randomUUID()
  const execution = randomUUID(), evaluationExecution = randomUUID(), codingExecution = randomUUID()
  store.db.exec(`CREATE TABLE ir(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL);
    CREATE TABLE approvals(id TEXT PRIMARY KEY,ir_id TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL,hash TEXT NOT NULL,actor TEXT NOT NULL,time INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE releases(id TEXT PRIMARY KEY,state TEXT NOT NULL,body TEXT NOT NULL);`)
  store.db.prepare('INSERT INTO ir VALUES(?,?,?,?)').run('IR-case', 1, 'failed', '{}')
  store.db.prepare('INSERT INTO releases VALUES(?,?,?)').run('stable', 'stable', '{}')
  store.setMeta('role.run.' + ordinary, { id: ordinary, role: 'chat', task: null, executionId: execution })
  store.setMeta('opencode.run.' + old, { id: old, role: 'chat', task: null })
  store.setMeta('role.run.' + evaluation, { id: evaluation, role: 'chat', task: { id: 'IR-case' }, executionId: evaluationExecution })
  store.setMeta('role.run.' + coding, { id: coding, role: 'coding', task: { id: 'IR-case' }, executionId: codingExecution })
  store.setMeta('role.session-event.' + execution + '.0', { text: 'ordinary request evidence' })
  store.setMeta('role.session-event.' + evaluationExecution + '.0', { text: 'evaluation evidence' })
  store.setMeta('opencode.container.' + old, { closed: true })
  store.setMeta('supervisor.job', { runId: coding })
  store.setMeta('currentRelease', 'stable')
  store.setMeta('unknown.deployment', { oldLocation: 'unknown data retained' })
  store.setMeta('role.shared-observation', { retained: ordinary, removed: coding })
  call(store, 'ordinary', 'chat', null, { runId: ordinary, executionId: execution, request: { text: 'keep all' }, response: { usage: { total_tokens: 12 } } })
  call(store, 'legacy', 'chat', null, { runId: old, request: { text: 'legacy history' } })
  call(store, 'evaluation', 'chat', 'IR-case', { runId: evaluation, executionId: evaluationExecution })
  call(store, 'coding', 'coding', 'IR-case', { runId: coding, executionId: codingExecution })
  store.append({ id: 'user', conversation: 'internal:companion', selfId: 'bot', sender: 'user', name: 'User', time: 1, direction: 'in', segments: [{ type: 'text', data: { text: 'ordinary retained' } }] })
  store.append({ id: 'case', conversation: 'evaluation:IR-case:1:0:baseline', selfId: 'evaluation', sender: 'user', name: 'User', time: 1, direction: 'in', segments: [{ type: 'text', data: { text: 'evaluation removed' } }] })
  store.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?)').run('attachment', 'internal:companion', '/private/image', 'image.png', 'image/png', 4, null)
  store.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?)').run('evaluation-file', 'evaluation:IR-case:1:0:baseline', '/private/test', 'test.txt', 'text/plain', 1, null)
  store.audit('supervisor_complete', { result: 'removed' }); store.audit('chat_failed', { error: 'keep' })
  const before = store.db.prepare("SELECT body FROM calls WHERE id='ordinary'").get()?.body
  const report = retireEvolution(store.db)
  expect(report).toMatchObject({ schema: 10, verified: true, removedCalls: 2, removedAudit: 1,
    retainedCallIds: ['legacy', 'ordinary'], removedAttachments: [{ id: 'evaluation-file', path: '/private/test' }] })
  expect(report.retainedRunIds).toEqual([ordinary, old].sort())
  expect(report.retainedExecutionIds).toEqual([execution])
  expect(report.preserved.calls?.count).toBe(2)
  expect(report.unknown).toEqual(expect.arrayContaining([{ kind: 'metadata', key: 'unknown.deployment' }, { kind: 'metadata', key: 'role.shared-observation' }]))
  expect(store.db.prepare("SELECT body FROM calls WHERE id='ordinary'").get()?.body).toBe(before)
  for (const table of ['ir', 'approvals', 'releases'])
    expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)).toBeUndefined()
  expect(store.db.prepare('SELECT count(*) n FROM messages').get()?.n).toBe(1)
  expect(store.getMeta('role.session-event.' + execution + '.0', null)).toEqual({ text: 'ordinary request evidence' })
  expect(store.getMeta('role.session-event.' + evaluationExecution + '.0', null)).toBeNull()
  expect(store.getMeta('opencode.container.' + old, null)).toEqual({ closed: true })
  expect(store.getMeta('currentRelease', null)).toBeNull()
  expect(() => retireEvolution(store.db)).toThrow('already has a retirement receipt')
  expect(() => store.reserveCall('coding')).toThrow('retired')
  expect(() => store.reserveCall('chat', 'IR-case')).toThrow('retired')
})

// WAL backup and Windows filesystem settlement need a bounded I/O deadline, independent of the 5s unit-test default.
it('creates a verified schema-10 clone including WAL commits without changing source bytes or overwriting a target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chat-only-copy-'))
  disposers.push(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }))
  const sourcePath = join(root, 'source.sqlite'), targetPath = join(root, 'target.sqlite')
  const source = new Store(sourcePath, 5000, false)
  disposers.push(() => source.close())
  source.saveSettings({ ...source.settings(), enabled: true })
  const id = source.reserveCall('chat')
  source.finishCall(id, 'completed', { request: { text: 'committed WAL evidence' }, retry: true })
  schema10Fixture(source.db)
  source.db.exec('PRAGMA user_version=9')
  const sourceHash = createHash('sha256').update(await readFile(sourcePath)).digest('hex')
  const result = await prepareChatOnlyDatabase(sourcePath, targetPath)
  expect(result.verified).toBe(true)
  expect(result.retainedCallIds).toEqual([id])
  expect(createHash('sha256').update(await readFile(sourcePath)).digest('hex')).toBe(sourceHash)
  expect(source.db.prepare('PRAGMA user_version').get()?.user_version).toBe(9)
  const target = new Store(targetPath, 5000, false)
  disposers.push(() => target.close())
  expect(target.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
  expect(target.db.prepare('SELECT body FROM calls WHERE id=?').get(id)?.body).toBe(source.db.prepare('SELECT body FROM calls WHERE id=?').get(id)?.body)
  expect(target.callStatistics(0).retries).toBe(1)
  await expect(prepareChatOnlyDatabase(sourcePath, targetPath)).rejects.toThrow('already exists')
},30000)

it('retains earlier execution Sessions when a historical interrupted envelope is absent from accounting identities', () => {
  const store = fixture(), runId = randomUUID(), current = randomUUID(), previous = randomUUID()
  store.setMeta('role.run.' + runId, { id: runId, role: 'chat', task: null, executionId: current })
  store.setMeta('role.session-event.' + previous + '.0', { text: 'earlier ordinary Chat request' })
  call(store, 'interrupted', 'chat', null, { evidence: { runId, executionId: previous, request: { text: 'keep' } } })
  const result = retireEvolution(store.db)
  expect(result.retainedExecutionIds).toEqual([current, previous].sort())
  expect(store.getMeta('role.session-event.' + previous + '.0', null)).toEqual({ text: 'earlier ordinary Chat request' })
})

it('backfills missing legacy accounting on the clone while rejecting older database versions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chat-only-accounting-'))
  disposers.push(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }))
  const sourcePath = join(root, 'source.sqlite'), targetPath = join(root, 'target.sqlite')
  const source = new Store(sourcePath, 5000, false)
  disposers.push(() => source.close())
  const id = source.reserveCall('chat')
  source.finishCall(id, 'completed', { runId: 'historic-run', executionId: 'historic-execution', response: { usage: { total_tokens: 17 } } })
  schema10Fixture(source.db)
  source.db.exec('DROP TABLE call_usage; PRAGMA user_version=9')
  expect((await prepareChatOnlyDatabase(sourcePath, targetPath)).retainedRunIds).toEqual(['historic-run'])
  const target = new Store(targetPath, 5000, false)
  disposers.push(() => target.close())
  expect(target.db.prepare('SELECT total FROM call_usage WHERE call_id=?').get(id)?.total).toBe(17)
  source.db.exec('PRAGMA user_version=8')
  await expect(prepareChatOnlyDatabase(sourcePath, join(root, 'unsupported.sqlite'))).rejects.toThrow('schema 9 or 10')
},30000)

it('reopens completed local-process Chat jobs without replaying unknown or still-open executions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chat-only-recovery-'))
  disposers.push(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }))
  const path = join(root, 'store.sqlite')
  const store = new Store(path, 5000, false)
  for (const [job, closed] of [['closed', true], ['open', false]] as const) {
    const runId = randomUUID(), executionId = randomUUID()
    store.setMeta('role.run.' + runId, { state: 'completed', activeCall: null, executionId })
    store.setMeta('role.process.' + executionId, { closed })
    store.db.prepare('INSERT INTO chat_jobs VALUES(?,?,?,?,?,?)').run(job, 'internal:companion', 0, 'reply', 'running', JSON.stringify({ runId }))
  }
  store.close()
  const recovered = new Store(path)
  disposers.push(() => recovered.close())
  expect(recovered.db.prepare('SELECT id,state FROM chat_jobs ORDER BY id').all()).toEqual([
    { id: 'closed', state: 'ready' }, { id: 'open', state: 'running' },
  ])
})
