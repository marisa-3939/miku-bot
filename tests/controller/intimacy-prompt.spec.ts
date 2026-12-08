/** The owner-private intimacy guidance stays shy, editable and absent from every other scene. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Store, SCHEMA_VERSION } from '../../src/store.ts'
import { settingsSchema } from '../../src/config.ts'
import { chatScenes, chatPresetLayers, activeChatPreset } from '../../src/chat-presets.ts'
import { createMikuChatPreset, createLegacyMikuChatPreset, insertOwnerPrivateIntimacy,
  ownerPrivateIntimacyBlockName, ownerPrivateIntimacyPrompt } from '../../src/miku-chat-preset.ts'
import { migrateOwnerPrivateIntimacy } from '../../src/prompt-migration.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function path() {
  const root = mkdtempSync(join(tmpdir(), 'miku-intimacy-'))
  roots.push(root)
  return join(root, 'controller.sqlite')
}
const intimacy = (blocks: readonly { kind: string; name?: string; content?: string }[]) =>
  blocks.filter(block => block.kind === 'message' && (block.name === ownerPrivateIntimacyBlockName || block.content === ownerPrivateIntimacyPrompt))

it('installs shy-but-explicit owner guidance once, before required functions and never in other scenes', () => {
  const preset = createMikuChatPreset(), owner = preset.scenes.owner_private.blocks
  expect(intimacy(owner)).toHaveLength(1)
  expect(owner.findIndex(block => block.kind === 'builtin')).toBe(owner.length - 5)
  expect(owner[owner.length - 5 - 1]).toMatchObject({ kind: 'message', name: ownerPrivateIntimacyBlockName, role: 'system', enabled: true })
  for (const scene of chatScenes.filter(scene => scene !== 'owner_private')) {
    expect(intimacy(preset.scenes[scene].blocks)).toHaveLength(0)
    expect(preset.scenes[scene].blocks.map(block => block.content)).not.toContain(ownerPrivateIntimacyPrompt)
  }
  expect(insertOwnerPrivateIntimacy(owner)).toBe(owner)
  expect(insertOwnerPrivateIntimacy(insertOwnerPrivateIntimacy(owner))).toBe(owner)
  const rendered = JSON.stringify(chatPresetLayers(activeChatPreset({ activeId: preset.id, presets: [preset] })).static)
  expect(rendered).toContain('害羞是常态')
  expect(rendered).toContain('用直白的词')
})

it('keeps the historical layout and the plain character material free of intimacy text', () => {
  const legacy = createLegacyMikuChatPreset()
  expect(JSON.stringify(legacy)).not.toContain(ownerPrivateIntimacyPrompt)
  expect(createLegacyMikuChatPreset().blocks.map(block => block.kind)).toEqual(['message', 'message', 'message', 'history'])
})

it('adds the block to saved owner-private scenes once while preserving administrator text and other scenes', () => {
  const value = settingsSchema.parse({})
  const preset = value.chatPresets.presets[0]!
  for (const scene of chatScenes) if (scene !== 'owner_private')
    preset.scenes[scene].blocks[0]!.content = `KEPT_${scene}`
  preset.scenes.owner_private.blocks[0]!.content = '管理员写的开场'
  preset.scenes.owner_private.blocks = preset.scenes.owner_private.blocks.filter((_block, index) => index !== 3)
  const before = structuredClone(value)
  const { settings, changedScenes } = migrateOwnerPrivateIntimacy(value)
  expect(changedScenes).toBe(1)
  expect(intimacy(settings.chatPresets.presets[0]!.scenes.owner_private.blocks)).toHaveLength(1)
  expect(settings.chatPresets.presets[0]!.scenes.owner_private.blocks[0]!.content).toBe('管理员写的开场')
  for (const scene of chatScenes.filter(scene => scene !== 'owner_private'))
    expect(settings.chatPresets.presets[0]!.scenes[scene]).toEqual(before.chatPresets.presets[0]!.scenes[scene])
  const again = migrateOwnerPrivateIntimacy(settings)
  expect(again.changedScenes).toBe(0)
  expect(again.settings).toEqual(settings)
})

it('skips a full owner-private scene instead of exceeding the block limit', () => {
  const value = settingsSchema.parse({})
  const scene = value.chatPresets.presets[0]!.scenes.owner_private
  scene.blocks = scene.blocks.filter(block => block.kind !== 'message' || block.name !== ownerPrivateIntimacyBlockName)
  while (scene.blocks.length < 37) scene.blocks.push({ id: randomUUID() as typeof scene.blocks[number]['id'],
    kind: 'message', name: `Extra ${scene.blocks.length}`, enabled: true, role: 'system', content: '填充' })
  const { changedScenes } = migrateOwnerPrivateIntimacy(value)
  expect(changedScenes).toBe(0)
  expect(scene.blocks).toHaveLength(37)
})

it('migrates a schema 38 installation once with backup evidence and a new settings revision', () => {
  const filename = path(), seed = new Store(filename)
  const settings = seed.settings()
  settings.chatPresets.presets[0]!.scenes.owner_private.blocks =
    settings.chatPresets.presets[0]!.scenes.owner_private.blocks.filter(block => block.kind !== 'message' || block.name !== ownerPrivateIntimacyBlockName)
  seed.saveSettings(settings)
  const original = seed.settings(), revision = seed.settingsRevision()
  seed.db.exec('PRAGMA user_version=38')
  seed.close()
  const migrated = new Store(filename, 5000, false)
  let rewritten: typeof original = original
  try {
    expect(migrated.db.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    expect(migrated.settingsRevision()).toBe(revision + 1)
    expect(migrated.getMeta('migration.owner-private-intimacy.v38', null)).toEqual(original)
    rewritten = migrated.settings()
    expect(intimacy(rewritten.chatPresets.presets[0]!.scenes.owner_private.blocks)).toHaveLength(1)
    expect(JSON.parse(String(migrated.db.prepare("SELECT body FROM audit WHERE kind='owner_private_intimacy_migration' ORDER BY seq DESC LIMIT 1").get()!.body)))
      .toEqual({ from: 38, changedScenes: 1, automaticReplay: false })
  } finally { migrated.close() }
  const again = new Store(filename, 5000, false)
  try { expect(again.settings()).toEqual(rewritten); expect(again.settingsRevision()).toBe(revision + 1) } finally { again.close() }
})

it('rolls back an unreadable source settings record without advancing the schema', () => {
  const filename = path(), seed = new Store(filename)
  seed.setMeta('settings', { chatPresets: { activeId: 'not-a-uuid', presets: [] } })
  seed.db.exec('PRAGMA user_version=38')
  seed.close()
  expect(() => new Store(filename, 5000, false)).toThrow()
  const database = new DatabaseSync(filename, { readOnly: true })
  try {
    expect(database.prepare('PRAGMA user_version').get()!.user_version).toBe(38)
    expect(JSON.parse(String(database.prepare("SELECT value FROM meta WHERE key='settings'").get()!.value)))
      .toEqual({ chatPresets: { activeId: 'not-a-uuid', presets: [] } })
  } finally { database.close() }
})
