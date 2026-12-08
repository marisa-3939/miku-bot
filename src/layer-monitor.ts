/** Pure saved-configuration inspection. Never prepares a window, binds a tool or starts a model job. */
import { settingsSchema } from './config.ts'
import { activeChatPreset, chatPresetLayers } from './chat-presets.ts'
import { functionalPromptCatalog, renderPrompt, type PromptId } from './functional-prompts.ts'
import { layerMonitorScenes, layerMonitorSchema, type LayerMonitor, type MonitorRow,
  type MonitorVariant, type MonitorEntry, type MonitorCondition } from './layer-monitor-types.ts'

type Scene = typeof layerMonitorScenes[number]
type Message = MonitorEntry['messages'][number]
const native = (role: Message['role'], content: string): Message => ({ role, content })
const entry = (condition: MonitorCondition, ...messages: Message[]): MonitorEntry => ({ condition, messages })
const slot = (name: string) => `{{${name}}}`

/** Render four scenarios from one detached saved configuration. Runtime-only values remain explicit slots.
 * @param raw - Saved controller configuration, validated at this boundary.
 * @param revision - Saved settings revision.
 * @param readAt - Controller clock at the read.
 * @param runtime - Already-mounted capabilities, observed without starting them.
 * @returns Grouped, credential-free instruction templates with conditional branches.
 */
export function projectLayerMonitor(raw: unknown, revision: number, readAt: number,
  runtime: { behavior: boolean; voice: boolean } = { behavior: true, voice: true }): LayerMonitor {
  const settings = settingsSchema.parse(raw), policies = settings.functionalPrompts
  const catalog = new Map(functionalPromptCatalog(policies).map(item => [item.id, item]))
  const prompt = (id: PromptId, values: Record<string, unknown> = {}): Message => {
    const variables = catalog.get(id)!.variables.filter(key => !key.startsWith('policy:'))
    return native('system', renderPrompt(id, { ...Object.fromEntries(variables.map(key => [key, `{{${key}}}`])), ...values }, policies))
  }
  const rows: MonitorRow[] = []
  const add = (id: MonitorRow['id'], layer: MonitorRow['layer'], branch: MonitorRow['branch'],
    build: (scene: Scene) => Omit<MonitorVariant, 'scenes'>) => {
    const variants = layerMonitorScenes.map(scene => ({ scenes: [scene], ...build(scene) }))
    const comparable = variants.map(({ scenes: _scenes, ...value }) => JSON.stringify(value))
    rows.push({ id, layer, branch, variants: comparable.every(value => value === comparable[0])
      ? [{ ...variants[0]!, scenes: [...layerMonitorScenes] }] : variants })
  }
  const group = (entries: MonitorEntry[], status: MonitorVariant['status'] = 'conditional') => ({ status, entries })
  const gated = (enabled: boolean, entries: MonitorEntry[]) => group(enabled ? entries : [], enabled ? 'conditional' : 'disabled')
  const selected = (scene: Scene) => activeChatPreset(settings.chatPresets, scene)
  const layers = (scene: Scene) => chatPresetLayers(selected(scene), {
    timeZone: '{{timeZone}}', identities: '{{identities}}', Master: '{{Master}}',
  })
  const behavioral = runtime.behavior, memory = settings.eventMemory.enabled
  const example = (qq: boolean, scene: Scene) => {
    const reply = qq ? { version: scene === 'group' ? 'qq-reply-v2' : 'qq-reply-v1', brief: '简述',
      ...(scene === 'group' ? { replyToTrigger: false } : {}), messages: [{ segments: [{ type: 'text', text: '正文' }] }] }
      : { brief: '简述', messages: ['正文'] }
    const result = memory ? { version: 'miku-memory-v1', reply, memoryActions: { thaw: [] } } : reply
    return JSON.stringify({ is_main_text: true, emotionDelta: {}, reply: { ...result,
      ...(behavioral ? { behaviorActions: { nextTimer: { interval: 'off', motivation: 'rare' } } } : {}) } })
  }
  add('preset', 'static', 'main', scene => group([entry('runtime', ...layers(scene).static)], 'configured'))
  add('tool-protocol', 'static', 'main', scene => group([
    entry('always', prompt('emotion-rules')),
    entry('always', prompt('tool-selector-text', { catalog: '{{conversation_authorized_tool_catalog}}' })),
    ...(scene === 'group' ? [] : [entry('internal', prompt('tool-final-example', { example: example(false, scene) }))]),
    ...(scene === 'social' ? [] : [entry(scene === 'group' ? 'qq-group' : 'qq-private',
      prompt('tool-final-example', { example: example(true, scene) }))]),
  ]))
  add('timer-protocol', 'static', 'main', () => gated(behavioral, [entry('behavior', prompt('behavior-timer-choice'))]))
  add('platform-protocol', 'static', 'main', scene => scene === 'social' ? group([], 'not-applicable')
    : group([entry(scene === 'group' ? 'qq-group' : 'qq-private', prompt(scene === 'group' ? 'qq-group-reply-static' : 'qq-reply-static'))]))
  add('memory-protocol', 'static', 'main', () => gated(memory, [entry('memory', prompt('memory-static'))]))
  add('summaries', 'memory', 'main', () => group([entry('summaries', prompt('memory-material', {
    memory: JSON.stringify({ history: '{{committed_history_summary_or_null}}', recent: '{{committed_recent_summary_packs}}' }),
  }))]))
  add('window-records', 'window', 'main', () => group([
    { ...entry('window-order'), sequence: '{{ordered_window_messages_with_original_roles_and_system_events}}' },
    entry('emotion', prompt('emotion-state', { state: '{{frozen_five_dimensional_emotion}}' })),
    ...(settings.quoteContext.enabled ? [entry('quotes', { role: 'user', content: [
      { type: 'text', text: prompt('quote-material').content }, { type: 'text', text: '{{restored_quote_message_projections}}' },
    ] })] : []),
    ...(settings.personMemory.enabled ? [entry('people', prompt('person-material'))] : []),
  ]))
  add('custom-active', 'active', 'main', scene => {
    const messages = layers(scene).active
    return group(messages.length ? [entry('always', ...messages)] : [], messages.length ? 'configured' : 'not-applicable')
  })
  add('reply-context', 'active', 'main', scene => group([
    ...(scene === 'group' ? [] : [entry('incoming', prompt('reply-target'))]),
    ...(settings.personMemory.enabled ? [entry('linked-people', prompt('person-identities'))] : []),
    ...(scene === 'social' ? [] : [entry('recalls', prompt('recalls'))]),
  ]))
  add('tool-context', 'active', 'main', () => group([
    { ...entry('tool-history'), sequence: '{{ordered_selector_documentation_and_native_tool_history}}' },
    entry('tool-decision', prompt('tool-turn-text', { final: '{{final_request_requirement}}', available: '{{allowed_tool_names_or_none}}' })),
    entry('tool-parameters', prompt('tool-parameter-text')),
  ]))
  add('behavior-context', 'active', 'main', scene => {
    const behavior = (kind: 'incoming' | 'backlog' | 'other') => native('system',
      (kind === 'incoming' ? String(prompt('behavior-reply-targets').content) : '') +
      (scene === 'social' ? renderPrompt('behavior-social') : '') +
      (kind === 'backlog' ? String(prompt('behavior-backlog').content) : '') +
      String(prompt('behavior-reply', { plan: '', trigger: kind === 'other' ? '{{trigger}}' : kind,
        sleep: kind === 'other' && scene === 'other_private' ? '{{conditional_sleep_hint_or_empty}}' : '' }).content))
    return gated(behavioral, [
      ...(scene === 'social' ? [] : [entry('behavior-incoming', behavior('incoming'))]),
      entry('behavior-backlog', behavior('backlog')), entry('behavior-other', behavior('other')),
    ])
  })
  add('group-target', 'active', 'main', scene => scene === 'group'
    ? group([entry('qq-group', prompt('qq-group-reply-target', { target: '{{frozen_group_reply_target_or_null}}' }))])
    : group([], 'not-applicable'))
  add('memory-state', 'active', 'main', scene => gated(memory, [entry('memory', prompt('memory-state', {
    scene, searches: '{{completed_memory_search_count}}', identityContext: '{{frozen_identity_context}}',
  }))]))

  add('analysis-person', 'background', 'background', () => gated(settings.personMemory.enabled, [
    { ...entry('refresh'), sequence: '{{frozen_context_prefix_through_window_and_suffix}}' },
    entry('eligible-people', prompt('person-summary', { tokens: settings.personMemory.tokens })),
  ]))
  const eventSceneIds = { owner_private: 'event-scene-owner_private', other_private: 'event-scene-other_private',
    group: 'event-scene-group', social: 'event-scene-social' } as const
  add('analysis-event', 'background', 'background', scene => gated(memory, [
    { ...entry('refresh'), sequence: '{{frozen_context_prefix_through_window_and_suffix}}' },
    entry('refresh', prompt('event-extraction', { scenePolicy: renderPrompt(eventSceneIds[scene]) })),
  ]))
  add('analysis-history', 'background', 'background', () => group([
    { ...entry('history-full'), sequence: '{{frozen_context_prefix_through_window_and_suffix}}' },
    entry('history-full', prompt('summary', { kind: 'history', tokens: settings.chatMemory.historyTokens })),
  ]))
  add('analysis-recent', 'background', 'background', () => group([
    { ...entry('refresh'), sequence: '{{frozen_context_prefix_through_window_and_suffix}}' },
    entry('after-history', prompt('summary', { kind: 'history', tokens: settings.chatMemory.historyTokens }),
      native('assistant', '{{completed_history_summary}}')),
    entry('refresh', prompt('summary', { kind: 'recent', tokens: settings.chatMemory.recentTokens })),
  ]))
  add('tool-selection', 'tools', 'tools', () => group([entry('tool-decision', native('assistant',
    JSON.stringify({ is_main_text: false, tools: ['{{selected_tool_name}}'] })))]))
  add('tool-parameters', 'tools', 'tools', () => group([
    entry('tool-parameters', prompt('tool-usage-text', { tools: '{{selected_tool_descriptions_and_JSON_schemas}}' })),
    { ...entry('tool-parameters', prompt('tool-parameter-text')), tools: [{ type: 'function', function: {
      name: '{{selected_tool_name}}', description: slot('selected_tool_description'), parameters: { $ref: '{{selected_tool_JSON_schema}}' },
    } }] },
  ]))
  add('tool-results', 'tools', 'tools', () => group([entry('tool-history',
    { role: 'assistant', content: null, tool_calls: [{ id: '{{call_id}}', type: 'function',
      function: { name: '{{selected_tool_name}}', arguments: '{{validated_arguments_JSON}}' } }] },
    { role: 'tool', tool_call_id: '{{call_id}}', content: '{{durable_tool_result}}' })]))
  add('tool-terminal', 'tools', 'tools', () => gated(runtime.voice, [entry('terminal', prompt('tool-send-voice'))]))

  const main = rows.filter(row => row.branch === 'main')
  const edges: LayerMonitor['edges'] = main.slice(1).map((row, i) => ({
    from: main[i]!.id, to: row.id, relation: 'next', dashed: false,
  }))
  for (const to of ['analysis-person', 'analysis-event', 'analysis-history', 'analysis-recent'] as const) {
    edges.push({ from: 'reply-context', to, relation: 'frozen-context', dashed: true })
    edges.push({ from: to, to: to === 'analysis-person' ? 'window-records' : to === 'analysis-event' ? 'tool-context' : 'summaries',
      relation: to === 'analysis-event' ? 'memory-retrieval' : 'next-window', dashed: true })
  }
  edges.push({ from: 'analysis-history', to: 'analysis-recent', relation: 'history-first', dashed: true },
    { from: 'tool-context', to: 'tool-selection', relation: 'select-tools', dashed: true },
    { from: 'tool-selection', to: 'tool-parameters', relation: 'next', dashed: false },
    { from: 'tool-parameters', to: 'tool-results', relation: 'invoke', dashed: false },
    { from: 'tool-results', to: 'tool-context', relation: 'continue-reply', dashed: true },
    { from: 'tool-results', to: 'tool-terminal', relation: 'finish', dashed: true })
  return layerMonitorSchema.parse({ revision, readAt, preset: { id: selected('owner_private').id, name: selected('owner_private').name },
    chatEnabled: settings.enabled, rows, edges })
}
