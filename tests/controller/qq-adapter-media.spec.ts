/** Real loopback WebSocket events exercise serialized media, recall cancellation and rich acknowledgements. */
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import { Store } from '../../src/store.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { ManagedServices } from '../../src/managed-services.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { QqAdapter } from '../../src/qq-adapter.ts'
import type { ConversationService } from '../../src/companion.ts'
import type { ChatGenerator } from '../../src/chat-engine.ts'
import type { Segment } from '../../src/store.ts'
import { resolveMasterTemplate } from '../../src/master-template.ts'
import { markChatInference } from '../../src/chat-inference.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
async function fixture(generate: ChatGenerator = async () => '收到', policy: Record<string, unknown> = {},
  lookupProfile?: { user_id: string; nickname: string }, voice=true, sendOutcome: 'sent' | 'unknown' | 'rejected' = 'sent') {
  const root = await mkdtemp(join(tmpdir(), 'qq-wire-')), store = new Store(':memory:')
  store.saveSettings({ ...store.settings(), enabled: true, coalesceMs: 0, chatDelivery: { minimumDelayMs: 0, maximumDelayMs: 0 } })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const listening = once(server, 'listening')
  const services = new ManagedServices(store, {}), attachments = new AttachmentStore(store, root)
  const memory = new MemoryRuntime(store, new SqliteMetadata(store.db), { execute: async () => 'unused' }, () => true)
  const conversations = new Map<string, ConversationService>(), sends: { action: string; params: Record<string, unknown> }[] = []
  const typing: { user_id: string; event_type: number }[] = []
  let peer: WebSocket | undefined, number = 0
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer()
  server.on('connection', socket => {
    peer = socket
    socket.on('message', bytes => {
      const request = JSON.parse(bytes.toString()) as { action: string; params: Record<string, unknown>; echo: string }
      let data: unknown = {}
      if (request.action === 'get_login_info') data = { user_id: 11 }
      if (request.action === 'get_friend_list') data = [{ user_id: 22, nickname: 'Platform nickname', remark: 'Friend remark' }]
      if (request.action === 'get_stranger_info') data = lookupProfile ?? { user_id: String(request.params.user_id), nickname: 'Lookup nickname' }
      if (request.action === 'get_image') data = { base64: png.toString('base64') }
      if (request.action === 'can_send_record') data = {yes:voice}
      if (request.action === 'get_record') data = { base64: Buffer.from('voice').toString('base64') }
      if (request.action === 'get_file') data = { base64: Buffer.from('original voice').toString('base64') }
      if (request.action === 'set_input_status') typing.push({ user_id: String(request.params.user_id), event_type: Number(request.params.event_type) })
      if (request.action.startsWith('send_')) { sends.push(request); data = { message_id: `out-${++number}` } }
      if (request.action.endsWith('_poke')) { sends.push(request); data = null }
      if (request.action.startsWith('send_') && sendOutcome !== 'sent') {
        if (sendOutcome === 'rejected') socket.send(JSON.stringify({status:'failed',retcode:1,echo:request.echo,data:{}}))
        return
      }
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data }))
    })
  })
  await listening
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected owned port')
  services.onebot = async () => ({ url: `ws://127.0.0.1:${address.port}`, token: 'fixture' })
  const adapter = new QqAdapter(store, attachments, async (conversation,signal,dispatch,delivery)=>{
    markChatInference(store,dispatch)
    return generate(conversation,signal,dispatch,delivery)
  }, services, memory)
  cleanups.push(async () => {
    await adapter.deactivate(); await Promise.all([...conversations.values()].map(service => service.close()))
    memory.close(); await services.close(); await new Promise<void>(resolve => server.close(() => resolve()))
    store.close(); await rm(root, { recursive: true, force: true })
  })
  await adapter.activate({ groups: ['44'], probability: 1, typingPollMs: 100, ...policy }, (id, name) => {
    let service = conversations.get(id)
    if (!service) {
      service = adapter.create(id, () => true)
      store.db.prepare('INSERT INTO companion_conversations VALUES(?,?,?,?,?,?,?)').run(id, 'qq', JSON.stringify(service.emptyRegistration()), 'main', name, 1, 'active')
      conversations.set(id, service)
    }
    return service
  })
  await vi.waitFor(() => expect(adapter.connected).toBe(true))
  const input = (id: string, segments: Segment[], group = false, sender = { nickname: 'User', card: '' }) => peer!.send(JSON.stringify({
    post_type: 'message', message_type: group ? 'group' : 'private', self_id: 11, user_id: 22, ...(group ? { group_id: 44 } : {}),
    message_id: id, time: 1, sender, message: segments,
  }))
  const notice = (body: Record<string, unknown>) => peer!.send(JSON.stringify({ post_type: 'notice', self_id: 11, user_id: 22, time: 2, ...body }))
  return { store, services, attachments, adapter, sends, typing, input, notice }
}
it('uses the configured owner nickname and ignores friend remarks and group cards', async () => {
  const f = await fixture(undefined, { ownerAccount: '22', typingEnabled: false })
  f.store.db.prepare('INSERT INTO adapter_plugins VALUES(?,?,?)').run('qq', 1, JSON.stringify({ ownerAccount: '22' }))
  new MemoryIdentities(f.store).register({ conversation: 'profile-fixture', namespace: 'main', platform: 'qq', kind: 'group', peer: '44', adapter: 'qq' })
  expect(resolveMasterTemplate(f.store, 'profile-fixture')).toBe('Platform nickname（QQ：22）')
  f.input('owner-update', [{ type: 'text', data: { text: 'Hello' } }], true, { nickname: 'Updated nickname', card: 'Group card' })
  await vi.waitFor(() => expect(resolveMasterTemplate(f.store, 'profile-fixture')).toBe('Updated nickname（QQ：22）'))
})
it('looks up the configured account when it is absent from the friend directory', async () => {
  const f = await fixture(undefined, { ownerAccount: '77', typingEnabled: false })
  f.store.db.prepare('INSERT INTO adapter_plugins VALUES(?,?,?)').run('qq', 1, JSON.stringify({ ownerAccount: '77' }))
  new MemoryIdentities(f.store).register({ conversation: 'profile-fixture', namespace: 'main', platform: 'qq', kind: 'private', peer: '22', adapter: 'qq' })
  expect(resolveMasterTemplate(f.store, 'profile-fixture')).toBe('Lookup nickname（QQ：77）')
  expect(f.sends).toHaveLength(0)
})
it('keeps ordinary QQ access available but rejects Master when the lookup returns another account', async () => {
  const f = await fixture(undefined, { ownerAccount: '77', typingEnabled: false }, { user_id: '88', nickname: 'Wrong account' })
  f.store.db.prepare('INSERT INTO adapter_plugins VALUES(?,?,?)').run('qq', 1, JSON.stringify({ ownerAccount: '77' }))
  new MemoryIdentities(f.store).register({ conversation: 'profile-fixture', namespace: 'main', platform: 'qq', kind: 'private', peer: '22', adapter: 'qq' })
  expect(f.adapter.connected).toBe(true)
  expect(() => resolveMasterTemplate(f.store, 'profile-fixture')).toThrow(expect.objectContaining({ code: 'MASTER_PROFILE_UNAVAILABLE' }))
  expect(f.sends).toHaveLength(0)
})
it('keeps slow voice before later text and admits each media receipt exactly once', async () => {
  const f = await fixture()
  let release: (() => void) | undefined
  f.services.transcribe = async () => {
    await new Promise<void>(resolve => { release = resolve })
    return { text: '京都旅行', language: 'zh', model: 'fixture', tags: [] }
  }
  f.input('voice', [{ type: 'record', data: { file: 'voice' } }])
  await vi.waitFor(() => expect(release).toBeDefined())
  f.input('next', [{ type: 'text', data: { text: '然后呢' } }]); f.input('voice', [{ type: 'record', data: { file: 'voice' } }])
  await vi.waitFor(() => expect(f.store.db.prepare('SELECT count(*) n FROM qq_receipts').get()?.n).toBe(2))
  expect(f.store.visibleContext('qq:11:private:22')).toHaveLength(0)
  release!()
  await vi.waitFor(() => expect(f.store.db.prepare("SELECT count(*) n FROM qq_receipts WHERE state='committed'").get()?.n).toBe(2))
  expect(f.store.visibleContext('qq:11:private:22').filter(message => message.direction === 'in').map(message => message.id)).toEqual(['voice','next'])
})
it('interrupts a recalled active target, retains original history and processes later input', async () => {
  let started = false, aborted = false, runs = 0
  const f = await fixture(async (_conversation, signal) => {
    if (++runs !== 1) return '后续回复'
    started = true
    return new Promise<string>((_resolve, reject) => { signal.addEventListener('abort', () => { aborted = true; reject(signal.reason) }, { once: true }) })
  })
  f.input('one', [{ type: 'text', data: { text: '撤回目标' } }])
  await vi.waitFor(() => expect(started).toBe(true))
  f.input('two', [{ type: 'text', data: { text: '另一条消息' } }])
  f.notice({ notice_type: 'friend_recall', message_id: 'one' })
  await vi.waitFor(() => expect(aborted).toBe(true))
  await vi.waitFor(() => expect(f.sends).toHaveLength(1))
  expect(f.store.db.prepare("SELECT state FROM tasks WHERE id='qq:11:private:22:one'").get()?.state).toBe('cancelled')
  expect(f.store.visibleContext('qq:11:private:22').some(message => message.id === 'one')).toBe(true)
  expect(f.store.db.prepare('SELECT message FROM qq_recalls').get()?.message).toBe('one')
})
it('normalizes private and group pokes as ordinary messages and sends explicit pokes once', async () => {
  const f = await fixture()
  f.notice({ notice_type: 'notify', sub_type: 'poke', target_id: 11 })
  f.notice({ notice_type: 'notify', sub_type: 'poke', target_id: 11, group_id: 44 })
  await vi.waitFor(() => expect(f.sends).toHaveLength(2))
  expect(f.store.visibleContext('qq:11:group:44')[0]?.segments).toEqual([{ type: 'poke', data: { user: '22', target: '11' } }])
  await f.adapter.poke('qq:11:group:44' as Parameters<QqAdapter['poke']>[0], '22', 'explicit')
  await f.adapter.poke('qq:11:group:44' as Parameters<QqAdapter['poke']>[0], '22', 'explicit')
  expect(f.sends.filter(item => item.action === 'group_poke')).toHaveLength(1)
})
it('sends current-conversation images and faces through one durable rich message', async () => {
  let f: Awaited<ReturnType<typeof fixture>>
  f = await fixture(async conversation => {
    const image = f.store.visibleContext(conversation).flatMap(message => message.segments).find(segment => segment.type === 'image')!
    return [{ segments: [{ type: 'text', text: '这张！' }, { type: 'image', attachmentId: String(image.data.attachmentId) }, { type: 'face', id: '14' }] }]
  })
  f.input('image', [{ type: 'image', data: { file: 'fixture' } }], true)
  await vi.waitFor(() => expect(f.sends).toHaveLength(1))
  const segments = f.sends[0]!.params.message as Segment[]
  expect(segments.map(segment => segment.type)).toEqual(['text','image','face'])
  expect(String(segments[1]?.data.file)).toMatch(/^base64:\/\//)
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state FROM chat_deliveries').get()?.state).toBe('sent'))
})
it('adds a separating space only to the first legacy group mention', async () => {
  const f = await fixture(async () => ['First','Second','Third'])
  f.input('legacy-mention', [{ type: 'at', data: { qq: '11' } }, { type: 'text', data: { text: 'hello' } }], true)
  await vi.waitFor(() => expect(f.sends).toHaveLength(3))
  expect(f.sends.map(send => send.params.message)).toEqual([
    [{ type: 'at', data: { qq: '22' } }, { type: 'text', data: { text: ' ' } }, { type: 'text', data: { text: 'First' } }],
    [{ type: 'text', data: { text: 'Second' } }], [{ type: 'text', data: { text: 'Third' } }],
  ])
})
it.each([true,false])('delivers the model group decision independently of the incoming mention (replyToTrigger=%s)', async replyToTrigger => {
  const f = await fixture(async () => ({ replyToTrigger, replyTarget: { messageId: '101', senderId: '22' },
    messages: ['First','Second','Third'].map(text => ({ segments: [{ type: 'text' as const, text }] })) }))
  f.input('101', [...(!replyToTrigger ? [{ type: 'at', data: { qq: '11' } }] : []), { type: 'text', data: { text: 'hello' } }], true)
  await vi.waitFor(() => expect(f.sends).toHaveLength(3))
  const prefix: Segment[] = replyToTrigger ? [{ type: 'reply', data: { id: '101' } },
    { type: 'at', data: { qq: '22' } }, { type: 'text', data: { text: ' ' } }] : []
  const expected = ['First','Second','Third'].map((text, index) => [
    ...(index === 0 ? prefix : []), { type: 'text', data: { text } },
  ])
  expect(f.sends.map(send => send.params.message)).toEqual(expected)
  await vi.waitFor(() => expect(f.store.visibleContext('qq:11:group:44').filter(message => message.direction === 'out')).toHaveLength(3))
  expect(f.store.visibleContext('qq:11:group:44').filter(message => message.direction === 'out').map(message => message.segments)).toEqual(expected)
})
it('keeps the reply prefix before an image or face without adding a second mention', async () => {
  let f: Awaited<ReturnType<typeof fixture>>
  f = await fixture(async conversation => {
    const image = f.store.visibleContext(conversation).flatMap(message => message.segments).find(segment => segment.type === 'image')!
    return { replyToTrigger: true, replyTarget: { messageId: '102', senderId: '22' }, messages: [
      { segments: [{ type: 'image', attachmentId: String(image.data.attachmentId) }, { type: 'face', id: '14' }] },
      { segments: [{ type: 'face', id: '14' }] },
    ] }
  })
  f.input('102', [{ type: 'at', data: { qq: '11' } }, { type: 'image', data: { file: 'fixture' } }], true)
  await vi.waitFor(() => expect(f.sends).toHaveLength(2))
  const first = f.sends[0]!.params.message as Segment[]
  expect(first.map(segment => segment.type)).toEqual(['reply','at','text','image','face'])
  expect(first.slice(0, 3)).toEqual([{ type: 'reply', data: { id: '102' } }, { type: 'at', data: { qq: '22' } }, { type: 'text', data: { text: ' ' } }])
  expect(f.sends[1]?.params.message).toEqual([{ type: 'face', data: { id: '14' } }])
})
it('rejects a quoted target with a different stored sender before sending any bubble', async () => {
  const f = await fixture(async () => ({ replyToTrigger: true, replyTarget: { messageId: '103', senderId: '99' },
    messages: [{ segments: [{ type: 'text', text: 'First' }] }, { segments: [{ type: 'text', text: 'Second' }] }] }))
  f.input('103', [{ type: 'text', data: { text: 'hello' } }], true)
  await vi.waitFor(() => expect(f.store.db.prepare("SELECT state FROM tasks WHERE id='qq:11:group:44:103'").get()?.state).toBe('failed'))
  expect(f.sends).toHaveLength(0)
})
it('rechecks a historical quote recall after asynchronous media conversion before dispatch', async () => {
  let f: Awaited<ReturnType<typeof fixture>>
  f = await fixture(async conversation => {
    const image = f.store.visibleContext(conversation).flatMap(message => message.segments).find(segment => segment.type === 'image')!
    return { replyToTrigger: true, replyTarget: { messageId: '99', senderId: '22' },
      messages: [{ segments: [{ type: 'image', attachmentId: String(image.data.attachmentId) }] }] }
  })
  f.store.append({ id: '99', conversation: 'qq:11:group:44', selfId: '11', sender: '22', name: 'User',
    direction: 'in', time: 0, segments: [{ type: 'text', data: { text: 'Earlier target' } }] })
  const bytes = f.attachments.imageBytes.bind(f.attachments)
  let reads = 0, release: (() => void) | undefined
  f.attachments.imageBytes = async (...args) => {
    if (++reads === 2) await new Promise<void>(resolve => { release = resolve })
    return bytes(...args)
  }
  f.input('104', [{ type: 'image', data: { file: 'fixture' } }], true)
  await vi.waitFor(() => expect(release).toBeDefined())
  try {
    f.notice({ notice_type: 'group_recall', group_id: 44, message_id: '99' })
    await vi.waitFor(() => expect(f.store.db.prepare("SELECT message FROM qq_recalls WHERE message='99'").get()?.message).toBe('99'))
  } finally { release!() }
  await vi.waitFor(() => expect(f.store.db.prepare('SELECT state FROM chat_deliveries').get()?.state).toBe('failed'))
  expect(f.sends).toHaveLength(0)
  expect(f.store.visibleContext('qq:11:group:44').some(message => message.id === '99')).toBe(true)
})
it('processes a recall while media is preparing and retains that voice without scheduling its reply', async () => {
  const f = await fixture()
  let release: (() => void) | undefined
  f.services.transcribe = async () => {
    await new Promise<void>(resolve => { release = resolve })
    return { text: '被撤回的语音', language: 'zh', model: 'fixture', tags: [] }
  }
  f.input('voice-recalled', [{ type: 'record', data: { file: 'voice' } }])
  await vi.waitFor(() => expect(release).toBeDefined())
  f.notice({ notice_type: 'friend_recall', message_id: 'voice-recalled' })
  await vi.waitFor(() => expect(f.store.db.prepare('SELECT message FROM qq_recalls').get()?.message).toBe('voice-recalled'))
  f.input('later', [{ type: 'text', data: { text: '继续' } }])
  release!()
  await vi.waitFor(() => expect(f.sends).toHaveLength(1))
  expect(f.store.visibleContext('qq:11:private:22').find(message => message.id === 'voice-recalled')?.segments[0]?.data.text).toBe('被撤回的语音')
  expect(f.store.db.prepare("SELECT id FROM tasks WHERE id='qq:11:private:22:voice-recalled'").get()).toBeUndefined()
})
it('queues explicit pokes behind the current reply without fabricating a sent message ID', async () => {
  let release: (() => void) | undefined
  const f = await fixture(async () => {
    await new Promise<void>(resolve => { release = resolve })
    return '先完成当前回复'
  })
  f.input('trigger', [{ type: 'text', data: { text: 'hello' } }], true)
  await vi.waitFor(() => expect(release).toBeDefined())
  const pending = f.adapter.poke('qq:11:group:44' as Parameters<QqAdapter['poke']>[0], '22', 'queued-action')
  expect(f.sends).toHaveLength(0)
  release!(); await pending
  expect(f.sends.map(send => send.action)).toEqual(['send_group_msg','group_poke'])
  const row = f.store.db.prepare("SELECT state,body FROM chat_deliveries WHERE id='qq-action:queued-action'").get()!
  expect(row.state).toBe('sent')
  expect(JSON.parse(String(row.body)).items[0].messageId).toBeNull()
  expect(f.store.visibleContext('qq:11:group:44').filter(message => message.direction === 'out')).toHaveLength(1)
})
it('shows private typing through generation and clears after confirmed delivery', async () => {
  let release: () => void = () => {}
  const f = await fixture(async () => {
    await new Promise<void>(resolve => { release = resolve })
    return '已完成'
  })
  try {
    f.input('private-typing', [{ type: 'text', data: { text: 'hello' } }])
    await vi.waitFor(() => expect(f.typing).toEqual([{ user_id: '22', event_type: 1 }]))
  } finally { release() }
  await vi.waitFor(() => expect(f.sends).toHaveLength(1))
  await vi.waitFor(() => expect(f.typing.at(-1)).toEqual({ user_id: '22', event_type: 0 }))
  expect(f.store.db.prepare('SELECT count(*) n FROM chat_deliveries').get()?.n).toBe(1)
})
it('does not send private typing for a group reply or when disabled', async () => {
  for (const disabled of [false, true]) {
    const f = await fixture(async () => '完成', { typingEnabled: !disabled })
    f.input('no-typing', [{ type: 'text', data: { text: 'hello' } }], !disabled)
    await vi.waitFor(() => expect(f.sends).toHaveLength(1))
    expect(f.typing).toEqual([])
  }
})
it('clears private typing when its target is recalled', async () => {
  const f = await fixture(async (_conversation, signal) => new Promise<string>((_resolve, reject) => {
    signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
  }))
  f.input('typing-recalled', [{ type: 'text', data: { text: 'hello' } }])
  await vi.waitFor(() => expect(f.typing[0]?.event_type).toBe(1))
  f.notice({ notice_type: 'friend_recall', message_id: 'typing-recalled' })
  await vi.waitFor(() => expect(f.typing.at(-1)?.event_type).toBe(0))
  expect(f.sends).toEqual([])
})
it('keeps chat delivery working when the input-status API rejects a request', async () => {
  let release: () => void = () => {}
  const f = await fixture(async () => { await new Promise<void>(resolve => { release = resolve }); return '完成' })
  const call = f.adapter.call.bind(f.adapter)
  f.adapter.call = (action, params, timeoutMs) => action === 'set_input_status'
    ? Promise.reject(new Error('unsupported typing API')) : call(action, params, timeoutMs)
  try {
    f.input('typing-rejected', [{ type: 'text', data: { text: 'hello' } }])
    await vi.waitFor(() => expect(f.store.db.prepare("SELECT count(*) n FROM audit WHERE kind='qq_typing_failed'").get()?.n).toBeGreaterThan(0))
  } finally { release() }
  await vi.waitFor(() => expect(f.sends).toHaveLength(1))
  await vi.waitFor(() => expect(f.store.db.prepare("SELECT state FROM tasks WHERE id='qq:11:private:22:typing-rejected'").get()?.state).toBe('sent'))
  expect(f.store.db.prepare("SELECT count(*) n FROM audit WHERE kind='qq_typing_failed'").get()?.n).toBeGreaterThan(0)
})
it('clears typing on deactivation before closing the protocol connection', async () => {
  let release: () => void = () => {}
  const f = await fixture(async () => {
    await new Promise<void>(resolve => { release = resolve })
    return '完成'
  })
  try {
    f.input('typing-stop', [{ type: 'text', data: { text: 'hello' } }])
    await vi.waitFor(() => expect(f.typing[0]?.event_type).toBe(1))
    await f.adapter.deactivate()
    expect(f.typing.at(-1)?.event_type).toBe(0)
  } finally { release() }
})

it('checks voice capability and sends a standalone native record without group mention', async () => {
  const f = await fixture(async (conversation,_signal,_dispatch,delivery) => {
    await delivery!.checkAudio()
    const voice = await f.attachments.put(conversation,'voice.wav','audio/wav',Buffer.from('RIFF WAVE fixture'))
    return delivery!.deliver([{type:'record',data:{attachmentId:voice.id,source:'tts',status:'ready',language:'ja',text:'こんにちは'}}],'voice')
  })
  f.input('outgoing-voice',[{type:'at',data:{qq:'11'}},{type:'text',data:{text:'声で返事して'}}],true)
  await vi.waitFor(()=>expect(f.sends).toHaveLength(1))
  expect(f.sends[0]?.params.message).toEqual([{type:'record',data:{file:`base64://${Buffer.from('RIFF WAVE fixture').toString('base64')}`}}])
  await vi.waitFor(()=>expect(f.store.visibleContext('qq:11:group:44').at(-1)?.direction).toBe('out'))
  expect(f.store.visibleContext('qq:11:group:44').at(-1)?.segments).toMatchObject([{type:'record',data:{text:'こんにちは',language:'ja'}}])
})
it('refuses voice before synthesis when QQ cannot send records', async () => {
  let synthesis = 0
  const f = await fixture(async (_conversation,_signal,_dispatch,delivery)=>{
    await delivery!.checkAudio()
    synthesis++
    return 'unreachable'
  },{},undefined,false)
  f.input('no-voice',[{type:'text',data:{text:'声で返事して'}}])
  await vi.waitFor(()=>expect(f.store.db.prepare("SELECT 1 n FROM tasks WHERE state='failed'").get()?.n===1).toBe(true))
  expect(synthesis).toBe(0)
  expect(f.sends).toHaveLength(0)
})
it('retains an unknown voice acknowledgement and never replays it', async () => {
  const f = await fixture(async (conversation,_signal,_dispatch,delivery)=>{
    await delivery!.checkAudio()
    const voice=await f.attachments.put(conversation,'voice.wav','audio/wav',Buffer.from('RIFF fixture'))
    return delivery!.deliver([{type:'record',data:{attachmentId:voice.id,source:'tts',status:'ready',language:'ja',text:'こんにちは'}}],'unknown-voice')
  },{requestTimeoutMs:1000},undefined,true,'unknown')
  f.input('unknown-voice',[{type:'text',data:{text:'声で返事して'}}])
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state FROM chat_deliveries').get()?.state).toBe('unknown'),{timeout:5000})
  expect(f.sends).toHaveLength(1)
  expect(f.store.visibleContext('qq:11:private:22').filter(message=>message.direction==='out')).toHaveLength(0)
  await f.adapter.deactivate()
  expect(f.sends).toHaveLength(1)
})
