/** Scene edits preserve frozen requests and keep manager metadata out of model inputs. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BehaviorRuntime } from '../../src/behavior.ts'
import { Store, SCHEMA_VERSION } from '../../src/store.ts'
import { createMikuChatPreset, createLegacyMikuChatPreset } from '../../src/miku-chat-preset.ts'
import { chatPresetSchema, chatScenes, activeChatPreset, chatPresetLayers } from '../../src/chat-presets.ts'
import { settingsSchema, frozenSettingsSchema, projectChatSettings } from '../../src/config.ts'
import { previewChatPrompts } from '../../src/prompt-preview.ts'
import { parseChatMessages } from '../../src/chat-output.ts'
import { parseQqReply } from '../../src/qq-output.ts'
import { resolveChatScene, MemoryIdentities } from '../../src/memory-identities.ts'
import { chatPreparation } from '../../src/conversation-context.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { SqliteMetadata } from '../../src/metadata.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose() })
function store() { const value = new Store(':memory:'); cleanup.push(() => { value.close() }); return value }
function withStore<T>(filename: string, use: (database: Store) => T): T {
  const database = new Store(filename, 5000, false)
  try { return use(database) } finally { database.close() }
}
function path() {
  const directory = mkdtempSync(join(tmpdir(), 'miku-scenes-'))
  cleanup.push(() => { rmSync(directory, { recursive: true, force: true }) })
  return join(directory, 'controller.sqlite')
}
function register(database: Store, conversation = 'scene-chat') {
  const identities = new MemoryIdentities(database)
  identities.register({ conversation, namespace: 'fixture', platform: 'fixture', kind: 'private', peer: 'owner', adapter: 'fixture' })
  identities.owner('fixture', 'fixture', 'owner')
  database.append({ id: 'incoming', conversation, selfId: 'bot', sender: 'owner', name: 'Participant', time: 1,
    direction: 'in', segments: [{ type: 'text', data: { text: 'Hello' } }] })
  return identities
}

it('renders four independent ordered scenes with one-pass substitutions and no manager notes', () => {
  const preset = createMikuChatPreset('literal {{not-a-variable}}')
  for (const [index, scene] of chatScenes.entries()) {
    const config = preset.scenes[scene]
    config.variables.sentenceTokens = 20 + index
    const files = config.blocks.find(block => block.kind === 'builtin' && block.functionId === 'files')!
    files.content = scene
    if (files.kind === 'builtin') files.note = 'PRIVATE_MANAGER_NOTE'
    config.blocks.unshift(config.blocks.splice(config.blocks.indexOf(files), 1)[0]!)
    const result = chatPresetLayers(activeChatPreset({ activeId: preset.id, presets: [preset] }, scene),
      { timeZone: 'literal {{identities}}', identities: 'MAPPING' })
    expect(result.static[0]?.content).toBe(scene)
    expect(JSON.stringify(result)).toContain(`每句约 ${20 + index} token`)
    expect(JSON.stringify(result)).toContain('literal {{not-a-variable}}')
    expect(JSON.stringify(result)).toContain('literal {{identities}}')
    expect(JSON.stringify(result)).not.toContain('PRIVATE_MANAGER_NOTE')
  }
  expect(preset.scenes.owner_private.variables.sentenceTokens).toBe(20)
})

it.each(['missing', 'duplicate', 'disabled', 'renamed', 'role', 'variable'] as const)('rejects invalid required functions: %s', kind => {
  const preset = createMikuChatPreset(), scene = preset.scenes.owner_private
  const block = scene.blocks.find(item => item.kind === 'builtin')!
  const replacement = kind === 'disabled' ? { ...block, enabled: false } : kind === 'renamed' ? { ...block, name: 'Override' }
    : kind === 'role' ? { ...block, role: 'user' } : { ...block, content: '{{undeclared}}' }
  const blocks = kind === 'missing' ? scene.blocks.filter(item => item !== block) : kind === 'duplicate'
    ? [...scene.blocks, { ...block, id: crypto.randomUUID() }] : scene.blocks.map(item => item === block ? replacement : item)
  expect(() => chatPresetSchema.parse({ ...preset, scenes: { ...preset.scenes, owner_private: { ...scene, blocks } } })).toThrow()
})

it('requires an explicit preview scene and uses production static rendering without notes', () => {
  const value = projectChatSettings(settingsSchema.parse({})), preset = value.chatPresets.presets[0]!
  const block = preset.scenes.group.blocks.find(item => item.kind === 'builtin')!
  if (block.kind === 'builtin') block.note = 'SECRET_NOTE'
  const result = previewChatPrompts({ value, scene: 'group' })
  expect(result.static.filter(block=>!('id' in block))).toEqual(chatPresetLayers(activeChatPreset(value.chatPresets, 'group'), { timeZone: '{{timeZone}}', identities: '{{identities}}' }).static)
  expect(JSON.stringify(result)).not.toContain('SECRET_NOTE')
  expect(() => previewChatPrompts(value)).toThrow()
  expect(result.static.some(block => 'id' in block && block.id === 'emotion-rules')).toBe(true)
  expect(result.history.at(-1)).toMatchObject({ id: 'emotion-state' })
  expect(result).toMatchSnapshot('four-scene draft request with fixed history placement')
})

it('keeps all reply targets soft while rejecting malformed messages and excluding brief from delivery', () => {
  const preset = createMikuChatPreset(), selected = activeChatPreset({ activeId: preset.id, presets: [preset] })
  const brief = '𠮷'.repeat(2000), messages = Array.from({ length: 8 }, () => 'long reply '.repeat(100).trim())
  expect(parseChatMessages(JSON.stringify({ brief, messages }), selected)).toEqual(messages)
  expect(() => parseChatMessages(JSON.stringify({ brief, messages: [''] }), selected)).toThrow()
  expect(() => parseChatMessages(JSON.stringify({ brief, messages: [] }), selected)).toThrow()
  expect(() => parseChatMessages('invalid', selected)).toThrow()
  expect(parseQqReply(JSON.stringify({ version: 'qq-reply-v1', brief,
    messages: [{ segments: [{ type: 'text', text: 'Hello' }] }] }))).toEqual([{ segments: [{ type: 'text', text: 'Hello' }] }])
  const legacy = createLegacyMikuChatPreset()
  expect(() => parseChatMessages(JSON.stringify({ brief, messages }), legacy)).toThrow('character limit')
})

it('resolves scenes independently of event memory and keeps owner group messages in the group scene', () => {
  const database = store(), identities = register(database)
  database.saveSettings({ ...database.settings(), eventMemory: { ...database.settings().eventMemory, enabled: false } })
  expect(resolveChatScene(database, 'scene-chat')).toBe('owner_private')
  identities.register({ conversation: 'group', namespace: 'fixture', platform: 'fixture', kind: 'group', peer: 'owner', adapter: 'fixture' })
  identities.register({ conversation: 'social', namespace: 'fixture', platform: 'fixture', kind: 'social', peer: 'owner', adapter: 'fixture' })
  identities.register({ conversation: 'other', namespace: 'fixture', platform: 'fixture', kind: 'private', peer: 'stranger', adapter: 'fixture' })
  expect(resolveChatScene(database, 'group')).toBe('group')
  expect(resolveChatScene(database, 'social')).toBe('social')
  expect(resolveChatScene(database, 'other')).toBe('other_private')
  expect(() => resolveChatScene(database, 'unregistered')).toThrow()
})

it('reuses a retained window for note, name and other-scene edits but rebuilds for current model text', async () => {
  const database = store(); register(database)
  const generations: number[] = []
  const prepare = async (id: string) => {
    const request = await chatPreparation(database, { image: async () => '' }, 'scene-chat', () => [], undefined, undefined, undefined,
      { id, cutoff: database.messageSequence('scene-chat'), epoch: 0 }, value => { generations.push(value.generation) })({ model: 'fixture', messages: [] })
    database.closeChatTurn(id)
    return request
  }
  await prepare('first')
  let settings = database.settings(), preset = settings.chatPresets.presets[0]!
  preset.name = 'Manager name'
  const block = preset.scenes.owner_private.blocks.find(item => item.kind === 'builtin')!
  if (block.kind === 'builtin') block.note = 'NOTE_ONLY'
  preset.scenes.group.variables.sentenceTokens = 999
  database.saveSettings(settings)
  expect(JSON.stringify(await prepare('second'))).not.toContain('NOTE_ONLY')
  settings = database.settings(); preset = settings.chatPresets.presets[0]!
  preset.scenes.owner_private.blocks[0]!.content = 'NEW_MODEL_INPUT'
  database.saveSettings(settings)
  expect(JSON.stringify(await prepare('third'))).toContain('NEW_MODEL_INPUT')
  expect(generations).toEqual([1, 1, 2])
})

it('captures the authoritative scene once across tool continuation and uses the next scene for a new reply', async () => {
  const database = store(); register(database)
  const settings = database.settings()
  settings.eventMemory.enabled = false
  for (const scene of chatScenes) settings.chatPresets.presets[0]!.scenes[scene].blocks[0]!.content = `SCENE_${scene}`
  database.saveSettings(settings)
  const captured: string[] = []
  let first = true
  const generate = createChatGenerator(database, new SqliteMetadata(database.db), new AttachmentStore(database, 'unused-scenes'), {
    execute: async (_run, options) => {
      captured.push(JSON.stringify((await options.prepare!({ model: 'fixture', messages: [] })).messages))
      if (first) {
        first = false
        database.db.prepare("UPDATE memory_people SET owner=0 WHERE namespace='fixture'").run()
        captured.push(JSON.stringify((await options.prepare!({ model: 'fixture', messages: [] })).messages))
      }
      return JSON.stringify({ is_main_text:true, reply:{ brief: 'x'.repeat(2000), messages: ['Hello'] } })
    },
  }, 8)
  await generate('scene-chat', new AbortController().signal, 'first')
  await generate('scene-chat', new AbortController().signal, 'second')
  expect(captured[0]).toContain('SCENE_owner_private')
  expect(captured[1]).toContain('SCENE_owner_private')
  expect(captured[2]).toContain('SCENE_other_private')
  const metadata = new SqliteMetadata(database.db)
  const retained = metadata.read('chat.dispatch.v2.first') as { scene: string; runId: string }
  const { scene: _missing, ...invalid } = retained
  metadata.write('chat.dispatch.v2.first', invalid)
  await expect(generate('scene-chat', new AbortController().signal, 'first')).rejects.toThrow('captured scene')
  expect(captured).toHaveLength(3)
})

it('migrates version 14 exactly once while preserving original settings, active text and frozen work', () => {
  const filename = path(), preset = createLegacyMikuChatPreset('literal original')
  preset.blocks.push({ id: crypto.randomUUID() as typeof preset.blocks[number]['id'], name: 'Active', kind: 'message', enabled: true, role: 'user', content: 'ACTIVE_ORIGINAL' })
  const original = frozenSettingsSchema.parse({ chatPresets: { activeId: preset.id, presets: [preset] }, functionalPrompts: { files: 'FILES_ORIGINAL' } })
  withStore(filename, seed => {
    seed.setMeta('settings', original); seed.setMeta('frozen-test', { settings: original }); seed.db.exec('DROP TABLE memory_progress; DROP TABLE memory_gaps; PRAGMA user_version=14')
  })
  const { value, revision } = withStore(filename, migrated => {
    const value = migrated.settings(), revision = migrated.settingsRevision()
    expect(migrated.getMeta('migration.scene-settings.v14', null)).toEqual(original)
    expect(migrated.getMeta('frozen-test', null)).toEqual({ settings: original })
    expect(value.chatPresets.activeId).toBe(preset.id)
    for (const scene of chatScenes) {
      expect(value.chatPresets.presets[0]!.scenes[scene].activeBlocks[0]?.content).toBe('ACTIVE_ORIGINAL')
      expect(value.chatPresets.presets[0]!.scenes[scene].blocks).toContainEqual(expect.objectContaining({ functionId: 'files', content: 'FILES_ORIGINAL' }))
    }
    expect(value.functionalPrompts.files).toBeUndefined()
    return { value, revision }
  })
  withStore(filename, migrated => { expect(migrated.settings()).toEqual(value); expect(migrated.settingsRevision()).toBe(revision) })
})

it('rolls back invalid scene expansion without changing the source settings or database version', () => {
  const filename = path(), preset = createLegacyMikuChatPreset()
  const original = frozenSettingsSchema.parse({ chatPresets: { activeId: preset.id, presets: [preset] }, functionalPrompts: { files: '{{invalid}}' } })
  withStore(filename, seed => {
    seed.setMeta('settings', original)
    seed.db.prepare("DELETE FROM meta WHERE key='migration.scene-settings.v14'").run()
    seed.db.exec('DROP TABLE memory_progress; DROP TABLE memory_gaps; PRAGMA user_version=14')
  })
  expect(() => new Store(filename, 5000, false)).toThrow()
  const database = new DatabaseSync(filename, { readOnly: true })
  try {
    expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(14)
    expect(JSON.parse(String(database.prepare("SELECT value FROM meta WHERE key='settings'").get()?.value))).toEqual(original)
    expect(database.prepare("SELECT 1 FROM meta WHERE key='migration.scene-settings.v14'").get()).toBeUndefined()
  } finally { database.close() }
})

it('migrates each selected Laya policy once while retaining historical evidence',()=>{
  const filename=path()
  const original=withStore(filename,database=>database.settings())
  const retired={...original,behavior:{...original.behavior,scenes:Object.fromEntries(Object.entries(original.behavior.scenes).map(([key,value],index)=>{
    const rest=value
    return [key,{...rest,level:index+1,levels:Array.from({length:5},(_,i)=>({bias:i-3,prompt:`policy ${key} ${i}`}))}]
  }))}}
  const db=new DatabaseSync(filename)
  db.prepare("UPDATE meta SET value=? WHERE key='settings'").run(JSON.stringify(retired))
  db.exec('DROP TABLE memory_progress; DROP TABLE memory_gaps; PRAGMA user_version=16');db.close()
  withStore(filename,database=>{
    expect(database.settings().behavior.scenes.owner_private.alphaLevel).toBe(2)
    expect(database.getMeta('migration.behavior.five-levels',null)).toEqual(retired)
    expect(frozenSettingsSchema.parse(retired).behavior).toEqual(database.settings().behavior)
    expect(database.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
  })
  withStore(filename,database=>expect(database.getMeta('migration.behavior.five-levels',null)).toEqual(retired))
})

it('enables default burst waking when upgrading an existing schema 18 installation',()=>{
 const filename=path()
 const source=new Store(':memory:')
 try {const settings=source.settings();settings.behavior.scenes.owner_private.forceWakeEnabled=false;source.saveSettings(settings);source.db.prepare('VACUUM INTO ?').run(filename)} finally {source.close()}
 const db=new DatabaseSync(filename);db.exec('DROP TABLE memory_progress; DROP TABLE memory_gaps; PRAGMA user_version=18');db.close()
 withStore(filename,database=>{
 expect(database.settings().behavior.scenes.owner_private.forceWakeEnabled).toBe(true)
 expect(database.settings().behavior.scenes.owner_private.forceWakeWindowMs).toBe(40000)
 expect(database.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
 })
})

it('restores the unexpired owner burst from an actual reopened database',async()=>{
 const filename=path(), now=new Date(2026,9,28,1,0).getTime(), source=new Store(':memory:')
 const runtime=new BehaviorRuntime(source,{judge:async()=>({quality:{meaningless:0,junk:0,advertisement:1,chat:0,important:0},intent:{no:1,maybe:0,yes:0,important:0},quietMs:0,evidence:null})},()=>true,()=>{},()=>now,()=>.1)
 try {
 source.saveSettings({...source.settings(),enabled:true})
 source.db.prepare("INSERT INTO companion_conversations(id,adapter,state,name,created_at,body) VALUES('internal:companion','internal','active','Test',0,'{}')").run()
 source.setMeta('behavior.sleep.main',{state:'sleeping',day:'night',wakeAt:null,until:0,lastExchange:0,greeted:null})
 runtime.ownerMessage('internal:companion','one',now)
 runtime.ownerMessage('internal:companion','two',now)
 await runtime.close()
 source.db.prepare('VACUUM INTO ?').run(filename)
 }finally{await runtime.close();source.close()}
 const database=new Store(filename), resumed=new BehaviorRuntime(database,{judge:async()=>({quality:{meaningless:0,junk:0,advertisement:1,chat:0,important:0},intent:{no:1,maybe:0,yes:0,important:0},quietMs:0,evidence:null})},()=>true,()=>{},()=>now+1000,()=>.1)
 try {resumed.ownerMessage('internal:companion','three',now+1000);expect(resumed.status().sleep.state).toBe('temporary')}
 finally{await resumed.close();database.close()}
})
