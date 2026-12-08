/** Frozen reply and background work retain policy text across settings edits and process restarts. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { companionOwner, companionBot, internalConversation } from '../../src/companion.ts'
import { activeChatPreset } from '../../src/chat-presets.ts'
import type { RoleDispatcher } from '../../src/role-dispatcher.ts'

const disposers: (() => void)[] = []
afterEach(() => { for (const dispose of disposers.splice(0).reverse()) dispose() })
function files(store: Store, content: string) {
  const settings = store.settings()
  for (const preset of settings.chatPresets.presets) for (const scene of Object.values(preset.scenes))
    for (const block of scene.blocks) if (block.kind === 'builtin' && block.functionId === 'files') block.content = content
  store.saveSettings(settings)
}
function seed(store: Store) {
  store.saveSettings({ ...store.settings(), enabled: true, functionalPrompts: { 'event-value': 'FROZEN_EVENTS_A' } })
  files(store, 'FROZEN_FILES_A')
  store.db.prepare('INSERT INTO companion_conversations VALUES(?,?,?,?,?,?,?)').run(internalConversation, 'internal',
    JSON.stringify({ participants: [{ id: companionOwner, external: [] }, { id: companionBot, external: [] }] }), 'main', 'Miku', 1, 'active')
  store.append({ id: 'incoming', conversation: internalConversation, sender: companionOwner, selfId: companionBot, name: 'Owner',
    direction: 'in', time: 1000, segments: [{ type: 'text', data: { text: 'Recorded frozen conversation' } }] })
}

it('keeps the original policies during continuation and uses new policies for the next dispatch', async () => {
  const store = new Store(':memory:'); disposers.push(() => { store.close() }); seed(store)
  const metadata = new SqliteMetadata(store.db), material = new AttachmentStore(store, 'unused-policy-fixture')
  const captured: string[] = []
  let first = true
  const runtime: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
    captured.push(JSON.stringify((await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })).messages))
    if (first) {
      first = false
      files(store, 'FILES_B')
      captured.push(JSON.stringify((await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })).messages))
    }
    return JSON.stringify({ is_main_text:true, reply:{ brief: '问候', messages: ['收到啦'] } })
  } }
  const generate = createChatGenerator(store, metadata, material, runtime, 8)
  await generate(internalConversation, new AbortController().signal, 'original')
  await generate(internalConversation, new AbortController().signal, 'next')
  expect(captured[0]).toContain('FROZEN_FILES_A')
  expect(captured[1]).toContain('FROZEN_FILES_A')
  expect(captured[1]).not.toContain('FILES_B')
  expect(captured[2]).toContain('FILES_B')
})

it('restores a pending dispatch with its captured policy values after reopening SQLite', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'miku-frozen-reply-')), path = join(directory, 'state.sqlite')
  disposers.push(() => { rmSync(directory, { recursive: true, force: true }) })
  let store = new Store(path); seed(store)
  const metadata = new SqliteMetadata(store.db), abort = new AbortController()
  const stop: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
    await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })
    files(store, 'FILES_B')
    abort.abort(new Error('owned fixture shutdown')); throw abort.signal.reason
  } }
  await expect(createChatGenerator(store, metadata, new AttachmentStore(store, directory), stop, 8)
    (internalConversation, abort.signal, 'persistent-dispatch')).rejects.toThrow('owned fixture shutdown')
  store.close(); store = new Store(path, 5000, false)
  try {
    const resume: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
      const request = JSON.stringify((await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })).messages)
      expect(request).toContain('FROZEN_FILES_A'); expect(request).not.toContain('FILES_B')
      return JSON.stringify({ is_main_text:true, reply:{ brief: '恢复', messages: ['收到啦'] } })
    } }
    await createChatGenerator(store, new SqliteMetadata(store.db), new AttachmentStore(store, directory), resume, 8)
      (internalConversation, new AbortController().signal, 'persistent-dispatch')
  } finally { store.close() }
})

it('retains background inference and prepared messages when an archived task is retried after restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'miku-frozen-memory-')), path = join(directory, 'state.sqlite')
  disposers.push(() => { rmSync(directory, { recursive: true, force: true }) })
  let store = new Store(path); seed(store)
  store.saveSettings({ ...store.settings(), chatRetry: { offsetsMs: [1,2,3] }, chatInference: {...store.settings().chatInference,eventExtraction:{model:null,reasoning:{mode:'custom',value:'high'}}} })
  let runtime = new MemoryRuntime(store, new SqliteMetadata(store.db), { execute: async () => { throw new Error('recorded failure') } }, () => true)
  runtime.syncContexts()
  await runtime.refresh({ id: 'window', conversation: internalConversation, epoch: 0, from: 1, through: 1,
    memory: { history: null, recent: [], gaps: [] }, messages: [{ role: 'user', content: 'Recorded material' }] })
  const row = store.db.prepare("SELECT id,body FROM memory_tasks WHERE kind='extract'").get()!
  const original = JSON.parse(String(row.body))
  expect(original.inference.eventExtraction.reasoningEffort).toBe('high')
  store.saveSettings({ ...store.settings(), chatInference: {...store.settings().chatInference,eventExtraction:{model:null,reasoning:{mode:'custom',value:'low'}}} })
  runtime.close(); store.close(); store = new Store(path, 5000, false)
  runtime = new MemoryRuntime(store, new SqliteMetadata(store.db), { execute: async (run, options) => {
    expect(run.snapshot.reasoningEffort).toBe('high')
    const request = JSON.stringify((await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })).messages)
    expect(request).toBe(JSON.stringify(original.messages))
    return JSON.stringify({ create: [], update: [], withdraw: [] })
  } }, () => true)
  try {
    runtime.retry(String(row.id)); await runtime.tick(1000)
    expect(store.db.prepare('SELECT state FROM memory_tasks WHERE id=?').get(String(row.id))?.state).toBe('completed')
    expect(activeChatPreset(store.settings().chatPresets).name).toBe('初音未来陪伴')
  } finally { runtime.close(); store.close() }
})
