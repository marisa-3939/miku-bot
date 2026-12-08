/** Prompt migration and revision-bound configuration preserve historical data and model inputs. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/store.ts'
import { migratePromptSettings, readFrozenSettings } from '../../src/prompt-migration.ts'
import { legacyChatPresetsSchema } from '../../src/legacy-chat-presets.ts'
import { settingsSchema, projectChatSettings } from '../../src/config.ts'
import { createLegacyMikuChatPreset as createMikuChatPreset } from '../../src/miku-chat-preset.ts'
import { functionalPromptCatalog, functionalPromptsSchema, renderPrompt } from '../../src/functional-prompts.ts'
import { inspectFunctionalPrompts, verifyFunctionalPrompts } from '../../scripts/verify-functional-prompts.ts'
import { previewChatPrompts } from '../../src/prompt-preview.ts'
import { ConsoleService } from '../../src/console-service.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { SqliteMetadata } from '../../src/metadata.ts'

const disposers: (() => void)[] = []
afterEach(() => { for (const dispose of disposers.splice(0).reverse()) dispose() })
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'miku-prompt-migration-'))
  disposers.push(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}
function legacy() {
  const { functionalPrompts: _new, ...value } = settingsSchema.parse({})
  const preset = createMikuChatPreset()
  preset.blocks.splice(0, 3, { id: preset.blocks[0]!.id, name: 'Original', kind: 'message', enabled: false,
    role: 'system', content: '{{persona}} / {{persona}}' })
  return { ...value, persona: '$& 原人设 {{literal}}', chatPresets: { activeId: preset.id, presets: [preset] } }
}

it('embeds literal persona text into disabled blocks and keeps an independent new companion preset', () => {
  const old = legacy(), result = migratePromptSettings(old)
  expect(result).not.toHaveProperty('persona')
  expect(result.chatPresets.presets[0]).toEqual({ ...old.chatPresets.presets[0], blocks: [
    { ...old.chatPresets.presets[0]!.blocks[0], content: `${old.persona} / ${old.persona}` }, old.chatPresets.presets[0]!.blocks[1],
  ] })
  expect(legacyChatPresetsSchema.parse(result.chatPresets).presets.at(-1)?.blocks).toContainEqual(expect.objectContaining({ name: '原人设补充资料', content: old.persona }))
  expect(result.chatPresets.activeId).not.toBe(old.chatPresets.activeId)
  expect(readFrozenSettings(old).chatPresets.activeId).toBe(old.chatPresets.activeId)
  expect(old.chatPresets.presets[0]!.blocks[0]).toHaveProperty('content', '{{persona}} / {{persona}}')
})

it('retains presets without macros and accommodates all sixteen legacy alternatives', () => {
  const old = legacy()
  old.chatPresets.presets = Array.from({ length: 16 }, () => ({ ...createMikuChatPreset('self-contained') }))
  old.chatPresets.activeId = old.chatPresets.presets[0]!.id
  const result = migratePromptSettings(old)
  expect(result.chatPresets.presets).toHaveLength(17)
  expect(result.chatPresets.presets.slice(0, 16)).toEqual(old.chatPresets.presets)
  expect(migratePromptSettings({}).chatPresets.presets).toHaveLength(1)
})

it('migrates schema 13 once and retains message, attachment and request bodies byte-for-byte', () => {
  const path = join(directory(), 'controller.sqlite'), seed = new Store(path), old = legacy()
  seed.setMeta('settings', old)
  seed.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run('call', 'chat', null, 1, 'completed', '{"request":"unchanged"}')
  seed.append({ id: 'message', conversation: 'internal:companion', selfId: 'bot', sender: 'owner', name: 'Owner', time: 1, direction: 'in', segments: [] })
  seed.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?)').run('file', 'internal:companion', 'retained-path', 'a.txt', 'text/plain', 1, 'x')
  seed.db.exec('DROP TABLE memory_gaps; DROP TABLE memory_progress; PRAGMA user_version=13'); seed.close()
  let store = new Store(path, 5000, false)
  const migrated = store.settings(), revision = store.settingsRevision()
  expect(store.getMeta('migration.prompt-settings.v13', null)).toEqual(old)
  expect(store.db.prepare('SELECT body FROM calls').get()?.body).toBe('{"request":"unchanged"}')
  expect(store.db.prepare('SELECT path FROM attachments').get()?.path).toBe('retained-path')
  expect(store.context('internal:companion')).toHaveLength(1)
  store.close(); store = new Store(path, 5000, false)
  try { expect(store.settings()).toEqual(migrated); expect(store.settingsRevision()).toBe(revision) }
  finally { store.close() }
})

it('rolls back failed expansion without advancing schema or overwriting source settings', () => {
  const path = join(directory(), 'controller.sqlite'), seed = new Store(path), old = legacy()
  old.persona = 'x'.repeat(20000)
  seed.setMeta('settings', old); seed.db.exec('DROP TABLE memory_gaps; DROP TABLE memory_progress; PRAGMA user_version=13'); seed.close()
  expect(() => new Store(path, 5000, false)).toThrow()
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(13)
    expect(JSON.parse(String(database.prepare("SELECT value FROM meta WHERE key='settings'").get()?.value))).toEqual(old)
  } finally { database.close() }
})

it('rejects stale chat and model saves, preserves unrelated fields and makes no model calls', async () => {
  const store = new Store(':memory:'); disposers.push(() => { store.close() })
  const availability = new ModelAvailability(new SqliteMetadata(store.db), [store.settings().chatInference.chat.model], {
    quotaCooldownMs: 1, listingRefreshMs: 1, missingRefreshMs: 1, gatewayCooldownMs: 1 })
  const service = new ConsoleService(store, { availability, status: { connected: false, onebotPort: null, enabled: false, maintenanceActive: false } })
  const first = await service.chatSettings()
  const changed = await service.saveChatSettings({ revision: first.revision, value: { ...first.value, functionalPrompts: { 'memory-search': '检索策略 A' } } })
  expect(changed.revision).toBe(first.revision + 1)
  await expect(service.saveChatSettings({ revision: first.revision, value: first.value })).rejects.toMatchObject({ code: 'SETTINGS_CONFLICT' })
  const model = { chatInference: store.settings().chatInference, chatRequestBudget: 4 }
  await expect(service.saveModelSettings({ revision: first.revision, value: model })).rejects.toMatchObject({ code: 'SETTINGS_CONFLICT' })
  await service.saveModelSettings({ revision: changed.revision, value: model })
  expect(store.settings().functionalPrompts['memory-search']).toBe('检索策略 A')
  expect(() => functionalPromptsSchema.parse({ 'format-repair': 'override' })).toThrow()
  expect(store.calls()).toEqual([])
})

it('renders editable policies literally and keeps protocol requirements outside their overrides', () => {
  const policies = { 'memory-search': 'literal {{value1}} $&', 'memory-thaw': 'custom thaw' }
  const text = renderPrompt('memory-reply', { scene: 'owner_private', searches: 0, final: '', identityContext: '[]' }, policies)
  expect(text).toContain('literal {{value1}} $&')
  expect(text).toContain('custom thaw')
  expect(text).toContain('miku-memory-v1')
  expect(() => renderPrompt('memory-reply')).toThrow('Missing prompt variable')
  const values = projectChatSettings(settingsSchema.parse({ functionalPrompts: policies }))
  const preview = previewChatPrompts({ value: values, scene: 'owner_private' })
  expect(preview.history.map(item => 'kind' in item ? item.kind : item.id)).toEqual(['conversation-history-placeholder','quote-material','person-material','selected-incoming-placeholder','emotion-state'])
  expect(functionalPromptCatalog(policies).find(block => block.id === 'memory-search')?.content).toBe(policies['memory-search'])
  expect(functionalPromptCatalog(policies).find(block => block.id === 'event-links')?.editable).toBe(false)
  expect(functionalPromptCatalog().filter(block => block.editable)).toHaveLength(12)
  for (const id of ['story-mode','story-diary','story-explicit']) expect(functionalPromptCatalog().find(block=>block.id===id)).toMatchObject({editable:true, group: { zh: '故事模式' }})
  expect(functionalPromptCatalog().find(block => block.id === 'sticker-analysis')).toMatchObject({ editable: false, layer: 'background' })
  expect(functionalPromptCatalog().find(block => block.id === 'sticker-description')).toMatchObject({ editable: true, layer: 'background' })
})

it('requires registered instructions and complete catalog entries in the executed source check', async () => {
  expect(inspectFunctionalPrompts("const x = { role: 'system', content: 'hidden instruction' }", 'bad.ts')).toHaveLength(1)
  expect(inspectFunctionalPrompts("renderPrompt('undeclared')", 'bad.ts')).toHaveLength(1)
  expect(inspectFunctionalPrompts('const x = { "role": "system" as const, "content": "hidden" as const }', 'bad.ts')).toHaveLength(1)
  expect(inspectFunctionalPrompts('const x = { description: "hidden tool instruction", parameters: {} }', 'bad.ts')).toHaveLength(1)
  await verifyFunctionalPrompts()
})
