import { MemoryIdentities } from '../../src/memory-identities.ts'
/** QQ files, media ownership and context markers are verified without model or QQ network traffic. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { Store, SCHEMA_VERSION, type Segment } from '../../src/store.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { ManagedServices } from '../../src/managed-services.ts'
import { QqMedia, qqTextFile } from '../../src/qq-media.ts'
import { messageText, buildConversationContext } from '../../src/conversation-context.ts'
import { parseQqReply } from '../../src/qq-output.ts'
import { sendPoke } from '../../src/qq-poke.ts'
import { BotError } from '../../src/config.ts'
import { qqMessageSchema } from '../../src/qq-events.ts'
import { deliverChatBatch, chatDeliverySchema } from '../../src/chat-delivery.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const close of cleanup.splice(0).reverse()) await close()
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'qq-media-')), store = new Store(':memory:')
  new MemoryIdentities(store).register({conversation:'qq:11:private:22',namespace:'main',adapter:'qq',platform:'qq',kind:'private',peer:'22'})
  const attachments = new AttachmentStore(store, root), services = new ManagedServices(store, {})
  cleanup.push(async () => { await services.close(); store.close(); await rm(root, { recursive: true, force: true }) })
  return { root, store, attachments, services }
}
it('expands at most 2000 Unicode characters and rejects binary and invalid encodings', () => {
  for (const count of [1999,2000]) expect(qqTextFile(Buffer.from('😀'.repeat(count)), '日记.txt')).toBe(`[文件内容：日记.txt]\n${'😀'.repeat(count)}`)
  expect(qqTextFile(Buffer.from('😀'.repeat(2001)), '日记.txt')).toBe('[文本文件：日记.txt，内容超过 2000 字，无法读取]')
  expect(qqTextFile(Buffer.concat([Buffer.from([255,254]), Buffer.from('旅行', 'utf16le')]), 'note.md')).toContain('旅行')
  expect(() => qqTextFile(Buffer.from([0xff]), 'bad.txt')).toThrow('编码')
  expect(() => qqTextFile(Buffer.from([0,1,2]), 'binary.txt')).toThrow('二进制')
})
it('retains a GIF original with a static PNG preview and never exposes transport paths', async () => {
  const f = await fixture()
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const media = new QqMedia(f.store, f.attachments, f.services, async () => ({ base64: gif.toString('base64') }))
  const input = qqMessageSchema.parse({ post_type: 'message', message_type: 'private', self_id: 11, user_id: 22,
    message_id: 1, time: 1, sender: {}, message: [{ type: 'image', data: { file: 'transport-only', sub_type: 1 } }] })
  const segments = await media.prepare('qq:11:private:22', input, new AbortController().signal, () => {})
  const image = segments[0]!
  expect(image.data).toMatchObject({ mime: 'image/gif', sticker: true })
  expect(image.data.previewId).not.toBe(image.data.attachmentId)
  expect(f.attachments.get('qq:11:private:22', String(image.data.previewId)).mime).toBe('image/png')
  expect(JSON.stringify(segments)).not.toContain('transport-only')
  expect(() => f.attachments.get('qq:11:group:44', String(image.data.attachmentId))).toThrow('unavailable')
})
it('downloads a native QQ image and projects its bytes into the model request', async () => {
  const f = await fixture(), conversation = 'qq:11:private:22'
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer()
  const fetcher = vi.fn(async () => new Response(png, { headers: { 'content-length': String(png.length) } }))
  vi.stubGlobal('fetch', fetcher)
  const media = new QqMedia(f.store, f.attachments, f.services, async () => ({
    url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=fixture&rkey=private-fixture',
  }))
  const input = qqMessageSchema.parse({ post_type: 'message', message_type: 'private', self_id: 11, user_id: 22,
    message_id: 1, time: 1, sender: {}, message: [{ type: 'image', data: { file: 'native-qq-image' } }] })
  const segments = await media.prepare(conversation, input, new AbortController().signal, () => {})
  expect(segments[0]?.type).toBe('image')
  expect(fetcher).toHaveBeenCalledOnce()
  expect(JSON.stringify(segments)).not.toContain('private-fixture')
  f.store.append({ id: 'native-image', conversation, selfId: '11', sender: '22', name: 'User', direction: 'in', time: 1, segments })
  const context = await buildConversationContext(f.store, f.attachments, conversation)
  expect(JSON.stringify(context)).toContain('data:image/png;base64,')
  expect(JSON.stringify(context)).toContain('image_url')
})
it.each([
  'http://multimedia.nt.qq.com.cn/download',
  'https://multimedia.nt.qq.com.cn.evil.example/download',
  'https://evil-multimedia.nt.qq.com.cn/download',
  'https://user:password@multimedia.nt.qq.com.cn/download',
])('rejects an unsafe native QQ media address before downloading: %s', async url => {
  const f = await fixture(), fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const media = new QqMedia(f.store, f.attachments, f.services, async () => ({ url }))
  const input = qqMessageSchema.parse({ post_type: 'message', message_type: 'private', self_id: 11, user_id: 22,
    message_id: 1, time: 1, sender: {}, message: [{ type: 'image', data: { file: 'native-qq-image' } }] })
  const segments = await media.prepare('qq:11:private:22', input, new AbortController().signal, () => {})
  expect(segments[0]?.data.error).toBe('QQ_MEDIA_URL_DENIED')
  expect(fetcher).not.toHaveBeenCalled()
})
it('checks redirected native QQ image URLs before following them', async () => {
  const f = await fixture()
  const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://untrusted.example/image.png' } }))
  vi.stubGlobal('fetch', fetcher)
  const media = new QqMedia(f.store, f.attachments, f.services, async () => ({ url: 'https://multimedia.nt.qq.com.cn/download' }))
  const input = qqMessageSchema.parse({ post_type: 'message', message_type: 'private', self_id: 11, user_id: 22,
    message_id: 1, time: 1, sender: {}, message: [{ type: 'image', data: { file: 'native-qq-image' } }] })
  const segments = await media.prepare('qq:11:private:22', input, new AbortController().signal, () => {})
  expect(segments[0]?.data.error).toBe('QQ_MEDIA_URL_DENIED')
  expect(fetcher).toHaveBeenCalledOnce()
})
it('keeps failed voice and oversized text file markers and denies a read_files bypass', async () => {
  const f = await fixture(), conversation = 'qq:11:private:22'
  const media = new QqMedia(f.store, f.attachments, f.services, async action => ({
    base64: Buffer.from(action === 'get_record' ? 'voice fixture' : 'x'.repeat(2001)).toString('base64') }))
  const input = qqMessageSchema.parse({ post_type: 'message', message_type: 'private', self_id: 11, user_id: 22,
    message_id: 1, time: 1, sender: {}, message: [{ type: 'record', data: { file: 'voice' } },
      { type: 'file', data: { file: 'file', name: 'long.txt' } }, { type: 'video', data: {} }] })
  const segments = await media.prepare(conversation, input, new AbortController().signal, () => {})
  expect(segments[0]?.data).toMatchObject({ status: 'failed', error: 'ASR_UNCONFIGURED' })
  expect(segments[1]?.data.text).toBe('[文本文件：long.txt，内容超过 2000 字，无法读取]')
  f.store.append({ id: '1', conversation, sender: '22', selfId: '11', name: 'User', time: 1, direction: 'in', segments })
  expect(await f.attachments.read(conversation, { files: [{ id: segments[1]!.data.attachmentId }] })).toMatchObject([{ status: 'ATTACHMENT_DENIED' }])
  expect(messageText(f.store.visibleContext(conversation)[0]!, new Set())).toContain('语音无法识别')
})
it('appends recalls below an unchanged cached prefix and keeps their source message', async () => {
  const f = await fixture(), conversation = 'qq:11:private:22'
  f.store.append({ id: 'one', conversation, sender: '22', selfId: '11', name: 'User', time: 1, direction: 'in',
    segments: [{ type: 'record', data: { text: '明天去京都', status: 'ready', language: 'zh' } },
      { type: 'face', data: { id: '14', name: '微笑' } }, { type: 'poke', data: { user: '22', target: '11' } }] })
  const before = await buildConversationContext(f.store, f.attachments, conversation)
  const projections = f.store.db.prepare('SELECT projection FROM chat_projections').all()
  f.store.db.prepare('INSERT INTO qq_recalls(conversation,message,operator,time,epoch) VALUES(?,?,?,?,?)').run(conversation, 'one', '22', 2, 0)
  const after = await buildConversationContext(f.store, f.attachments, conversation)
  expect(after.slice(0, before.length)).toEqual(before)
  expect(String(after.at(-1)?.content)).toContain('撤回通知')
  expect(f.store.db.prepare('SELECT projection FROM chat_projections').all()).toEqual(projections)
  expect(f.store.visibleContext(conversation)).toHaveLength(1)
  expect(after.filter(message => message.role === 'user').map(message => JSON.parse(String(message.content)).body)).toMatchSnapshot('voice face and poke sources')
})
it('rejects unsupported audio output before sending and records poke acknowledgements without message IDs', async () => {
  const f = await fixture(), id = '00000000-0000-4000-8000-000000000001'
  expect(() => parseQqReply(JSON.stringify({ version: 'qq-reply-v1', brief: '', messages: [{ segments: [{ type: 'audio', attachmentId: id }] }] }))).toThrow('not enabled')
  let calls = 0
  const call = async () => { calls++; return null }
  await sendPoke(f.store, 'qq:11:private:22', '22', 'poke-1', () => {}, call)
  await sendPoke(f.store, 'qq:11:private:22', '22', 'poke-1', () => {}, call)
  expect(calls).toBe(1)
  expect(f.store.db.prepare('SELECT state FROM qq_actions').get()?.state).toBe('sent')
  await expect(sendPoke(f.store, 'qq:11:private:22', '22', 'poke-2', () => {}, async () => {
    throw new BotError('ONEBOT_OUTCOME_UNKNOWN', 'timeout')
  })).rejects.toThrow('timeout')
  await expect(sendPoke(f.store, 'qq:11:private:22', '22', 'poke-2', () => {}, call)).rejects.toThrow('Inspect')
  expect(calls).toBe(1)
})
it('retains a late send acknowledgement after recall and cancels the remaining parts', async () => {
  const f = await fixture(), conversation = 'qq:11:private:22', signal = new AbortController()
  const body = chatDeliverySchema.parse({ ids: ['task'], target: '22/22', type: 'private', mention: false, version: null,
    minimumDelayMs: 0, maximumDelayMs: 0, items: ['one','two'].map(text => ({ text, state: 'pending', nextAt: null, messageId: null })) })
  f.store.db.prepare("INSERT INTO chat_deliveries VALUES('delivery',?,0,'ready',?)").run(conversation, JSON.stringify(body))
  f.store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES('task',?,'delivering',1,'{}')").run(conversation)
  let sends = 0
  await deliverChatBatch(f.store, { kind: 'external', selfId: '11', owns: () => true, allowed: () => true,
    send: async () => { sends++; signal.abort(new BotError('QQ_MESSAGE_RECALLED', 'recalled')); return 'actual-message-id' } }, 'delivery', signal.signal)
  expect(sends).toBe(1)
  const row = f.store.db.prepare("SELECT state,body FROM chat_deliveries WHERE id='delivery'").get()!
  expect(row.state).toBe('cancelled')
  expect(chatDeliverySchema.parse(JSON.parse(String(row.body))).items.map(item => item.state)).toEqual(['sent','pending'])
  expect(f.store.visibleContext(conversation)[0]?.id).toBe('actual-message-id')
})
it('keeps an explicit OneBot rejection distinct from a missing acknowledgement', async () => {
  const f = await fixture()
  for (const code of ['ONEBOT_REJECTED','ONEBOT_OUTCOME_UNKNOWN']) {
    const body = chatDeliverySchema.parse({ ids: ['task'], target: '22/22', type: 'private', mention: false, version: null,
      minimumDelayMs: 0, maximumDelayMs: 0, items: [{ text: 'hello', state: 'pending', nextAt: null, messageId: null }] })
    f.store.db.prepare("INSERT INTO chat_deliveries VALUES(?, 'qq:11:private:22',0,'ready',?)").run(code, JSON.stringify(body))
    await expect(deliverChatBatch(f.store, { kind: 'external', selfId: '11', owns: () => true, allowed: () => true,
      send: async () => { throw new BotError(code, 'fixture') } }, code, new AbortController().signal)).rejects.toThrow('fixture')
    expect(f.store.db.prepare('SELECT state FROM chat_deliveries WHERE id=?').get(code)?.state)
      .toBe(code === 'ONEBOT_REJECTED' ? 'failed' : 'unknown')
  }
})
it('restores media checkpoints after restart and never replays an in-flight poke', async () => {
  const f = await fixture(), path = join(f.root, 'restart.sqlite')
  const old = new Store(path)
  old.db.prepare("INSERT INTO qq_receipts(conversation,id,state,selected,body,segments) VALUES('qq:11:private:22','one','preparing',1,'{}',?)")
    .run(JSON.stringify([{ type: 'text', data: { text: '已完成的消息段' } }]))
  old.db.prepare("INSERT INTO qq_actions VALUES('poke','qq:11:private:22','sending','{}',NULL)").run()
  old.close()
  const restored = new Store(path)
  try {
    expect(restored.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
    expect(restored.db.prepare('SELECT state,segments FROM qq_receipts').get()).toMatchObject({ state: 'pending',
      segments: JSON.stringify([{ type: 'text', data: { text: '已完成的消息段' } }]) })
    expect(restored.db.prepare('SELECT state FROM qq_actions').get()?.state).toBe('unknown')
    expect(() => new Store(path, 100, false, () => false, 'read-only', 12)).toThrow('exact declared')
  } finally { restored.close() }
})
it('resumes interrupted speech recognition using its saved original attachment', async () => {
  const f = await fixture(), signal = new AbortController()
  const actions: string[] = [], conversation = 'qq:11:private:22'
  const media = new QqMedia(f.store, f.attachments, f.services, async action => {
    actions.push(action); return { base64: Buffer.from('voice').toString('base64') }
  })
  const input = qqMessageSchema.parse({ post_type: 'message', message_type: 'private', self_id: 11, user_id: 22,
    message_id: 1, time: 1, sender: {}, message: [{ type: 'record', data: { file: 'voice' } }] })
  let checkpoint: Segment[] = []
  f.services.transcribe = async () => { signal.abort(new Error('stopping')); throw signal.signal.reason }
  await expect(media.prepare(conversation, input, signal.signal, value => { checkpoint = structuredClone(value) })).rejects.toThrow('stopping')
  expect(checkpoint[0]?.data.status).toBe('preparing')
  const original = checkpoint[0]?.data.attachmentId
  f.services.transcribe = async () => ({ text: '恢复后的转写', language: 'zh', model: 'fixture', tags: [] })
  const resumed = await media.prepare(conversation, input, new AbortController().signal, () => {}, checkpoint)
  expect(resumed[0]?.data).toMatchObject({ attachmentId: original, text: '恢复后的转写', status: 'ready' })
  expect(actions.filter(action => action === 'get_file')).toHaveLength(1)
  expect(f.store.db.prepare('SELECT count(*) n FROM attachments').get()?.n).toBe(1)
})

it('retains and reuses an image checkpoint when sticker preparation is interrupted', async () => {
  const f = await fixture(), conversation = 'qq:11:private:22', abort = new AbortController()
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'yellow' } }).png().toBuffer()
  const call = vi.fn(async () => ({ base64: png.toString('base64') }))
  const media = new QqMedia(f.store, f.attachments, f.services, call)
  const input = qqMessageSchema.parse({ post_type: 'message', message_type: 'private', self_id: 11, user_id: 22,
    message_id: 1, time: 1, sender: {}, message: [{ type: 'image', data: { sub_type: '1', file: 'native' } }] })
  let checkpoint: Segment[] = []
  await expect(media.prepare(conversation, input, abort.signal, parts => {
    checkpoint = structuredClone(parts)
    if (parts.at(-1)?.data.status === 'preparing') { abort.abort(new Error('checkpoint interruption')); throw abort.signal.reason }
  })).rejects.toThrow('checkpoint interruption')
  expect(checkpoint[0]?.data).toMatchObject({ status: 'preparing', mediaKind: 'sticker' })
  const original = checkpoint[0]?.data.attachmentId
  const resumed = await media.prepare(conversation, input, new AbortController().signal, () => {}, checkpoint)
  expect(resumed[0]?.data).toMatchObject({ status: 'ready', attachmentId: original, mediaKind: 'sticker' })
  expect(call).toHaveBeenCalledOnce()
})
