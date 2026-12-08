/** Cache identity, frozen occurrences and independent model input through real controller storage. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../src/store.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { StickerCache, StickerRuntime, comparableText, hashDistance } from '../../src/stickers.ts'
import type { ImageFeatureProvider } from '../../src/sticker-types.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { buildConversationContext } from '../../src/conversation-context.ts'
import type { RoleDispatcher } from '../../src/role-dispatcher.ts'

const dispose: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of dispose.splice(0).reverse()) await close() })
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')
const description = { description: '黄色笑脸，微笑', visibleText: '今天开心', uncertainty: '' }
const features = (text = '今天开心', phash64 = '0'.repeat(16), phash256 = '0'.repeat(64), confidence = 0.99) => ({
  version: 'test-v1', phash64, phash256, ocr: { detected: text ? 1 : 0, blocks: text ? [{ text, confidence }] : [] },
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'stickers-')), store = new Store(':memory:')
  const settings = store.settings(); settings.enabled = true; store.saveSettings(settings)
  const attachments = new AttachmentStore(store, root), metadata = new SqliteMetadata(store.db)
  const provider = { imageFeatures: vi.fn<ImageFeatureProvider['imageFeatures']>(async () => features()) }
  const cache = new StickerCache(store, provider)
  const identities = new MemoryIdentities(store)
  for (const [conversation, namespace] of [['a', 'main'], ['b', 'main'], ['debug', 'debug:debug']])
    identities.register({ conversation: conversation!, namespace: namespace!, platform: 'internal', kind: 'private', peer: 'owner', adapter: 'internal' })
  const runtimes: StickerRuntime[] = []
  dispose.push(async () => { for (const runtime of runtimes) await runtime.close(); store.close(); await rm(root, { recursive: true, force: true }) })
  const put = async (conversation: string, id: string, bytes = png, animated = false, mediaKind = 'sticker') => {
    const attachment = await attachments.put(conversation, 'face.png', 'image/png', bytes)
    return cache.prepare(conversation, id, 0, { type: 'image', data: { attachmentId: attachment.id, previewId: attachment.id,
      name: 'face.png', mime: 'image/png', mediaKind, animated, status: 'ready' } }, bytes, new AbortController().signal)
  }
  const append = (conversation: string, id: string, segment: Awaited<ReturnType<typeof put>>) => store.append({ conversation, id, sender: 'owner',
    selfId: 'bot', direction: 'in', time: 1, name: 'User', segments: [segment] })
  const complete = (id: string) => store.db.prepare("UPDATE sticker_entries SET state='completed',body=json_set(body,'$.result',json(?)) WHERE id=?")
    .run(JSON.stringify(description), id)
  const runtime = (execute: RoleDispatcher['execute']) => {
    const result = new StickerRuntime(store, metadata, attachments, { execute }, () => true); runtimes.push(result); return result
  }
  return { store, attachments, provider, cache, put, append, complete, runtime }
}

it('reuses exact bytes without another feature call and preserves the original occurrence across refresh and restart reads', async () => {
  const f = await fixture(), first = await f.put('a', '1'); f.append('a', '1', first)
  expect(first.data.stickerProjection).toBe('image')
  const original = await buildConversationContext(f.store, f.attachments, 'a')
  f.complete(String(first.data.stickerId)); f.provider.imageFeatures.mockClear()
  const next = await f.put('a', '2'); f.append('a', '2', next)
  expect(next.data.stickerProjection).toBe('description')
  expect(f.provider.imageFeatures).not.toHaveBeenCalled()
  const updated = await buildConversationContext(f.store, f.attachments, 'a')
  expect(updated.filter(m => Array.isArray(m.content))).toHaveLength(1)
  expect(updated.find(m => Array.isArray(m.content))).toEqual(original.find(m => Array.isArray(m.content)))
  expect(JSON.stringify(updated)).toContain('表情包，已转换为文字描述')
  expect(await f.put('a', '1')).toEqual(first)
  const config = f.store.settings(); config.chatContext.retainedMessages = 127; f.store.saveSettings(config)
  expect((await buildConversationContext(f.store, f.attachments, 'a')).filter(m => Array.isArray(m.content))).toHaveLength(1)
  expect(() => f.attachments.get('b', String(next.data.attachmentId))).toThrow('unavailable')
})

it('coalesces concurrent first arrivals, shares production descriptions and isolates debug namespaces', async () => {
  const f = await fixture()
  const [a, b] = await Promise.all([f.put('a', '1'), f.put('b', '1')])
  expect(a.data.stickerId).toBe(b.data.stickerId)
  expect(f.store.db.prepare('SELECT count(*) n FROM sticker_entries').get()?.n).toBe(1)
  f.complete(String(a.data.stickerId))
  expect((await f.put('b', '2')).data.stickerProjection).toBe('description')
  expect((await f.put('debug', '1')).data.stickerId).not.toBe(a.data.stickerId)
})

it('serves a known SHA while unrelated OCR in the shared namespace is still blocked', async () => {
  const f = await fixture(), first = await f.put('a', '1'); f.complete(String(first.data.stickerId))
  let entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  f.provider.imageFeatures.mockImplementation(async () => { entered(); await gate; return features() })
  const cold = f.put('b', 'cold', Buffer.concat([png, Buffer.from('new image')]))
  await started
  let hit: Awaited<ReturnType<typeof f.put>> | undefined
  const warm = f.put('a', '2').then(result => { hit = result })
  try { await vi.waitFor(() => { expect(hit?.data.stickerProjection).toBe('description') }, { timeout: 5000 }) }
  finally { release(); await Promise.all([cold, warm]) }
}, 15000)

it('verifies text on coarse matches and also accepts a fine match missed by the coarse hash', async () => {
  const f = await fixture(), first = await f.put('a', '1'); f.complete(String(first.data.stickerId))
  f.provider.imageFeatures.mockImplementation(async () => features('今天开心', 'f'.repeat(16)))
  const resized = await f.put('a', '2', Buffer.concat([png, Buffer.from('resized')]))
  expect(resized.data.stickerId).toBe(first.data.stickerId)
  expect(resized.data.stickerMatch).toBe('phash256+ocr')
  f.provider.imageFeatures.mockImplementation(async () => features('今天不开心'))
  const changed = await f.put('a', '3', Buffer.concat([png, Buffer.from('changed-text')]))
  expect(changed.data.stickerId).not.toBe(first.data.stickerId)
  expect(changed.data.stickerProjection).toBe('image')
})

it('rejects uncertain OCR, preserves punctuation and refuses ambiguous representatives', async () => {
  expect(comparableText(features('Hello！'), 0.9)).toBe('Hello！')
  expect(comparableText(features('Hello!', undefined, undefined, 0.5), 0.9)).toBeNull()
  expect(comparableText({ ...features(''), ocr: { detected: 1, blocks: [] } }, 0.9)).toBeNull()
  expect(hashDistance('ffffffffffffffff', '0000000000000000')).toBe(64)
  expect(hashDistance('f'.repeat(64), '0'.repeat(64))).toBe(256)
  const f = await fixture(), first = await f.put('a', '1')
  f.provider.imageFeatures.mockImplementation(async () => features('今天开心', undefined, undefined, 0.5))
  const uncertain = await f.put('a', '2', Buffer.concat([png, Buffer.from('uncertain')]))
  expect(uncertain.data.stickerId).not.toBe(first.data.stickerId)
  f.store.db.prepare('UPDATE sticker_fingerprints SET body=?').run(JSON.stringify(features()))
  f.provider.imageFeatures.mockImplementation(async () => features())
  expect((await f.put('a', '3', Buffer.concat([png, Buffer.from('ambiguous')]))).data.stickerMatch).toBe('new')
})

it('keeps ordinary pictures out of the cache and uses only SHA for animated stickers', async () => {
  const f = await fixture()
  expect((await f.put('a', '1', png, false, 'image')).data.stickerId).toBeUndefined()
  expect((await f.put('a', '2', png, false, 'unknown')).data.stickerId).toBeUndefined()
  const animated = await f.put('a', '3', png, true); f.complete(String(animated.data.stickerId))
  expect((await f.put('b', '1', png, true)).data.stickerProjection).toBe('description')
  expect((await f.put('b', '2', Buffer.concat([png, Buffer.from('later-frame')]), true)).data.stickerId).not.toBe(animated.data.stickerId)
  expect(f.provider.imageFeatures).not.toHaveBeenCalled()
})

it('freezes standalone analysis with a stable prefix and the image last, then reuses the completed result', async () => {
  const f = await fixture(), first = await f.put('a', '1'); f.append('a', '1', first)
  const requests: unknown[] = []
  const execute: RoleDispatcher['execute'] = async (owner, options) => {
    expect(owner.priority).toBe('background')
    requests.push(await options.prepare({ model: owner.snapshot.model, messages: [] }))
    return JSON.stringify(description)
  }
  const runtime = f.runtime(execute); runtime.tick()
  await vi.waitFor(() => expect(f.store.db.prepare('SELECT state FROM sticker_entries').get()?.state).toBe('completed'))
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchSnapshot('standalone sticker request with final image')
  const request = requests[0] as { messages: { role: string; content: string | { type: string }[] }[] }
  expect(request.messages).toHaveLength(2)
  expect(request.messages[0]?.role).toBe('system')
  expect(request.messages[1]?.content.at(-1)).toMatchObject({ type: 'image_url' })
  expect(JSON.stringify(request)).not.toContain('participant')
  expect((await f.put('a', '2')).data.stickerProjection).toBe('description')
  runtime.tick(); expect(requests).toHaveLength(1)
  expect(f.store.db.prepare('SELECT kind,state FROM chat_jobs').get()).toMatchObject({ kind: 'sticker', state: 'completed' })
})

it('retains original media when local processing fails and never processes old history without a new occurrence', async () => {
  const f = await fixture()
  f.append('a', 'old', { type: 'image', data: { attachmentId: 'legacy', sticker: true } })
  const execute = vi.fn<RoleDispatcher['execute']>()
  f.runtime(execute).tick(); expect(execute).not.toHaveBeenCalled()
  f.provider.imageFeatures.mockRejectedValue(new Error('service offline'))
  const image = await f.put('a', 'new')
  expect(image.data.status).toBe('ready')
  expect(image.data.stickerProjection).toBe('image')
  expect(image.data.stickerError).toBe('IMAGE_FEATURES_FAILED')
})

it('cancels and settles analysis before its source conversation is cleared', async () => {
  const f = await fixture(), first = await f.put('a', '1'); f.append('a', '1', first)
  let started!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const execute: RoleDispatcher['execute'] = async (_run, _options, _input, signal) => {
    started()
    return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }) })
  }
  const runtime = f.runtime(execute); runtime.tick(); await entered
  f.store.clearContext('a')
  await runtime.cancelConversation('a')
  expect(f.store.db.prepare('SELECT state FROM sticker_entries').get()?.state).toBe('cancelled')
  expect(f.store.db.prepare('SELECT state FROM chat_jobs').get()?.state).toBe('cancelled')
  expect(f.store.db.prepare('SELECT body FROM sticker_entries').get()?.body).not.toContain('"result"')
})

it('commits a recovered completed result without dispatching another model request', async () => {
  const f = await fixture(), settings = f.store.settings()
  settings.chatRetry.offsetsMs = [1, 2, 3]; f.store.saveSettings(settings)
  const first = await f.put('a', '1'); f.append('a', '1', first)
  const execute = vi.fn<RoleDispatcher['execute']>(async owner => {
    f.store.setMeta(`role.run.${owner.snapshot.id}`, { ...owner.snapshot, state: 'completed', final: JSON.stringify(description) })
    throw new Error('Completed result awaiting local commit')
  })
  f.runtime(execute).tick()
  await vi.waitFor(() => expect(f.store.db.prepare('SELECT state FROM sticker_entries').get()?.state).toBe('completed'))
  expect(execute).toHaveBeenCalledOnce()
  expect(JSON.parse(String(f.store.db.prepare('SELECT body FROM chat_jobs').get()?.body)).retries).toBe(0)
})
