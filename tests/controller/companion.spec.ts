import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { ConsoleServer } from '../../src/console-server.ts'
import type { ConsoleRemote } from '../../src/console-types.ts'
import { Store } from '../../src/store.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { Companion, companionConfigSchema, internalConversation } from '../../src/companion.ts'
import { buildConversationContext } from '../../src/conversation-context.ts'
import { chatDeliverySchema } from '../../src/chat-delivery.ts'
import type { ChatGenerator } from '../../src/chat-engine.ts'

const disposers: (() => void | Promise<void>)[] = []
const resourceTimeoutMs = 30000
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose() }, resourceTimeoutMs)
async function fixture(generate: ChatGenerator = async () => ['First', 'Second']) {
  const root = await mkdtemp(join(tmpdir(), 'companion-test-'))
  disposers.push(async () => {
    const target = relative(resolve(tmpdir()), root)
    if (!target.startsWith('companion-test-') || target.includes('..') || isAbsolute(target)) throw new Error('Unexpected cleanup target')
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'controller.sqlite'), store = new Store(path)
  disposers.push(() => store.close())
  store.saveSettings({ ...store.settings(), enabled: true, coalesceMs: 0,
    chatDelivery: { minimumDelayMs: 0, maximumDelayMs: 0 } })
  const attachments = new AttachmentStore(store, join(root, 'attachments'))
  const companion = new Companion(store, attachments, generate, companionConfigSchema.parse({}))
  disposers.push(() => companion.close())
  await companion.initialize()
  return { root, path, store, companion, attachments }
}
it('accepts repeated input once, commits local replies without a browser and publishes durable ordered notifications', async () => {
  let calls = 0
  const f = await fixture(async () => { calls++; return ['Hello', 'Again'] })
  const input = { requestId: randomUUID(), text: 'Hello' }
  const first = f.companion.send(input)
  expect(f.companion.send(input)).toEqual(first)
  expect(() => f.companion.send({ ...input, text: 'Changed' })).toThrow('different input')
  await expect.poll(() => f.companion.history().messages.length, { timeout: resourceTimeoutMs }).toBe(3)
  expect(calls).toBe(1)
  expect(f.companion.history().messages.map(message => [message.direction, message.segments[0]?.data.text])).toEqual([
    ['in','Hello'], ['out','Hello'], ['out','Again'],
  ])
  const events = f.companion.events(0)
  expect(events.filter(event => event.kind === 'messages')).toHaveLength(3)
  const cursor = Number(events.at(-1)?.seq)
  expect(f.companion.events(cursor)).toEqual([])
  const result = f.companion.status()
  expect({ adapter: result.adapter, qqPaused: result.qqPaused,
    messages: f.companion.history().messages.map(message => message.direction) }).toMatchInlineSnapshot(`
    {
      "adapter": "internal",
      "messages": [
        "in",
        "out",
        "out",
      ],
      "qqPaused": true,
    }
  `)
}, resourceTimeoutMs)
it('imports the full visible source window and remaps files, references and participants without scheduling replies', async () => {
  const f = await fixture()
  f.store.db.prepare('DELETE FROM companion_conversations').run()
  const source = '100:private:200'
  f.store.saveSettings({ ...f.store.settings(), chatContext: { retainedMessages: 2, refreshAtMessages: 4 } })
  const attachment = await f.attachments.put(source, 'notes.txt', 'text/plain', Buffer.from('Source document'))
  for (let index = 0; index < 5; index++) f.store.append({ id: String(index), conversation: source, selfId: '100', sender: '200',
    name: 'Owner', direction: index === 4 ? 'out' : 'in', time: index, segments: [{ type: 'text', data: { text: String(index) } },
      ...(index === 2 ? [{ type: 'file', data: { attachmentId: attachment.id, name: 'notes.txt' } }] : []),
      ...(index === 3 ? [{ type: 'image', data: { attachmentId: randomUUID(), name: 'missing.png' } }, { type: 'reply', data: { id: '2' } }] : [])] })
  const rows = f.store.db.prepare('SELECT seq,body FROM messages WHERE conversation=? AND id IN (?,?,?) ORDER BY seq').all(source, '1','2','3')
  f.store.db.prepare('INSERT INTO chat_windows VALUES(?,?,?,?)').run(source, 1, 'source', Number(rows.at(-1)?.seq))
  for (const row of rows) f.store.db.prepare('INSERT INTO chat_projections VALUES(?,?,?,?,?)').run(source, 1, Number(row.seq), String(row.body), '{}')
  const before = f.store.db.prepare('SELECT * FROM messages WHERE conversation=? ORDER BY seq').all(source)
  const companion = new Companion(f.store, f.attachments, async () => { throw new Error('Import must not generate') },
    companionConfigSchema.parse({ importConversation: source }))
  disposers.push(() => companion.close())
  expect(await companion.initialize()).toEqual({ messages: 4, missingAttachments: 1 })
  expect(await companion.initialize()).toEqual({ messages: 4, missingAttachments: 1 })
  const history = companion.history().messages
  expect(history.map(message => message.id)).toEqual(['import:1','import:2','import:3','import:4'])
  expect(history[2]?.segments.find(segment => segment.type === 'reply')?.data.id).toBe('import:2')
  const copied = String(history[1]?.segments.find(segment => segment.type === 'file')?.data.attachmentId)
  expect(copied).not.toBe(attachment.id)
  expect((await companion.download(copied)).bytes.toString()).toBe('Source document')
  expect(() => companion.attachment(attachment.id)).toThrow('unavailable in this conversation')
  expect(f.store.db.prepare('SELECT * FROM messages WHERE conversation=? ORDER BY seq').all(source)).toEqual(before)
  expect(f.store.db.prepare('SELECT count(*) n FROM tasks WHERE conversation=?').get(internalConversation)?.n).toBe(0)
  await buildConversationContext(f.store, f.attachments, internalConversation)
  expect(f.store.visibleContext(internalConversation)).toHaveLength(4)
}, resourceTimeoutMs)
it('queues arrivals behind the active batch and cancellation does not delete accepted history', async () => {
  let calls = 0
  const f = await fixture(async (_conversation, signal) => {
    calls++
    if (calls === 1) await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    return ['Later reply']
  })
  f.companion.send({ requestId: randomUUID(), text: 'First input' })
  await expect.poll(() => calls, { timeout: resourceTimeoutMs }).toBe(1)
  f.companion.send({ requestId: randomUUID(), text: 'Later input' })
  await f.companion.cancel()
  await expect.poll(() => f.companion.history().messages.length, { timeout: resourceTimeoutMs }).toBe(3)
  expect(f.companion.history().messages.map(message => message.segments[0]?.data.text)).toEqual(['First input','Later input','Later reply'])
  expect(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE state='cancelled'").get()?.n).toBe(1)
}, resourceTimeoutMs)
it('resumes a durable local batch once after reopening the database', async () => {
  const f = await fixture()
  const id = 'local-delivery', body = chatDeliverySchema.parse({ ids: [id], target: 'internal:owner', type: 'internal', mention: false,
    version: null, minimumDelayMs: 0, maximumDelayMs: 0,
    items: [{ text: 'Already sent', state: 'sent', nextAt: null, messageId: 'original' },
      { text: 'Remaining', state: 'pending', nextAt: null, messageId: null }] })
  f.store.db.prepare('INSERT INTO tasks(id,conversation,state,selected,body) VALUES(?,?,?,?,?)').run(id, internalConversation, 'delivering', 1, '{}')
  f.store.db.prepare('INSERT INTO chat_deliveries VALUES(?,?,?,?,?)').run(id, internalConversation, 0, 'waiting', JSON.stringify(body))
  // A separate reopened owner exercises real recovery rather than reusing process-local state.
  await f.companion.close()
  const reopened = new Store(f.path), media = new AttachmentStore(reopened, join(f.root, 'attachments'))
  disposers.push(() => reopened.close())
  const companion = new Companion(reopened, media, async () => { throw new Error('Must resume delivery') }, companionConfigSchema.parse({}))
  disposers.push(() => companion.close())
  await companion.initialize(); companion.resume()
  await expect.poll(() => companion.history().messages.length, { timeout: resourceTimeoutMs }).toBe(1)
  companion.resume()
  expect(companion.history().messages.map(message => message.segments[0]?.data.text)).toEqual(['Remaining'])
}, resourceTimeoutMs)
it('rejects forged uploads, audio, path names, arbitrary conversations and foreign attachment handles', async () => {
  const f = await fixture()
  await expect(f.companion.upload({ name: 'fake.png', mime: 'image/png', base64: Buffer.from('not png').toString('base64') })).rejects.toThrow('supported image')
  await expect(f.companion.upload({ name: 'voice.wav', mime: 'audio/wav', base64: 'YQ==' })).rejects.toThrow('audio')
  await expect(f.companion.upload({ name: '../file.txt', mime: 'text/plain', base64: 'YQ==' })).rejects.toThrow('without a path')
  expect(() => f.companion.send({ requestId: randomUUID(), text: 'Hi', conversation: 'foreign' })).toThrow()
  expect(() => f.companion.send({ requestId: randomUUID(), text: 'Hi', attachments: [randomUUID()] })).toThrow('unavailable')
  expect((await f.companion.upload({ name: 'file.txt', mime: 'text/plain', base64: 'YQ==' })).name).toBe('file.txt')
}, resourceTimeoutMs)

it('serves both panels, enforces same-origin input and catches up SSE from a durable cursor', async () => {
  const f = await fixture()
  const remote: ConsoleRemote = { layerMonitor: vi.fn(), chatSettings: vi.fn(), saveChatSettings: vi.fn(), saveModelSettings: vi.fn(), calls: vi.fn(), call: vi.fn(), modelSettings: vi.fn(), modelPresets: vi.fn(), conversations: vi.fn(), history: vi.fn(), conversationContext: vi.fn(), attachment: vi.fn(), context: vi.fn(), image: vi.fn(), feedback: vi.fn(),
    usage: vi.fn(), apiChannel: vi.fn(), apiModels: vi.fn(), apiRefresh: vi.fn(), apiRemove: vi.fn() }
  const server = new ConsoleServer(remote, new Map([['/old', { bytes: Buffer.from('old'), mime: 'text/html' }],
    ['/dashboard', { bytes: Buffer.from('dashboard'), mime: 'text/html' }]]), 1048576, () => f.companion)
  disposers.push(() => server.close())
  const origin = `http://127.0.0.1:${await server.start(0)}`
  const root = await fetch(origin, { redirect: 'manual' })
  expect(root.status).toBe(302); expect(root.headers.get('location')).toBe('/dashboard')
  expect((await fetch(`${origin}/old`)).status).toBe(404)
  expect(await (await fetch(`${origin}/dashboard`)).text()).toBe('dashboard')
  const input = { requestId: randomUUID(), text: 'HTTP input' }
  const send = (requestOrigin: string) => fetch(`${origin}/api/companion/send`, { method: 'POST',
    headers: { origin: requestOrigin, 'content-type': 'application/json' }, body: JSON.stringify(input) })
  expect((await send('http://foreign.example')).status).toBe(403)
  const accepted = await send(origin), repeated = await send(origin)
  expect(accepted.status).toBe(200); expect(await repeated.json()).toEqual(await accepted.json())
  await expect.poll(() => f.companion.history().messages.length, { timeout: resourceTimeoutMs }).toBe(3)
  const cursor = f.companion.status().cursor
  const stream = await fetch(`${origin}/api/companion/events`, { headers: { 'Last-Event-ID': String(cursor) } })
  expect(stream.headers.get('content-type')).toContain('text/event-stream')
  const reader = stream.body!.getReader(), first = new TextDecoder().decode((await reader.read()).value)
  expect(first).toContain('event: status'); expect(first).not.toContain('event: change')
  await reader.cancel()
  expect((await fetch(`${origin}/api/companion/status`, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
  expect((await fetch(`${origin}/api/companion/attachment?id=${randomUUID()}`)).status).toBe(403)
}, resourceTimeoutMs)

it('drains in-flight uploads before closing and refuses later admission', async () => {
  const f = await fixture()
  const upload = f.companion.upload({ name: 'pending.txt', mime: 'text/plain', base64: Buffer.from('pending file').toString('base64') })
  await f.companion.close()
  await expect(upload).resolves.toMatchObject({ name: 'pending.txt' })
  expect(f.store.db.prepare('SELECT count(*) n FROM attachments WHERE conversation=?').get(internalConversation)?.n).toBe(1)
  expect(() => f.companion.send({ requestId: randomUUID(), text: 'after close' })).toThrow('stopping')
  await expect(f.companion.upload({ name: 'late.txt', mime: 'text/plain', base64: 'YQ==' })).rejects.toThrow('stopping')
}, resourceTimeoutMs)
