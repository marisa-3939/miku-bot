import { buildConversationContext } from '../../src/conversation-context.ts'
import { mkdtemp, rm, writeFile, mkdir, readFile, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { Store, SCHEMA_VERSION } from '../../src/store.ts'
import { AdapterRegistry, InternalAdapterPlugin } from '../../src/adapter-registry.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { companionConfigSchema, internalConversation } from '../../src/companion.ts'
import { ConsoleServer } from '../../src/console-server.ts'
import type { ConsoleRemote } from '../../src/console-types.ts'
import type { ChatGenerator } from '../../src/chat-engine.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { DatabaseSync } from 'node:sqlite'

const cleanup: (() => Promise<void> | void)[] = []
const timeout = 30000
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() }, timeout)
async function fixture(generate: ChatGenerator = async () => ['Isolated reply']) {
  const root = await mkdtemp(join(tmpdir(), 'miku-adapters-'))
  cleanup.push(async () => {
    const child = relative(resolve(tmpdir()), root)
    if (!child.startsWith('miku-adapters-') || child.includes('..') || isAbsolute(child)) throw new Error('Unexpected test directory')
    await rm(root, { recursive: true, force: true })
  })
  const store = new Store(join(root, 'state.sqlite'))
  cleanup.push(() => store.close())
  store.saveSettings({ ...store.settings(), enabled: true, coalesceMs: 0, chatDelivery: { minimumDelayMs: 0, maximumDelayMs: 0 } })
  const files = new AttachmentStore(store, join(root, 'attachments'))
  const registry = new AdapterRegistry(store, [root, join(root, 'attachments'), join(root, 'sessions')])
  registry.register(new InternalAdapterPlugin(store, files, generate, companionConfigSchema.parse({})))
  cleanup.push(() => registry.close())
  await registry.start()
  return { root, store, files, registry }
}
it('isolates identical request IDs, history, attachments, memory and events across main and debug conversations', async () => {
  const f = await fixture()
  const first = f.registry.create('internal', { name: 'First' }), second = f.registry.create('internal', { name: 'Second' })
  const a = f.registry.conversation('internal', first.id), b = f.registry.conversation('internal', second.id)
  const requestId = randomUUID()
  a.send({ requestId, text: 'Private A' }); b.send({ requestId, text: 'Private B' })
  await expect.poll(() => a.history().messages.length, { timeout }).toBe(2)
  await expect.poll(() => b.history().messages.length, { timeout }).toBe(2)
  expect(a.history().messages[0]?.segments[0]?.data.text).toBe('Private A')
  expect(b.history().messages[0]?.segments[0]?.data.text).toBe('Private B')
  expect(f.registry.main?.history().messages).toEqual([])
  await buildConversationContext(f.store, f.files, first.id)
  expect(f.registry.main?.status().memory).toEqual({ history: null, recent: [], gaps: [] })
  const file = await a.upload({ name: 'private.txt', mime: 'text/plain', base64: Buffer.from('secret A').toString('base64') })
  expect(() => b.attachment(file.id)).toThrow('unavailable')
  expect(a.events(0).filter(event => event.kind === 'messages')).toHaveLength(2)
  expect(f.registry.main?.events(0)).toEqual([])
  expect(f.registry.list().map(({ id, enabled, state, capabilities }) => ({ id, enabled, state, capabilities }))).toMatchInlineSnapshot(`
    [
      {
        "capabilities": {
          "attachments": true,
          "audioOutput": true,
          "debugConversations": true,
          "stickerClassification": false,
        },
        "enabled": true,
        "id": "internal",
        "state": "running",
      },
    ]
  `)
}, timeout)
it('persists plugin disablement, cancels queued work and never replays it on re-enable', async () => {
  const f = await fixture()
  f.store.saveSettings({ ...f.store.settings(), coalesceMs: 10000 })
  f.registry.main!.send({ requestId: randomUUID(), text: 'Queued before disable' })
  await f.registry.setEnabled('internal', false)
  expect(f.registry.list()[0]).toMatchObject({ enabled: false, state: 'stopped' })
  expect(() => f.registry.main!.send({ requestId: randomUUID(), text: 'Denied' })).toThrow('disabled')
  expect(f.store.db.prepare('SELECT state FROM tasks').all()).toEqual([{ state: 'cancelled' }])
  await f.registry.setEnabled('internal', true)
  expect(f.registry.main!.history().messages).toHaveLength(1)
  expect(f.registry.main!.busy).toBe(false)
}, timeout)
it('permanently deletes owned content and Session files while retaining provider usage and protecting main data', async () => {
  const f = await fixture()
  const debug = f.registry.create('internal', { name: 'Purge me' })
  const file = await f.registry.conversation('internal', debug.id).upload({ name: 'debug.txt', mime: 'text/plain', base64: Buffer.from('private file').toString('base64') })
  const path = f.files.get(debug.id, file.id).path
  f.store.setMeta('role.local-runtime', 'a'.repeat(64))
  const run = RoleRun.queuedChat(f.store, 2, debug.id)
  const mainRun = RoleRun.queuedChat(f.store, 2, internalConversation)
  const metadata = new SqliteMetadata(f.store.db)
  metadata.write(`role.session-event.${run.snapshot.executionId}.1`, { text: 'private session' })
  metadata.write(`role.session-event.${mainRun.snapshot.executionId}.1`, { text: 'retained main' })
  const sessionRoot = join(f.root, 'sessions'), session = join(sessionRoot, 'owned')
  await mkdir(session, { recursive: true }); await writeFile(join(session, 'v3.jsonl'), 'private session')
  f.store.db.prepare('INSERT INTO conversation_files VALUES(?,?,?,1)').run(session, sessionRoot, debug.id)
  const call = f.store.reserveCall('chat')
  f.store.finishCall(call, 'completed', { retry: true, response: { usage: { prompt_tokens: 23, completion_tokens: 7, total_tokens: 30 } }, request: 'private prompt' })
  f.store.db.prepare('INSERT INTO conversation_calls VALUES(?,?,0)').run(call, debug.id)
  const usage = f.store.db.prepare('SELECT * FROM call_usage WHERE call_id=?').get(call)
  expect(() => f.registry.remove('internal', internalConversation)).toThrow('cannot be deleted')
  f.registry.remove('internal', debug.id)
  await expect.poll(() => f.registry.deletion(debug.id).state, { timeout }).toBe('completed')
  expect(f.registry.remove('internal', debug.id).state).toBe('completed')
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(session, 'v3.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(f.store.db.prepare('SELECT body FROM calls WHERE id=?').get(call)?.body).toBe('{"contentDeleted":true}')
  expect(f.store.db.prepare('SELECT * FROM call_usage WHERE call_id=?').get(call)).toEqual(usage)
  expect(f.store.callStatistics(0).retries).toBe(1)
  expect(f.store.getMeta(`role.session-event.${run.snapshot.executionId}.1`, null)).toBeNull()
  expect(metadata.read(`role.session-event.${mainRun.snapshot.executionId}.1`)).toEqual({ text: 'retained main' })
  expect(() => f.registry.conversation('internal', debug.id)).toThrow('deleted')
}, timeout)
it('contains incomplete file deletion and resumes its persisted operation without exposing the conversation', async () => {
  const f = await fixture()
  const debug = f.registry.create('internal', { name: 'Retry purge' })
  const path = join(f.root, 'blocked')
  await mkdir(path)
  f.store.db.prepare('INSERT INTO conversation_files VALUES(?,?,?,0)').run(path, f.root, debug.id)
  f.registry.remove('internal', debug.id)
  await expect.poll(() => f.registry.deletion(debug.id).state, { timeout }).toBe('failed')
  expect(() => f.registry.conversation('internal', debug.id)).toThrow('deleted')
  await rmdir(path); await writeFile(path, 'owned content')
  f.registry.remove('internal', debug.id)
  await expect.poll(() => f.registry.deletion(debug.id).state, { timeout }).toBe('completed')
}, timeout)
it('cancels only the deleted conversation while another conversation continues', async () => {
  let entered = false
  const f = await fixture(async (conversation, signal) => {
    if (conversation === internalConversation) return ['Main stays available']
    entered = true
    await new Promise<void>((_, reject) => { signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true }) })
    return []
  })
  const debug = f.registry.create('internal', { name: 'Active deletion' })
  f.registry.conversation('internal', debug.id).send({ requestId: randomUUID(), text: 'Active' })
  await expect.poll(() => entered, { timeout }).toBe(true)
  f.registry.main!.send({ requestId: randomUUID(), text: 'Main' })
  f.registry.remove('internal', debug.id)
  await expect.poll(() => f.registry.deletion(debug.id).state, { timeout }).toBe('completed')
  await expect.poll(() => f.registry.main!.history().messages.length, { timeout }).toBe(2)
}, timeout)
it('requires same-origin management writes and resolves scoped routes without changing the legacy main endpoint', async () => {
  const f = await fixture()
  const server = new ConsoleServer({} as ConsoleRemote, new Map(), 1048576, () => f.registry.main, f.registry)
  cleanup.push(() => server.close())
  const origin = `http://127.0.0.1:${await server.start(0)}`
  expect((await fetch(`${origin}/api/adapters/internal/conversations`, { method: 'POST', body: '{}' })).status).toBe(403)
  const created = await fetch(`${origin}/api/adapters/internal/conversations`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{"name":"HTTP"}' })
  const value = await created.json() as { id: string }
  expect(created.status).toBe(201)
  expect((await (await fetch(`${origin}/api/companion/history`)).json() as { messages: unknown[] }).messages).toEqual([])
  const endpoint = `${origin}/api/adapters/internal/conversations/${encodeURIComponent(value.id)}`
  expect((await fetch(endpoint, { method: 'DELETE', headers: { origin: 'http://hostile.invalid', 'content-type': 'application/json' }, body: '{}' })).status).toBe(403)
  expect((await fetch(endpoint, { method: 'DELETE', headers: { origin, 'content-type': 'application/json' }, body: '{}' })).status).toBe(202)
  await expect.poll(() => f.registry.deletion(value.id).state, { timeout }).toBe('completed')
  expect((await fetch(endpoint + '/history')).status).toBe(410)
}, timeout)
it('upgrades schema 10 without rewriting main history or its accepted receipts', async () => {
  const f = await fixture()
  const path = join(f.root, 'schema10.sqlite'), old = new DatabaseSync(path)
  const requestId = randomUUID(), receipt = JSON.stringify({ requestId, messageId: 'existing', acceptedAt: 12 })
  old.exec(`CREATE TABLE companion_conversations(id TEXT PRIMARY KEY,adapter TEXT NOT NULL,body TEXT NOT NULL);
    CREATE TABLE companion_receipts(id TEXT PRIMARY KEY,input_hash TEXT NOT NULL,body TEXT NOT NULL);
    CREATE TABLE companion_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,conversation TEXT NOT NULL,kind TEXT NOT NULL,entity TEXT NOT NULL,state TEXT);
    PRAGMA user_version=10;`)
  old.prepare('INSERT INTO companion_conversations VALUES(?,?,?)').run(internalConversation, 'internal', '{"messages":166,"missingAttachments":0,"importedAt":10}')
  old.prepare('INSERT INTO companion_receipts VALUES(?,?,?)').run(requestId, 'unchanged', receipt)
  old.close()
  const upgraded = new Store(path)
  try {
    expect(upgraded.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
    expect(upgraded.db.prepare('SELECT kind,body FROM companion_conversations').get()).toEqual({ kind: 'main', body: '{"messages":166,"missingAttachments":0,"importedAt":10}' })
    expect(upgraded.db.prepare('SELECT conversation,body FROM companion_receipts').get()).toEqual({ conversation: internalConversation, body: receipt })
  } finally { upgraded.close() }
}, timeout)
it('recovers pending permanent deletion after restart and keeps a disabled plugin disabled', async () => {
  const f = await fixture()
  const debug = f.registry.create('internal', { name: 'Pending at restart' })
  await f.registry.setEnabled('internal', false)
  await f.registry.close()
  f.store.db.prepare("UPDATE companion_conversations SET state='deleting' WHERE id=?").run(debug.id)
  f.store.db.prepare("INSERT INTO conversation_deletions VALUES(?,'internal','pending',NULL,?,NULL)").run(debug.id, Date.now())
  const restarted = new AdapterRegistry(f.store, [f.root])
  restarted.register(new InternalAdapterPlugin(f.store, f.files, async () => { throw new Error('No inference on restart') }, companionConfigSchema.parse({})))
  cleanup.push(() => restarted.close())
  await restarted.start()
  expect(restarted.list()[0]).toMatchObject({ enabled: false, state: 'stopped' })
  await expect.poll(() => restarted.deletion(debug.id).state, { timeout }).toBe('completed')
}, timeout)
