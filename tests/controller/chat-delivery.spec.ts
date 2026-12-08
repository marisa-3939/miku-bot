/** Original bubble positions survive interruption and never re-arm a group mention. */
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { Store, type Segment } from '../../src/store.ts'
import { BotError } from '../../src/config.ts'
import { chatDeliverySchema, deliverChatBatch, type ChatDeliveryProvider } from '../../src/chat-delivery.ts'
import { ConversationChat } from '../../src/chat-engine.ts'
import { ChatEmotion } from '../../src/chat-emotion.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const conversation = 'qq:11:group:44'
function batch(store: Store, mention = true, prefix: Segment[] = []) {
  const body = chatDeliverySchema.parse({ ids: ['batch'], target: '44/22', type: 'group', mention, version: null,
    minimumDelayMs: 0, maximumDelayMs: 0,
    items: ['First','Second','Third'].map((text, index) => ({ text,
      segments: [...(index === 0 ? prefix : []), { type: 'text', data: { text } }],
      state: 'pending', nextAt: null, messageId: null })) })
  store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES('batch',?,'delivering',1,'{}')").run(conversation)
  store.db.prepare("INSERT INTO chat_deliveries VALUES('batch',?,0,'ready',?)").run(conversation, JSON.stringify(body))
}
function transport(send: Extract<ChatDeliveryProvider, { kind: 'external' }>['send']): ChatDeliveryProvider {
  return { kind: 'external', selfId: '11', owns: () => true, allowed: () => true, send }
}

it('passes the legacy mention flag only to the original first bubble', async () => {
  const store = new Store(':memory:'); cleanup.push(() => store.close()); batch(store)
  const mentions: boolean[] = []
  await deliverChatBatch(store, transport(async (route, _text, identity) => {
    mentions.push(route.mention)
    const durable = chatDeliverySchema.parse(JSON.parse(String(store.db.prepare("SELECT body FROM chat_deliveries WHERE id='batch'").get()?.body)))
    expect(durable.items[mentions.length - 1]?.state).toBe('sending')
    return identity
  }), 'batch', new AbortController().signal)
  expect(mentions).toEqual([true,false,false])
  expect(store.visibleContext(conversation)).toHaveLength(3)
})

it.each([true,false])('resumes after reopening SQLite without repeating the prefix (legacy mention=%s)', async legacy => {
  const root = await mkdtemp(join(tmpdir(), 'miku-delivery-'))
  cleanup.push(async () => {
    const child = relative(resolve(tmpdir()), resolve(root))
    if (isAbsolute(child) || child.includes('..') || !child.startsWith('miku-delivery-')) throw new Error('Unexpected cleanup target')
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'controller.sqlite'), stop = new AbortController()
  const prefix: Segment[] = legacy ? [] : [{ type: 'reply', data: { id: '101' } },
    { type: 'at', data: { qq: '22' } }, { type: 'text', data: { text: ' ' } }]
  const first = new Store(path); batch(first, legacy, prefix)
  new ChatEmotion(first).stage(conversation, 'batch', 0, 'batch', { 兴趣: 0.01 })
  await deliverChatBatch(first, transport(async (_route, _text, identity, segments) => {
    expect(segments?.slice(0, prefix.length)).toEqual(prefix)
    stop.abort(new Error('restart'))
    return identity
  }), 'batch', stop.signal)
  expect(first.db.prepare("SELECT state FROM chat_deliveries WHERE id='batch'").get()?.state).toBe('waiting')
  expect(new ChatEmotion(first).state(conversation).values.兴趣).toBe(0)
  first.close()
  const reopened = new Store(path); cleanup.push(() => reopened.close())
  const sends: { mention: boolean; segments: Segment[] | undefined }[] = []
  const resumed = transport(async (route, _text, identity, segments) => {
    sends.push({ mention: route.mention, segments }); return identity
  })
  await deliverChatBatch(reopened, resumed, 'batch', new AbortController().signal)
  await deliverChatBatch(reopened, resumed, 'batch', new AbortController().signal)
  expect(new ChatEmotion(reopened).state(conversation).values.兴趣).toBe(1)
  expect(new ChatEmotion(reopened).state(conversation).revision).toBe(1)
  expect(sends).toEqual(['Second','Third'].map(text => ({ mention: false, segments: [{ type: 'text', data: { text } }] })))
  expect(reopened.visibleContext(conversation).map(message => message.segments)).toEqual([
    [...prefix, { type: 'text', data: { text: 'First' } }],
    [{ type: 'text', data: { text: 'Second' } }], [{ type: 'text', data: { text: 'Third' } }],
  ])
})

it('keeps an unknown first send stopped without releasing later bubbles', async () => {
  const store = new Store(':memory:'); cleanup.push(() => store.close()); batch(store)
  let calls = 0
  const provider = transport(async () => { calls++; throw new BotError('ONEBOT_OUTCOME_UNKNOWN', 'missing acknowledgement') })
  await expect(deliverChatBatch(store, provider, 'batch', new AbortController().signal)).rejects.toThrow('missing acknowledgement')
  await deliverChatBatch(store, provider, 'batch', new AbortController().signal)
  expect(calls).toBe(1)
  expect(store.db.prepare("SELECT state FROM chat_deliveries WHERE id='batch'").get()?.state).toBe('unknown')
  expect(store.visibleContext(conversation)).toHaveLength(0)
})

it.each([true,false])('keeps intermediate delivery open and fixes the first quote decision (%s)',async firstQuote => {
  const store = new Store(':memory:'); cleanup.push(() => store.close())
  store.saveSettings({...store.settings(),enabled:true,coalesceMs:0,chatDelivery:{minimumDelayMs:0,maximumDelayMs:0}})
  const target = {messageId:'101',senderId:'22'}
  const group = (text: string) => ({replyToTrigger:true,replyTarget:target,messages:[{segments:[{type:'text' as const,text}]}]})
  const sends: {text:string;segments:Segment[]|undefined}[] = []
  const engine = new ConversationChat(store,async (_conversation,_signal,_dispatch,delivery) => {
    await delivery!.intermediate!({...group('First'),replyToTrigger:firstQuote},'one')
    expect(store.db.prepare("SELECT state FROM tasks WHERE id='batch'").get()?.state).toBe('generating')
    expect(store.getMeta('behavior.delivered.batch',false)).toBe(false)
    return group('Last')
  },transport(async (_route,text,identity,segments) => {sends.push({text,segments});return identity}),{allowed:()=>true})
  cleanup.push(() => engine.close())
  store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES('batch',?,'queued',1,?)")
    .run(conversation,JSON.stringify({target:'44/22',type:'group',mention:false,messageIds:[]}))
  engine.wake(conversation)
  await expect.poll(() => engine.busy).toBe(false)
  expect(sends[0]?.segments?.map(segment => segment.type)).toEqual(firstQuote ? ['reply','at','text','text'] : ['text'])
  expect(sends[1]?.segments).toEqual([{type:'text',data:{text:'Last'}}])
  expect(store.db.prepare("SELECT state FROM tasks WHERE id='batch'").get()?.state).toBe('sent')
})
