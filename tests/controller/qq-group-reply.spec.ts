/** Group reply selection follows admitted inputs and frozen model work, without QQ or model traffic. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { BehaviorRuntime } from '../../src/behavior.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { parseQqGroupReply } from '../../src/qq-output.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { windowAccess } from '../../src/window-augmentation.ts'
import type { ChoiceResult } from '../../src/behavior-score.ts'
import type { RoleDispatcher } from '../../src/role-dispatcher.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
const conversation = 'qq:11:group:44'
const high: ChoiceResult = { quality: { meaningless: 0, junk: 0, advertisement: 0, chat: 0, important: 1 },
  intent: { no: 0, maybe: 0, yes: 0, important: 1 }, quietMs: 0, evidence: null }
const low: ChoiceResult = { ...high, quality: { meaningless: 0, junk: 0, advertisement: 1, chat: 0, important: 0 },
  intent: { no: 1, maybe: 0, yes: 0, important: 0 } }
const messages = ['第一句', '第二句', '第三句'].map(text => ({ segments: [{ type: 'text' as const, text }] }))
const qqReply = (replyToTrigger = true) => ({ version: 'qq-reply-v2', brief: '回复', replyToTrigger, messages })
function finalReply(memory = false, replyToTrigger = true) {
  const reply = memory ? { version: 'miku-memory-v1', reply: qqReply(replyToTrigger), memoryActions: { thaw: [] } } : qqReply(replyToTrigger)
  return JSON.stringify({ is_main_text: true, reply: { ...reply, behaviorActions: { nextTimer: { interval: 'off', motivation: 'rare' } } } })
}
function fixture(path = ':memory:') {
  const store = new Store(path)
  const settings = store.settings()
  store.saveSettings({ ...settings, enabled: true, chatRetry: { offsetsMs: [1, 2, 3] },
    behavior: { ...settings.behavior, scenes: { ...settings.behavior.scenes,
      group: { ...settings.behavior.scenes.group, defaultQuietMs: 0 } } } })
  new MemoryIdentities(store).register({ conversation, namespace: 'main', platform: 'qq', kind: 'group', peer: '44', adapter: 'qq' })
  const behavior = new BehaviorRuntime(store, { judge: async input => input.current.includes('"speaker":"33"') ? low : high },
    () => true, () => {}, Date.now, () => 0.5)
  let closed = false
  const close = async () => { if (closed) return; closed = true; await behavior.close(); store.close() }
  cleanups.push(close)
  const input = (id: string, sender = '22') => {
    store.append({ id, conversation, selfId: '11', sender, name: sender, time: Date.now(), direction: 'in',
      segments: [{ type: 'text', data: { text: `消息 ${id}` } }] })
    store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES(?,?,'queued',1,?)")
      .run(`${conversation}:${id}`, conversation, JSON.stringify({ target: `44/${sender}`, type: 'group', mention: false, messageIds: [id] }))
  }
  const admit = async () => {
    const admission = await behavior.incomingTurns.prepare(conversation, new AbortController().signal)
    expect(admission).not.toBeNull()
    return admission!.dispatch
  }
  return { store, behavior, input, admit, close }
}

it('requires a boolean choice and validates every message before accepting the group response', () => {
  expect(parseQqGroupReply(JSON.stringify(qqReply()))).toMatchObject({ replyToTrigger: true, messages })
  expect(parseQqGroupReply(JSON.stringify(qqReply(false)))).toMatchObject({ replyToTrigger: false })
  const { replyToTrigger: _choice, ...missing } = qqReply()
  for (const invalid of [missing, { ...qqReply(), replyToTrigger: 'true' }, { ...qqReply(), replyToTrigger: 1 },
    { ...qqReply(), messages: [...messages, { segments: [{ type: 'text', text: '' }] }] },
    { ...qqReply(), messages: [{ segments: [{ type: 'at', qq: '33' }] }] },
    { ...qqReply(), targetMessageId: '105' }, { ...qqReply(), version: 'qq-reply-v1' }])
    expect(() => parseQqGroupReply(JSON.stringify(invalid))).toThrow()
})

it.each([false, true])('selects the latest Laya-accepted message by received order, including memory=%s', async memoryEnabled => {
  const f = fixture()
  f.input('101', '22'); f.input('102', '33'); f.input('103', '55'); f.input('104', '22'); f.input('105', '33')
  const dispatch = await f.admit()
  // Actor grouping deliberately differs from receive order: choosing array.at(-1) would quote 103.
  expect(f.behavior.incomingTurns.read(dispatch)?.acceptedMessageIds).toEqual(['101', '104', '103'])
  let request = ''
  const runtime: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
    request = (await options.prepare!({ model: f.store.settings().chatInference.chat.model, messages: [] })).messages
      .map(message => String(message.content)).join('\n')
    f.input('106', '66')
    return finalReply(memoryEnabled)
  } }
  const metadata = new SqliteMetadata(f.store.db)
  const memory = memoryEnabled ? new MemoryRuntime(f.store, metadata, runtime, () => true) : undefined
  if (memory) cleanups.push(() => memory.close())
  const generated = await createChatGenerator(f.store, metadata, new AttachmentStore(f.store, 'unused-group-reply-media'),
    runtime, 8, undefined, memory)(conversation, new AbortController().signal, dispatch)
  expect(generated).toEqual({ messages, replyToTrigger: true, replyTarget: { messageId: '104', senderId: '22' } })
  expect(request).toContain('qq-reply-v2')
  expect(request).toContain('replyToTrigger')
  expect(request).toContain('"latest_message_id":"104"')
  expect(request).not.toContain('"latest_message_id":"105"')
  expect(request).not.toContain('"latest_message_id":"106"')
})

it('does not reuse an incoming target for a proactive group task', async () => {
  const f = fixture(); f.input('101'); await f.admit()
  const dispatch = 'timer:next'
  f.store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES(?,?,'queued',1,?)")
    .run(dispatch, conversation, JSON.stringify({ target: '44/22', type: 'group', mention: true, messageIds: [],
      behavior: { trigger: 'timer', opportunity: dispatch } }))
  const runtime: Pick<RoleDispatcher, 'execute'> = { execute: async () => finalReply(false, false) }
  const generated = await createChatGenerator(f.store, new SqliteMetadata(f.store.db), new AttachmentStore(f.store, 'unused-group-reply-media'),
    runtime, 8)(conversation, new AbortController().signal, dispatch)
  expect(generated).toEqual({ messages, replyToTrigger: false, replyTarget: null })
})

it('does not treat a synthetic notification ID as a quotable QQ message', async () => {
  const f = fixture(); f.input('101'); f.input('poke:local-notice')
  const dispatch = await f.admit()
  const runtime: Pick<RoleDispatcher, 'execute'> = { execute: async () => finalReply() }
  const generated = await createChatGenerator(f.store, new SqliteMetadata(f.store.db), new AttachmentStore(f.store, 'unused-group-reply-media'),
    runtime, 8)(conversation, new AbortController().signal, dispatch)
  expect(generated).toMatchObject({ messages, replyTarget: null })
})

it('does not infer a target from history without a settled Laya admission', async () => {
  const f = fixture(); f.input('101')
  let request = ''
  const runtime: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
    request = (await options.prepare!({ model: f.store.settings().chatInference.chat.model, messages: [] })).messages
      .map(message => String(message.content)).join('\n')
    return finalReply()
  } }
  const generated = await createChatGenerator(f.store, new SqliteMetadata(f.store.db), new AttachmentStore(f.store, 'unused-group-reply-media'),
    runtime, 8)(conversation, new AbortController().signal, `${conversation}:101`)
  expect(generated).toMatchObject({ messages, replyTarget: null })
  expect(request).not.toContain('"latest_message_id":"101"')
})

it('keeps an admitted target explicit outside the retained window', async () => {
  const f = fixture(); f.input('101')
  for (let id = 200; id <= 340; id++) f.input(String(id), '33')
  const dispatch = await f.admit()
  expect(f.behavior.incomingTurns.read(dispatch)?.acceptedMessageIds).toEqual(['101'])
  let request = ''
  const runtime: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
    request = (await options.prepare!({ model: f.store.settings().chatInference.chat.model, messages: [] })).messages
      .map(message => String(message.content)).join('\n')
    return finalReply()
  } }
  const generated = await createChatGenerator(f.store, new SqliteMetadata(f.store.db), new AttachmentStore(f.store, 'unused-group-reply-media'),
    runtime, 8)(conversation, new AbortController().signal, dispatch)
  expect(generated).toMatchObject({ replyToTrigger: true, replyTarget: { messageId: '101', senderId: '22' } })
  expect(request).toContain('"latest_message_id":"101"')
  expect(request).toContain('"reply_target_id":"22"')
  expect(request).not.toContain('消息 101')
})

it('keeps a target outside the retained window after reopening SQLite', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qq-group-reply-'))
  cleanups.push(() => {
    const target = resolve(directory), root = resolve(tmpdir()) + sep
    if (!target.startsWith(root)) throw new Error('Fixture cleanup escaped its temporary root')
    rmSync(target, { recursive: true, force: true })
  })
  const path = join(directory, 'state.sqlite'), f = fixture(path)
  f.input('101')
  for (let id = 200; id <= 340; id++) f.input(String(id), '33')
  const dispatch = await f.admit()
  const abort = new AbortController()
  const stopped: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
    await options.prepare!({ model: f.store.settings().chatInference.chat.model, messages: [] })
    abort.abort(new Error('fixture restart')); throw abort.signal.reason
  } }
  await expect(createChatGenerator(f.store, new SqliteMetadata(f.store.db), new AttachmentStore(f.store, directory), stopped, 8)
    (conversation, abort.signal, dispatch)).rejects.toThrow('fixture restart')
  await f.close()
  const store = new Store(path, 5000, false)
  const behavior = new BehaviorRuntime(store, { judge: async () => high }, () => true, () => {})
  cleanups.push(async () => { await behavior.close(); store.close() })
  store.append({ id: '102', conversation, selfId: '11', sender: '99', name: 'Later', time: Date.now(), direction: 'in',
    segments: [{ type: 'text', data: { text: 'Arrived after restart' } }] })
  let request = ''
  const resumed: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
    request = (await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })).messages
      .map(message => String(message.content)).join('\n')
    return finalReply()
  } }
  const generated = await createChatGenerator(store, new SqliteMetadata(store.db), new AttachmentStore(store, directory), resumed, 8)
    (conversation, new AbortController().signal, dispatch)
  expect(generated).toMatchObject({ replyToTrigger: true, replyTarget: { messageId: '101', senderId: '22' } })
  expect(request).toContain('"latest_message_id":"101"')
  expect(request).toContain('"reply_target_id":"22"')
  expect(request).not.toContain('消息 101')
  expect(request).not.toContain('Arrived after restart')
},15000)

it('reads frozen legacy group work without requiring the new reply choice', async () => {
  const f = fixture(); f.input('101')
  const metadata = new SqliteMetadata(f.store.db), dispatch = 'legacy-group'
  const run = RoleRun.queuedChat(f.store, f.store.settings().chatRequestBudget, conversation)
  metadata.write(`chat.dispatch.v2.${dispatch}`, { conversation, runId: run.snapshot.id, epoch: 0,
    cutoff: f.store.messageSequence(conversation), settings: f.store.settings(), scene: 'group',
    contextProtocol: 2, contextNow: Date.now(), contextProactive: false, contextTargets: ['101'],
    contextAccess: windowAccess(f.store, conversation), planProtocol: 2, toolProtocol: true, protocol: 'legacy' })
  let request = ''
  const runtime: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
    request = (await options.prepare!({ model: f.store.settings().chatInference.chat.model, messages: [] })).messages
      .map(message => String(message.content)).join('\n')
    return JSON.stringify({ is_main_text: true, reply: { version: 'qq-reply-v1', brief: '旧回复', messages } })
  } }
  expect(await createChatGenerator(f.store, metadata, new AttachmentStore(f.store, 'unused-group-reply-media'), runtime, 8)
    (conversation, new AbortController().signal, dispatch)).toEqual(messages)
  expect(request).toContain('qq-reply-v1')
  expect(request).not.toContain('qq-reply-v2')
  expect(request).not.toContain('replyToTrigger')
})
