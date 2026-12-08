/** Draft previews use the production static renderer without reading private conversation state. */
import { z } from 'zod'
import { chatSettingsSchema } from './config.ts'
import { activeChatPreset, chatPresetLayers, chatSceneSchema } from './chat-presets.ts'
import { functionalPromptCatalog, renderPrompt, type PromptId } from './functional-prompts.ts'

/** Explicit scene selection does not change the adapter's runtime scene. */
export const promptPreviewSchema = z.object({ value: chatSettingsSchema, scene: chatSceneSchema }).strict()

/** Render a draft with material placeholders and unchanged capability conditions.
 * @param raw - Untrusted draft and editor-selected scene.
 * @returns Ordered model instructions without notes, real history or model calls.
 */
export function previewChatPrompts(raw: unknown) {
  const { value, scene } = promptPreviewSchema.parse(raw), preset = activeChatPreset(value.chatPresets, scene)
  const layers = chatPresetLayers(preset, { timeZone: '{{timeZone}}', identities: '{{identities}}', Master: '{{Master}}' })
  const catalog = functionalPromptCatalog(value.functionalPrompts)
  const placeholder = (id: PromptId, variables: Record<string, unknown> = {}) => {
    const item = catalog.find(block => block.id === id)!
    const values = Object.fromEntries(item.variables.filter(key => !key.startsWith('policy:')).map(key => [key, `{{${key}}}`]))
    return { id, appliesWhen: item.condition, role: 'system', content: renderPrompt(id, { ...values, ...variables }, value.functionalPrompts) }
  }
  return { preset: preset.name, scene, static: [...layers.static,...(['emotion-rules','tool-selector','tool-final-example','behavior-timer-choice','qq-reply-static','memory-static'] as const).map(id=>placeholder(id))],
    memory: [{ kind: 'committed-memory-placeholder' }], history: [{ kind: 'conversation-history-placeholder' },
      placeholder('quote-material'), placeholder('person-material'), { kind: 'selected-incoming-placeholder' }, placeholder('emotion-state')],
    active: [...layers.active, placeholder('reply-target'), placeholder('person-identities'), placeholder('recalls'), placeholder('tool-attention'), placeholder('memory-state'), placeholder('behavior-reply'),
      ...(scene==='social'?[]:[placeholder('behavior-reply-targets')])],
    background: [placeholder('person-summary', { tokens: value.personMemory.tokens }), placeholder('summary', { kind: 'recent', tokens: value.chatMemory.recentTokens }),
      placeholder('summary', { kind: 'history', tokens: value.chatMemory.historyTokens }),
      placeholder('event-extraction', { scenePolicy: renderPrompt(({owner_private:'event-scene-owner_private',other_private:'event-scene-other_private',group:'event-scene-group',social:'event-scene-social'} as const)[scene]) }), placeholder('event-repair'),
      ...(['event-consolidation', 'event-links', 'middle-material', 'middle-json', 'recent-json',
        'reply-task', 'summary-task', 'memory-task', 'format-repair'] as const).map(id => placeholder(id))],
    tools: catalog.filter(block => block.layer === 'tools').map(({ content, condition, id }) => ({ id, content, condition })) }
}
