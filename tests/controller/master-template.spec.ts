/** Configured platform owners are frozen as prompt data independently of the current chat participant. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../src/store.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { publishMasterProfile, resolveMasterTemplate, captureMasterTemplate } from '../../src/master-template.ts'
import { activeChatPreset, chatPresetLayers, chatPresetsSchema, chatScenes } from '../../src/chat-presets.ts'
import { createMikuChatPreset } from '../../src/miku-chat-preset.ts'
import { projectChatSettings } from '../../src/config.ts'
import { previewChatPrompts } from '../../src/prompt-preview.ts'
import { chatPreparation } from '../../src/conversation-context.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { AttachmentStore } from '../../src/attachments.ts'

const disposers: (() => void)[] = []
afterEach(() => { for (const dispose of disposers.splice(0).reverse()) dispose() })
function fixture() {
  const store = new Store(':memory:'); disposers.push(() => { store.close() })
  new MemoryIdentities(store).register({ conversation: 'external-peer', namespace: 'fixture', platform: 'qq', adapter: 'qq', kind: 'private', peer: '99999' })
  new MemoryIdentities(store).register({ conversation: 'internal-peer', namespace: 'debug', platform: 'internal', adapter: 'internal', kind: 'private', peer: 'internal:owner' })
  store.db.prepare('INSERT INTO adapter_plugins VALUES(?,?,?)').run('qq', 1, JSON.stringify({ ownerAccount: '10001' }))
  publishMasterProfile(store, 'qq', { account: '10001', nickname: '主人昵称', platform: 'QQ' })
  return store
}
function macroPreset() {
  const preset = createMikuChatPreset()
  for (const scene of chatScenes) preset.scenes[scene].blocks[0]!.content = '{{Master}} / {{literal}}'
  return preset
}

it('uses the configured account instead of the conversation peer, and keeps internal chats as Master', () => {
  const store = fixture()
  expect(resolveMasterTemplate(store, 'external-peer')).toBe('主人昵称（QQ：10001）')
  expect(resolveMasterTemplate(store, 'internal-peer')).toBe('Master')
})

it('renders Master once in ordinary and required static blocks for all four scenes', () => {
  const preset = macroPreset()
  for (const scene of chatScenes) {
    const builtin = preset.scenes[scene].blocks.find(block => block.kind === 'builtin')!
    builtin.content = 'owner={{Master}}'
  }
  const value = chatPresetsSchema.parse({ activeId: preset.id, presets: [preset] })
  for (const scene of chatScenes) {
    const layers = chatPresetLayers(activeChatPreset(value, scene), { Master: '昵称{{Master}}（QQ：10001）' })
    expect(layers.static[0]?.content).toBe('昵称{{Master}}（QQ：10001） / {{literal}}')
    expect(layers.static).toContainEqual({ role: 'system', content: 'owner=昵称{{Master}}（QQ：10001）' })
  }
})

it('does not resolve unused, disabled, active-only or manager-note tokens', () => {
  const store = fixture(), preset = createMikuChatPreset()
  store.db.prepare("UPDATE adapter_plugins SET config='{}' WHERE id='qq'").run()
  const ordinary = preset.scenes.owner_private.blocks.find(block => block.kind === 'message')!
  if (ordinary.kind === 'message') { ordinary.enabled = false; ordinary.content = '{{Master}}' }
  const builtin = preset.scenes.owner_private.blocks.find(block => block.kind === 'builtin')!
  if (builtin.kind === 'builtin') builtin.note = '{{Master}}'
  expect(captureMasterTemplate(store, 'external-peer', activeChatPreset({ activeId: preset.id, presets: [preset] }))).toBeNull()
})

it('rejects missing accounts, unavailable profiles and profiles for another configured owner', () => {
  const store = fixture()
  publishMasterProfile(store, 'qq', null)
  expect(() => resolveMasterTemplate(store, 'external-peer')).toThrow(expect.objectContaining({ code: 'MASTER_PROFILE_UNAVAILABLE' }))
  publishMasterProfile(store, 'qq', { account: '20002', nickname: 'Wrong account', platform: 'QQ' })
  expect(() => resolveMasterTemplate(store, 'external-peer')).toThrow(expect.objectContaining({ code: 'MASTER_PROFILE_UNAVAILABLE' }))
  store.db.prepare("UPDATE adapter_plugins SET config='{}' WHERE id='qq'").run()
  expect(() => resolveMasterTemplate(store, 'external-peer')).toThrow(expect.objectContaining({ code: 'MASTER_ACCOUNT_NOT_CONFIGURED' }))
  expect(() => resolveMasterTemplate(store, 'unregistered')).toThrow(expect.objectContaining({ code: 'MASTER_ADAPTER_MISSING' }))
})

it('keeps draft previews independent of real adapter profile data', () => {
  const store = fixture(), settings = store.settings(), preset = macroPreset()
  settings.chatPresets = { activeId: preset.id, presets: [preset] }
  const preview = previewChatPrompts({ value: projectChatSettings(settings), scene: 'group' })
  expect(preview.static[0]?.content).toBe('{{Master}} / {{literal}}')
  expect(JSON.stringify(preview)).not.toContain('主人昵称')
})

it('rebuilds only a window whose rendered Master label changes', async () => {
  const store = fixture(), settings = store.settings(), preset = macroPreset()
  settings.chatPresets = { activeId: preset.id, presets: [preset] }; store.saveSettings(settings)
  store.append({ id: 'input', conversation: 'external-peer', selfId: 'bot', sender: '99999', name: 'Other person', time: 1,
    direction: 'in', segments: [{ type: 'text', data: { text: 'Hello' } }] })
  const generations: number[] = []
  for (const id of ['first', 'second']) {
    const request = await chatPreparation(store, { image: async () => '' }, 'external-peer', () => [], undefined, undefined, undefined,
      { id, cutoff: store.messageSequence('external-peer'), epoch: 0 }, state => { generations.push(state.generation) })({ model: 'fixture', messages: [] })
    expect(JSON.stringify(request)).toContain(id === 'first' ? '主人昵称' : '更新昵称')
    store.closeChatTurn(id)
    publishMasterProfile(store, 'qq', { account: '10001', nickname: '更新昵称', platform: 'QQ' })
  }
  expect(generations).toEqual([1, 2])
})

it('retains the captured nickname across continuation and reopening SQLite', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'master-frozen-')), filename = join(directory, 'state.sqlite')
  disposers.push(() => { rmSync(directory, { recursive: true, force: true }) })
  let store = new Store(filename)
  let closed = false
  disposers.push(() => { if (!closed) store.close() })
  new MemoryIdentities(store).register({ conversation: 'external-peer', namespace: 'fixture', platform: 'qq', adapter: 'qq', kind: 'private', peer: '99999' })
  store.db.prepare('INSERT INTO adapter_plugins VALUES(?,?,?)').run('qq', 1, JSON.stringify({ ownerAccount: '10001' }))
  publishMasterProfile(store, 'qq', { account: '10001', nickname: '原昵称', platform: 'QQ' })
  const preset = macroPreset(), settings = store.settings()
  settings.chatPresets = { activeId: preset.id, presets: [preset] }; settings.eventMemory.enabled = false; store.saveSettings(settings)
  store.append({ id: 'input', conversation: 'external-peer', selfId: 'bot', sender: '99999', name: 'Other person', time: 1,
    direction: 'in', segments: [{ type: 'text', data: { text: 'Hello' } }] })
  const abort = new AbortController(), metadata = new SqliteMetadata(store.db)
  const generate = createChatGenerator(store, metadata, new AttachmentStore(store, directory), { execute: async (_run, options) => {
    const first = await options.prepare!({ model: 'fixture', messages: [] })
    expect(JSON.stringify(first)).toContain('原昵称（QQ：10001）')
    publishMasterProfile(store, 'qq', { account: '10001', nickname: '新昵称', platform: 'QQ' })
    expect(JSON.stringify(await options.prepare!({ model: 'fixture', messages: [] }))).toContain('原昵称（QQ：10001）')
    abort.abort(new Error('fixture shutdown')); throw abort.signal.reason
  } }, 8)
  await expect(generate('external-peer', abort.signal, 'frozen-master')).rejects.toThrow('fixture shutdown')
  store.close(); closed = true; store = new Store(filename, 5000, false); closed = false
  const resumed = createChatGenerator(store, new SqliteMetadata(store.db), new AttachmentStore(store, directory), { execute: async (_run, options) => {
    const request = JSON.stringify(await options.prepare!({ model: 'fixture', messages: [] }))
    expect(request).toContain('原昵称（QQ：10001）'); expect(request).not.toContain('新昵称')
    return JSON.stringify({ is_main_text: true, reply: { brief: '', messages: ['Hello'] } })
  } }, 8)
  await expect(resumed('external-peer', new AbortController().signal, 'frozen-master')).resolves.toEqual(['Hello'])
})
