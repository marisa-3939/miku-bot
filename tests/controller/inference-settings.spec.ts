/** Function routing, retained archives and upgrade safety through their owning services. */
import { afterEach, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/store.ts'
import { settingsSchema } from '../../src/config.ts'
import { reasoningPresetSchema, inferenceFunctions } from '../../src/inference-config.ts'
import { captureInference } from '../../src/inference.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ApiChannels } from '../../src/api-channels.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'
import { ToolBatchOwner } from '../../src/tool-batches.ts'
import { ConsoleHistory } from '../../src/console-history.ts'
import { ConsoleService } from '../../src/console-service.ts'
import { ModelAvailability } from '../../src/model-state.ts'

const disposers: (() => void)[] = []
afterEach(() => { for (const dispose of disposers.splice(0).reverse()) dispose() })
function fixture() {
  const store = new Store(':memory:'); disposers.push(() => { store.close() })
  const metadata = new SqliteMetadata(store.db)
  const channels = new ApiChannels(metadata, { timeoutMs: 1000, maxRequestBytes: 65536, maxResponseBytes: 65536 },
    { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'private-fixture', models: ['chat-model', 'memory-model'] })
  const [chat, memory] = channels.models()
  const settings = store.settings(); settings.chatInference.chat.model = chat!.id; store.saveSettings(settings)
  return { store, metadata, channels, chat: chat!, memory: memory! }
}
it('resolves all inference purposes independently and freezes presets through edits and recovery', async () => {
  const f = fixture(), preset = reasoningPresetSchema.parse({ id: randomUUID(), name: 'Detailed', value: 'high' })
  f.channels.savePresets({ channelId: f.chat.channelId, model: f.chat.model, revision: 0, presets: [preset] })
  const value = f.store.settings()
  value.chatInference.chat.reasoning = { mode: 'preset', id: preset.id }
  value.chatInference.recentSummary.reasoning = { mode: 'custom', value: 'none' }
  value.chatInference.historySummary = { model: f.memory.id, reasoning: { mode: 'custom', value: 'low' } }
  value.chatInference.eventExtraction.reasoning = { mode: 'custom', value: 'medium' }
  f.store.saveSettings(value)
  const choices = captureInference(f.store)
  expect(Object.values(choices).map(item => [item.model, item.reasoningEffort])).toEqual([
    [f.chat.id, 'high'], [f.chat.id, 'none'], [f.memory.id, 'low'], [f.chat.id, 'medium'], [f.chat.id, undefined], [f.chat.id, undefined], [f.chat.id, undefined],
    [f.chat.id,'high'],[f.chat.id,'high'],[f.chat.id,'high'],[f.chat.id,'high'],
  ])
  const run = RoleRun.queuedChat(f.store, 1, undefined, undefined, choices.chat)
  const transport = f.channels.route(f.chat.id)
  f.channels.savePresets({ channelId: f.chat.channelId, model: f.chat.model, revision: 1, presets: [{ ...preset, value: 'low' }] })
  expect(f.channels.route(f.chat.id)).toEqual(transport)
  expect(captureInference(f.store).chat.reasoningEffort).toBe('low')
  const recovered = RoleRun.recover(f.store, run.snapshot.id)
  expect(recovered.snapshot.inference).toEqual(choices.chat)
  const coordinator = new ToolCoordinator(f.metadata, new ToolBatchOwner(f.metadata, 1, 'ordered'), run.snapshot.id, [])
  const lease = recovered.lease({ coordinator, queuedChat: true, prepare: body => body })
  expect(await lease.prepare({ model: f.chat.id, messages: [], reasoning_effort: 'forged', thinking: { type: 'disabled' } })).toMatchObject({ reasoning_effort: 'high' })
  expect(() => f.channels.savePresets({ channelId: f.chat.channelId, model: f.chat.model, revision: 1, presets: [] })).toThrow('Reload reasoning presets')
  expect(() => f.channels.savePresets({ channelId: f.chat.channelId, model: f.chat.model, revision: 2, presets: [] })).toThrow('chat')
  expect(JSON.stringify(f.channels.views())).not.toContain('private-fixture')
})
it('rejects a preset from another model and emits no reasoning field for provider defaults', async () => {
  const f = fixture(), preset = reasoningPresetSchema.parse({ id: randomUUID(), name: 'Other model', value: 'high' })
  f.channels.savePresets({ channelId: f.memory.channelId, model: f.memory.model, revision: 0, presets: [preset] })
  const value = f.store.settings(); value.chatInference.chat.reasoning = { mode: 'preset', id: preset.id }
  expect(() => captureInference(f.store, value)).toThrow('Select a reasoning preset')
  for (const [reasoningEffort, expected] of [[undefined, {}], ['none', { thinking: { type: 'disabled' } }]] as const) {
    const run = RoleRun.queuedChat(f.store, 1, undefined, undefined, { function: 'eventExtraction', model: f.memory.id, ...(reasoningEffort ? { reasoningEffort } : {}) })
    const coordinator = new ToolCoordinator(f.metadata, new ToolBatchOwner(f.metadata, 1, 'ordered'), run.snapshot.id, [])
    const body = await run.lease({ coordinator, prepare: body => body }).prepare({ model: f.memory.id, messages: [], reasoning_effort: 'forged' })
    expect(body).not.toHaveProperty('reasoning_effort'); expect(body).toMatchObject(expected)
  }
})
it('upgrades schema 22 once, retaining original settings and raw message and request bodies', () => {
  const directory = mkdtempSync(join(tmpdir(), 'miku-inference-')); disposers.push(() => { rmSync(directory, { recursive: true, force: true }) })
  const path = join(directory, 'state.sqlite'), seed = new Store(path)
  const { chatInference: _inference, ...base } = seed.settings()
  const legacy = { ...base, models: { chat: 'm365/Legacy' }, reasoningEffort: { chat: 'none' }, eventMemory: { ...base.eventMemory, extractionModel: 'm365/Extraction', consolidationModel: null } }
  seed.setMeta('settings', legacy)
  seed.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run('original', 'chat', null, 1, 'completed', '{"request":"original"}')
  seed.append({ id: 'original', conversation: 'archive', selfId: '1', sender: '2', name: 'User', time: 1, direction: 'in', segments: [] })
  const body = seed.db.prepare('SELECT body FROM messages').get()?.body
  seed.db.exec('PRAGMA user_version=22'); seed.close()
  let store = new Store(path, 5000, false)
  expect(store.getMeta('migration.chat-inference.v22', null)).toEqual(legacy)
  expect(store.settings().chatInference.eventExtraction.model).toBe('m365/Extraction')
  for (const key of inferenceFunctions.filter(key => ['chat','recentSummary','historySummary','eventExtraction','eventConsolidation'].includes(key))) expect(store.settings().chatInference[key].reasoning).toEqual({ mode: 'custom', value: 'none' })
  expect(store.settings().chatInference.stickerAnalysis.reasoning).toEqual({ mode: 'default' })
  expect(store.settings().chatInference.personSummary.reasoning).toEqual({ mode: 'default' })
  for(const key of ['shortSummary','personaUpdate','personaGuidance','personaSummary'] as const)expect(captureInference(store)[key].reasoningEffort).toBe('none')
  expect(store.db.prepare('SELECT body FROM calls').get()?.body).toBe('{"request":"original"}')
  expect(store.db.prepare('SELECT body FROM messages').get()?.body).toBe(body)
  const revision = store.settingsRevision(); store.close(); store = new Store(path, 5000, false)
  expect(store.settingsRevision()).toBe(revision); store.close()
})
it('rolls back invalid legacy settings without advancing the database', () => {
  const directory = mkdtempSync(join(tmpdir(), 'miku-inference-failed-')); disposers.push(() => { rmSync(directory, { recursive: true, force: true }) })
  const path = join(directory, 'state.sqlite'), seed = new Store(path)
  seed.setMeta('settings', { models: { chat: 42 } }); seed.db.exec('PRAGMA user_version=22'); seed.close()
  expect(() => new Store(path, 5000, false)).toThrow()
  const db = new DatabaseSync(path, { readOnly: true }); expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(22); db.close()
})
it('pages complete retained history while the current window and feedback range stay bounded', () => {
  const f = fixture(), archive = new ConsoleHistory(f.store)
  for (let i = 0; i < 260; i++) f.store.append({ id: String(i), conversation: 'unregistered-archive', selfId: '1', sender: '2', name: 'User', time: i, direction: 'in', segments: [] })
  expect(archive.list({}).items[0]).toMatchObject({ kind: 'archive', count: 260 })
  const latest = archive.history('unregistered-archive', undefined, 100), middle = archive.history('unregistered-archive', latest.before!, 100), first = archive.history('unregistered-archive', middle.before!, 100)
  expect([...first.messages, ...middle.messages, ...latest.messages].map(item => item.id)).toEqual(Array.from({ length: 260 }, (_, i) => String(i)))
  expect(archive.context('unregistered-archive').messages).toHaveLength(128)
  expect(f.store.db.prepare('SELECT count(*) n FROM tasks').get()?.n).toBe(0)
  expect(() => archive.history('missing')).toThrow('Conversation is unavailable')
  expect(settingsSchema.safeParse({ models: { chat: 'retired' } }).success).toBe(false)
})
it('authorizes archived attachments by retained message ownership after window eviction', async () => {
  const f = fixture(), id = randomUUID()
  f.store.append({ id: 'image', conversation: 'archive', selfId: '1', sender: '2', name: 'User', time: 1, direction: 'in', segments: [{ type: 'image', data: { attachmentId: id } }] })
  for (let i = 0; i < 130; i++) f.store.append({ id: `later-${i}`, conversation: 'archive', selfId: '1', sender: '2', name: 'User', time: i + 2, direction: 'in', segments: [] })
  f.store.append({ id: 'other', conversation: 'other', selfId: '1', sender: '2', name: 'User', time: 1, direction: 'in', segments: [] })
  let reads = 0
  const availability = new ModelAvailability(f.metadata, [f.chat.id], { quotaCooldownMs: 1, listingRefreshMs: 1, missingRefreshMs: 1, gatewayCooldownMs: 1 })
  const service = new ConsoleService(f.store, { availability, status: { connected: false, onebotPort: null, enabled: false, maintenanceActive: false } }, Date.now,
    { storedBytes: async () => { reads++; return { name: 'saved.png', mime: 'image/png', bytes: Buffer.from('saved') } } })
  expect(f.store.visibleContext('archive').some(message => message.id === 'image')).toBe(false)
  expect((await service.attachment('archive', id)).bytes.toString()).toBe('saved')
  await expect(service.attachment('other', id)).rejects.toMatchObject({ code: 'ATTACHMENT_DENIED' })
  expect(reads).toBe(1)
  f.store.db.prepare("INSERT INTO companion_conversations VALUES(?,?,?,'debug','Archived',0,'deleting')").run('archive', 'internal', '{}')
  await expect(service.attachment('archive', id)).rejects.toMatchObject({ code: 'CONVERSATION_DELETING' })
  expect(reads).toBe(1)
})
