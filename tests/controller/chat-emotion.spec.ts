/** Mood integration covers counted requests, real window retention and terminal acknowledgements. */
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { Store } from '../../src/store.ts'
import { ChatEmotion, emotionDimensions, parseEmotionDelta } from '../../src/chat-emotion.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { ModelScheduler } from '../../src/scheduler.ts'
import { CountedInference, requestSchema } from '../../src/counted-inference.ts'
import { AgentRunner } from '../../src/agent-runner.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { ConversationChat } from '../../src/chat-engine.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { toolsFor } from '../../src/tool-registry.ts'
import { prepareChatWindow } from '../../src/chat-window.ts'
import { projectConversationHistory } from '../../src/conversation-context.ts'
import { readWindowEntries } from '../../src/window-entries.ts'
import { BotError } from '../../src/config.ts'
import type { SpeechSynthesis } from '../../src/speech.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
function database() { const store = new Store(':memory:'); cleanup.push(() => store.close()); return store }
function register(store: Store, conversation = 'chat', namespace = 'main') {
  const identities = new MemoryIdentities(store)
  identities.register({ conversation, namespace, platform: 'internal', adapter: 'internal', kind: 'private', peer: 'owner' })
  identities.owner(namespace, 'internal', 'owner')
}
let receipt = 0
function append(store: Store, conversation = 'chat', system = false) {
  store.append({ id: `receipt-${++receipt}`, conversation, selfId: 'miku', sender: 'owner', name: 'Owner', time: receipt,
    direction: 'in', segments: [{ type: system ? 'system' : 'text', data: { text: 'Synthetic input' } }] })
}

it.each(emotionDimensions)('accumulates %s in hundredths across zero and clamps both endpoints', dimension => {
  const store = database(), mood = new ChatEmotion(store)
  register(store)
  for (const [index, value] of [-0.01, 0.29, 10, -10].entries()) {
    mood.stage('chat', `d${index}`, 0, 'silent', { [dimension]: value })
    mood.settle('chat', `d${index}`, 'silent')
    expect(mood.state('chat').values[dimension]).toBe([-1, 28, 500, -500][index])
  }
  mood.settle('chat', 'd3', 'silent')
  expect(mood.state('chat').revision).toBe(4)
})

it.each([{ 开心: 0.001 }, { 开心: 10.01 }, { 开心: '1' }, { 开心: 0.1, unknown: 0.2 }, null, [], { 兴趣: Infinity }])(
  'discards the complete invalid delta %j while accepting empty metadata', raw => {
    expect(parseEmotionDelta(raw).invalid).toBe(true)
    expect(parseEmotionDelta(undefined)).toEqual({ delta: {}, invalid: false })
    expect(parseEmotionDelta({})).toEqual({ delta: {}, invalid: false })
  })

it('shares formal mood, serializes staged changes and isolates cleared/debug generations', () => {
  const store = database(), mood = new ChatEmotion(store)
  register(store); register(store, 'other'); register(store, 'debug', 'debug:debug')
  mood.stage('chat', 'first', 0, 'silent', { 开心: 0.01 })
  mood.stage('other', 'second', 0, 'silent', { 开心: 0.02 })
  mood.settle('other', 'second', 'silent'); mood.settle('chat', 'first', 'silent')
  expect(mood.state('other').values.开心).toBe(3)
  mood.stage('debug', 'third', 0, 'silent', { 开心: -1 })
  mood.settle('debug', 'third', 'silent')
  expect(mood.state('debug').values.开心).toBe(-100)
  mood.stage('chat', 'stale', 0, 'silent', { 开心: 1 })
  store.clearContext('chat'); mood.settle('chat', 'stale', 'silent')
  expect(mood.state('chat').values.开心).toBe(3)
  store.clearContext('debug')
  expect(mood.state('debug').values.开心).toBe(0)
})

it('counts only same-conversation real receipts and consumes one snapshot after a long backlog', async () => {
  const store = database(), mood = new ChatEmotion(store)
  register(store)
  const prepare = async (id: string) => {
    const cutoff = store.messageSequence('chat'), emotion = mood.capture('chat', id, store.contextEpoch('chat'), cutoff)
    return prepareChatWindow(store, { id, conversation: 'chat', epoch: store.contextEpoch('chat'), cutoff, fingerprint: id === 'rebuild' ? 'new' : 'same',
      config: { retainedMessages: 4, refreshAtMessages: 256 }, augmentation: { now: 100, targets: [], proactive: false, settings: store.settings(), emotion } },
    async messages => messages.map(message => projectConversationHistory([message])[0]!), () => ({ prefix: [], suffix: [] }))
  }
  append(store)
  const first = await prepare('first')
  expect(first.entries?.at(-1)?.kind).toBe('emotion')
  expect(mood.capture('chat', 'unpublished', 0, store.messageSequence('chat')).append).toBe(true)
  store.transaction(() => mood.publish('first'))
  for (let i = 0; i < 31; i++) { append(store); append(store, 'other'); append(store, 'chat', true) }
  expect(mood.capture('chat', 'below', 0, store.messageSequence('chat')).append).toBe(false)
  append(store)
  const second = await prepare('second')
  expect(second.entries?.filter(entry => entry.kind === 'emotion')).toHaveLength(2)
  store.transaction(() => mood.publish('second'))
  for (let i = 0; i < 100; i++) append(store)
  const backlog = await prepare('backlog')
  expect(backlog.entries?.filter(entry => entry.kind === 'emotion')).toHaveLength(3)
  store.transaction(() => mood.publish('backlog'))
  const rebuild = await prepare('rebuild')
  expect(rebuild.count).toBe(4)
  expect(rebuild.entries?.filter(entry => entry.kind === 'emotion').map(entry => entry.id)).toEqual(['backlog'])
  expect(readWindowEntries(store, 'chat')?.filter(entry => entry.kind === 'emotion')).toHaveLength(1)
  expect(mood.capture('chat', 'after', 0, store.messageSequence('chat')).append).toBe(false)
  expect((await prepare('rebuild')).messages).toEqual(rebuild.messages)
})

type NativeCall = { id: string; type: 'function'; function: { name: string; arguments: string } }
async function runtime(script: (index: number) => string | NativeCall[], speech?: SpeechSynthesis, root = 'unused-emotion-fixture') {
  const store = database(), metadata = new SqliteMetadata(store.db), requests: unknown[] = []
  store.setMeta('role.local-runtime', 'e'.repeat(64))
  store.saveSettings({ ...store.settings(), enabled: true, coalesceMs: 0, chatRetry: { offsetsMs: [1, 2, 3] },
    eventMemory: { ...store.settings().eventMemory, enabled: false }, chatDelivery: { minimumDelayMs: 0, maximumDelayMs: 0 } })
  register(store); append(store)
  const model = store.settings().chatInference.chat.model
  const availability = new ModelAvailability(metadata, [model], { quotaCooldownMs: 1000, listingRefreshMs: 1000, missingRefreshMs: 1000, gatewayCooldownMs: 1000 })
  const scheduler = new ModelScheduler(availability); cleanup.push(() => scheduler.close())
  const inference = new CountedInference(scheduler, { gatewayURL: 'http://127.0.0.1:1/v1', apiKey: '', timeoutMs: 1000, maxRequestBytes: 4194304, maxResponseBytes: 1048576 }, {
    complete: async body => {
      requests.push(body)
      expect(store.getMeta('chat.emotion.cursor.chat', null)).not.toBeNull()
      const output = script(requests.length - 1)
      return { id: `response-${requests.length}`, created: 1, model, choices: [{ index: 0, finish_reason: Array.isArray(output) ? 'tool_calls' : 'stop',
        message: { role: 'assistant', content: Array.isArray(output) ? null : output, ...(Array.isArray(output) ? { tool_calls: output } : {}) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
    },
  })
  const runner = new AgentRunner(metadata, inference, { runtimeVersion: 'e'.repeat(64), executionTimeoutMs: 10000, maxExecutionEvents: 100, contextLimit: 65536, outputLimit: 4096 })
  const generate = createChatGenerator(store, metadata, new AttachmentStore(store, root), runner, 8, undefined, undefined, undefined, speech)
  cleanup.push(() => toolsFor(store).close())
  return { store, generate, requests, mood: new ChatEmotion(store) }
}
const final = (delta: unknown = { 开心: 0.25 }) => JSON.stringify({ is_main_text: true, emotionDelta: delta, reply: { brief: 'ok', messages: ['One', 'Two'] } })
async function runEngine(f: Awaited<ReturnType<typeof runtime>>, send?: () => Promise<string>) {
  const observed: number[] = []
  const engine = new ConversationChat(f.store, f.generate, { kind: 'external', selfId: 'miku', owns: () => true, allowed: () => true,
    audioOutput: true, checkAudio: async () => {}, send: async (_route, _text, identity) => send ? send() : identity,
    committed: () => { observed.push(f.mood.state('chat').values.开心) } }, { allowed: () => true })
  cleanup.push(() => engine.close())
  f.store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES('turn','chat','queued',1,?)")
    .run(JSON.stringify({ target: 'owner', type: 'private', mention: false, messageIds: [] }))
  engine.wake('chat')
  await expect.poll(() => {
    const task = f.store.db.prepare("SELECT state FROM tasks WHERE id='turn'").get()?.state
    const delivery = f.store.db.prepare('SELECT state FROM chat_deliveries WHERE id=?').get('turn')?.state
    return /^(sent|skipped|failed|cancelled|unknown)$/.test(String(task)) || /^(failed|unknown)$/.test(String(delivery))
  }, { timeout: 4000 }).toBe(true)
  await expect.poll(() => engine.busy).toBe(false)
  return observed
}

it('retains raw deltas, strips delivery metadata and settles once after the final bubble', async () => {
  const f = await runtime(() => final())
  expect(await runEngine(f)).toEqual([0, 25])
  expect(f.store.context('chat').filter(message => message.direction === 'out').map(message => message.segments[0]?.data.text)).toEqual(['One', 'Two'])
  expect(JSON.stringify(f.store.calls())).toContain('emotionDelta')
  expect(requestSchema.parse(f.requests[0]).messages.filter(message => String(message.content).includes('Miku 当前情绪'))).toHaveLength(1)
})

it('completes explicit silence with an emotion delta and no outgoing messages', async () => {
  const f = await runtime(() => JSON.stringify({ is_main_text: false, emotionDelta: { 开心: -0.1 } }))
  expect(await runEngine(f)).toEqual([])
  expect(f.mood.state('chat').values.开心).toBe(-10)
})

it.each(['ONEBOT_REJECTED', 'ONEBOT_OUTCOME_UNKNOWN'])('keeps %s delivery from committing a staged delta', async code => {
  const f = await runtime(() => final())
  await runEngine(f, async () => { throw new BotError(code, code) })
  expect(f.mood.state('chat').revision).toBe(0)
})

it('delivers a valid body while rejecting its complete invalid emotion batch', async () => {
  const f = await runtime(() => final({ 开心: 0.5, 兴趣: 0.001 }))
  expect(await runEngine(f)).toEqual([0, 0])
  expect(f.requests).toHaveLength(1)
  expect(f.store.db.prepare("SELECT count(*) n FROM audit WHERE kind='chat_emotion_delta_rejected'").get()?.n).toBe(1)
})

it('ignores intermediate emotion and failed voice candidates before a successful final text', async () => {
  const f = await runtime(index => [
    JSON.stringify({ is_main_text: true, tools: ['send_voice'], emotionDelta: { 开心: 5 }, reply: { brief: '', messages: ['Preparing'] } }),
    [{ id: 'voice', type: 'function' as const, function: { name: 'send_voice', arguments: JSON.stringify({ text: 'こんにちは', emotionDelta: { 开心: 4 } }) } }],
    final({ 开心: -0.25 }),
  ][index]!, { speechConfigured: true, synthesize: async () => { throw new Error('Synthetic voice preparation failure') } })
  expect(await runEngine(f)).toEqual([0, 0, -25])
  expect(f.requests).toHaveLength(3)
  expect(f.mood.state('chat').revision).toBe(1)
})

it('settles terminal voice in its receipt transaction without another Chat request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'miku-emotion-'))
  cleanup.push(async () => {
    const child = relative(resolve(tmpdir()), resolve(root))
    if (isAbsolute(child) || child.startsWith('..') || !child.startsWith('miku-emotion-')) throw new Error('Unexpected cleanup target')
    await rm(root, { recursive: true, force: true })
  })
  const f = await runtime(index => index === 0 ? JSON.stringify({ is_main_text: false, tools: ['send_voice'] })
    : [{ id: 'voice', type: 'function', function: { name: 'send_voice', arguments: JSON.stringify({ text: 'こんにちは', emotionDelta: { 开心: 0.5 } }) } }],
  { speechConfigured: true, synthesize: async () => Buffer.from('RIFF synthetic WAV') }, root)
  expect(await runEngine(f)).toEqual([50])
  expect(f.requests).toHaveLength(2)
})
