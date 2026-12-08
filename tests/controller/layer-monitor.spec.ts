/** Configuration inspection never opens a turn; synthetic runtime requests verify ordering and protocol parity. */
import { afterEach, expect, it } from 'vitest'
import { settingsSchema } from '../../src/config.ts'
import { activeChatPreset, chatPresetLayers } from '../../src/chat-presets.ts'
import { projectLayerMonitor } from '../../src/layer-monitor.ts'
import { layerMonitorScenes, layerMonitorSchema, type LayerMonitor } from '../../src/layer-monitor-types.ts'
import { Store } from '../../src/store.ts'
import { ConsoleService } from '../../src/console-service.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { z } from 'zod'
import { ToolRegistry } from '../../src/tool-registry.ts'
import { ToolTurn } from '../../src/tool-turn.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'
import { ToolBatchOwner } from '../../src/tool-batches.ts'

const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
function database() { const store = new Store(':memory:'); stores.push(store); return store }
function row(view: LayerMonitor, id: LayerMonitor['rows'][number]['id']) { return view.rows.find(item => item.id === id)! }
const variant = (view: LayerMonitor, id: LayerMonitor['rows'][number]['id'], scene = 'owner_private') =>
  row(view, id).variants.find(item => item.scenes.includes(scene as typeof layerMonitorScenes[number]))!

it('preserves independently ordered static messages, literal variables and roles without manager notes', () => {
  const settings = settingsSchema.parse({}), preset = settings.chatPresets.presets[0]!
  for (const [index, scene] of layerMonitorScenes.entries()) {
    const value = preset.scenes[scene]
    value.variables.sentenceTokens += index
    value.blocks.unshift(value.blocks.splice(index, 1)[0]!)
    for (const block of value.blocks) if (block.kind === 'builtin') block.note = 'PRIVATE_MANAGER_NOTE'
  }
  const before = JSON.stringify(settings), view = projectLayerMonitor(settings, 4, 123)
  expect(row(view, 'preset').variants).toHaveLength(4)
  for (const scene of layerMonitorScenes) expect(variant(view, 'preset', scene).entries[0]!.messages)
    .toEqual(chatPresetLayers(activeChatPreset(settings.chatPresets, scene), {
      timeZone: '{{timeZone}}', identities: '{{identities}}', Master: '{{Master}}',
    }).static)
  expect(JSON.stringify(view)).not.toContain('PRIVATE_MANAGER_NOTE')
  expect(JSON.stringify(settings)).toBe(before)
})

it('merges identical groups despite different block UUIDs, then splits without sorting their saved order', () => {
  const settings = settingsSchema.parse({}), preset = settings.chatPresets.presets[0]!
  preset.scenes.owner_private.blocks[0]!.content = 'FIRST_STATIC_MESSAGE'
  preset.scenes.owner_private.blocks[1]!.content = 'SECOND_STATIC_MESSAGE'
  for (const scene of layerMonitorScenes) {
    preset.scenes[scene] = structuredClone(preset.scenes.owner_private)
    for (const block of preset.scenes[scene].blocks) block.id = crypto.randomUUID() as typeof block.id
  }
  expect(row(projectLayerMonitor(settings, 1, 1), 'preset').variants).toHaveLength(1)
  const blocks = preset.scenes.group.blocks
  ;[blocks[0], blocks[1]] = [blocks[1]!, blocks[0]!]
  const result = row(projectLayerMonitor(settings, 2, 2), 'preset')
  expect(result.variants.map(item => item.scenes)).toEqual(layerMonitorScenes.map(scene => [scene]))
  expect(result.variants[2]!.entries[0]!.messages[0]?.content).not.toEqual(result.variants[0]!.entries[0]!.messages[0]?.content)
})

it('distinguishes conditional QQ group envelopes, disabled features, anchored window records and tool definitions', () => {
  const settings = settingsSchema.parse({ eventMemory: { enabled: false }, personMemory: { enabled: false }, quoteContext: { enabled: false } })
  const view = projectLayerMonitor(settings, 1, 1, { behavior: false, voice: false })
  for (const id of ['memory-protocol', 'memory-state', 'analysis-person', 'analysis-event', 'timer-protocol', 'tool-terminal'] as const)
    expect(row(view, id).variants[0]).toMatchObject({ status: 'disabled', entries: [] })
  expect(variant(view, 'window-records').entries.map(entry => entry.condition)).toEqual(['window-order', 'emotion'])
  const group = JSON.stringify(variant(view, 'tool-protocol', 'group'))
  expect(group).toContain('qq-reply-v2'); expect(group).toContain('replyToTrigger')
  expect(group).not.toContain('nextTimer'); expect(group).not.toContain('miku-memory-v1')
  expect(variant(view, 'group-target', 'group').entries[0]?.condition).toBe('qq-group')
  expect(variant(view, 'group-target').status).toBe('not-applicable')
  expect(variant(view, 'platform-protocol', 'social').status).toBe('not-applicable')
  expect(variant(view, 'tool-context').entries.every(item => !item.tools)).toBe(true)
  expect(variant(view, 'tool-parameters').entries.find(item => item.tools)?.tools?.[0]?.function.parameters).toEqual({ $ref: '{{selected_tool_JSON_schema}}' })
  expect(view.edges).toContainEqual({ from: 'analysis-history', to: 'analysis-recent', relation: 'history-first', dashed: true })
  expect(view.edges.filter(edge => edge.relation === 'next-window')).toHaveLength(3)
  expect(view.edges).toContainEqual({ from: 'analysis-event', to: 'tool-context', relation: 'memory-retrieval', dashed: true })
  expect(() => projectLayerMonitor({ ...settings, chatPresets: { activeId: 'invalid' } }, 1, 1)).toThrow()
  expect(() => layerMonitorSchema.parse({ ...view, edges: [{ from: 'absent', to: 'preset', relation: 'next', dashed: false }] })).toThrow()
})

it('reads saved configuration without touching any durable table or returning conversation material', async () => {
  const store = database(), metadata = new SqliteMetadata(store.db)
  store.saveSettings(store.settings())
  store.append({ id: 'private-input', conversation: 'internal:companion', selfId: 'bot', sender: 'owner', name: 'Secret',
    time: 1, direction: 'in', segments: [{ type: 'text', data: { text: 'PRIVATE_MESSAGE_SENTINEL' } }] })
  store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run('private-call', 'chat', null, 1, 'completed', '{"request":"PRIVATE_REQUEST_SENTINEL"}')
  const availability = new ModelAvailability(metadata, [store.settings().chatInference.chat.model], {
    quotaCooldownMs: 1, listingRefreshMs: 1, missingRefreshMs: 1, gatewayCooldownMs: 1,
  })
  const service = new ConsoleService(store, { availability, status: { connected: false, onebotPort: null, enabled: false, maintenanceActive: false } }, () => 123)
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(item => String(item.name))
  const dump = () => JSON.stringify(tables.map(name => store.db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()))
  const before = dump(), result = await service.layerMonitor()
  expect(result).toMatchObject({ revision: store.settingsRevision(), readAt: 123, preset: { id: store.settings().chatPresets.activeId } })
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_MESSAGE_SENTINEL|PRIVATE_REQUEST_SENTINEL/)
  expect(await service.layerMonitor()).toEqual(result)
  expect(dump()).toBe(before)
})

it('matches actual tool selection, parameter documentation, phase hints and retained native results', async () => {
  const store = database(), metadata = new SqliteMetadata(store.db), registry = new ToolRegistry(store)
  registry.register({ id: 'alpha', version: 1, name: 'Alpha', summary: 'Fixture tool', description: 'Fixture usage',
    configuration: z.object({}).strict(), defaults: {}, fields: [] })
  await registry.start()
  const definitions = registry.admit([{ name: 'alpha', parameters: z.object({ value: z.string() }).strict(),
    effect: 'read', authorize: () => {}, execute: async () => 'Fixture result' }])
  const turn = new ToolTurn(metadata, 'tool-parity', definitions, registry, undefined, undefined, 3)
  const coordinator = new ToolCoordinator(metadata, new ToolBatchOwner(metadata, 8, 'ordered'), 'tool-parity', definitions,
    calls => { turn.validate(calls) })
  const view = projectLayerMonitor(store.settings(), 1, 1)
  expect(turn.prepare(coordinator).tools).toEqual([])
  const selection = String(variant(view, 'tool-selection').entries[0]!.messages[0]!.content).replace('{{selected_tool_name}}', 'alpha')
  turn.response(selection, false)
  const parameters = turn.prepare(coordinator)
  const usage = String(variant(view, 'tool-parameters').entries[0]!.messages[0]!.content)
    .replace('{{selected_tool_descriptions_and_JSON_schemas}}', `alpha: Fixture usage\n${JSON.stringify(z.toJSONSchema(definitions[0]!.parameters))}`)
  expect(parameters.history).toEqual([{ role: 'assistant', content: selection }, { role: 'system', content: usage }])
  expect(parameters.hint).toBe(variant(view, 'tool-context').entries.find(item => item.condition === 'tool-parameters')!.messages[0]!.content)
  expect(parameters.tools.map(tool => tool.name)).toEqual(['alpha'])
  coordinator.accept([{ id: 'call', type: 'function', function: { name: 'alpha', arguments: '{"value":"x"}' } }])
  turn.response(null, true)
  await coordinator.result('call', 'alpha', { value: 'x' })
  const actual = turn.prepare(coordinator).history.slice(-2)
  let expected = JSON.stringify(variant(view, 'tool-results').entries[0]!.messages)
  for (const [key, value] of Object.entries({ call_id: 'call', selected_tool_name: 'alpha',
    validated_arguments_JSON: '{"value":"x"}', durable_tool_result: 'Fixture result' }))
    expected = expected.replaceAll(`{{${key}}}`, JSON.stringify(value).slice(1, -1))
  expect(actual).toEqual(JSON.parse(expected))
  await registry.close()
})

it.each(['internal', 'qq-private', 'qq-group'] as const)('matches the real %s Chat protocol order with synthetic input', async platform => {
  const store = database(), settings = store.settings()
  settings.eventMemory.enabled = false
  for (const scene of layerMonitorScenes) for (const block of settings.chatPresets.presets[0]!.scenes[scene].blocks)
    block.content = block.content.replaceAll('{{Master}}', 'Fixture owner')
  store.saveSettings(settings)
  const scene = platform === 'qq-group' ? 'group' : 'owner_private'
  const conversation = platform === 'internal' ? 'synthetic-chat' : `qq:100:${platform === 'qq-group' ? 'group' : 'private'}:200`
  const identities = new MemoryIdentities(store)
  identities.register({ conversation, namespace: 'fixture', platform: 'fixture', kind: scene === 'group' ? 'group' : 'private', peer: 'owner', adapter: 'fixture' })
  identities.owner('fixture', 'fixture', 'owner')
  store.append({ id: 'incoming', conversation, selfId: '100', sender: 'owner', name: 'Owner', time: 1,
    direction: 'in', segments: [{ type: 'text', data: { text: 'Synthetic input' } }] })
  let messages: { role: string; content?: unknown }[] = []
  const generate = createChatGenerator(store, new SqliteMetadata(store.db), new AttachmentStore(store, 'unused-monitor-fixture'), {
    execute: async (_run, options) => {
      messages = (await options.prepare!({ model: 'fixture', messages: [] })).messages
      return JSON.stringify({ is_main_text: true, reply: platform === 'internal' ? { brief: 'ok', messages: ['Hello'] }
        : { version: scene === 'group' ? 'qq-reply-v2' : 'qq-reply-v1', brief: 'ok', ...(scene === 'group' ? { replyToTrigger: false } : {}),
          messages: [{ segments: [{ type: 'text', text: 'Hello' }] }] } })
    },
  }, 8)
  await generate(conversation, new AbortController().signal, 'monitor-parity')
  const view = projectLayerMonitor(settings, 1, 1, { behavior: false, voice: false })
  const protocol = variant(view, 'tool-protocol', scene).entries.find(item => item.condition === (platform === 'internal' ? 'internal' : scene === 'group' ? 'qq-group' : 'qq-private'))!
  const content = protocol.messages[0]!.content
  const exampleIndex = messages.findIndex(message => message.content === content)
  expect(exampleIndex).toBeGreaterThan(0)
  if (platform !== 'internal') {
    const nativePlatform = variant(view, 'platform-protocol', scene).entries[0]!.messages[0]!
    expect(messages[exampleIndex + 1]).toEqual(nativePlatform)
  }
  if (scene === 'group') expect(messages.at(-1)?.content).toBe(String(variant(view, 'group-target', scene).entries[0]!.messages[0]!.content)
    .replace('{{frozen_group_reply_target_or_null}}', 'null'))
})
