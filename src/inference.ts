/** Resolve administrator choices once, before durable inference admission. */
import { BotError, type FrozenSettings } from './config.ts'
import { apiChannelStateSchema } from './api-channels.ts'
import { type InferenceFunction, type ResolvedInference } from './inference-config.ts'
import type { Store } from './store.ts'

/** Capture every function against one settings snapshot and one preset observation.
 * @param store - Authoritative preset metadata.
 * @param settings - Settings captured by the task owner.
 * @returns Resolved function choices; missing model-local presets reject admission.
 */
export function captureInference(store: Store, settings: FrozenSettings = store.settings()): Record<InferenceFunction, ResolvedInference> {
  const state = apiChannelStateSchema.parse(store.getMeta('role.api-channels', { channels: [] }))
  const resolve = (key: InferenceFunction): ResolvedInference => {
    const configured = settings.chatInference[key]
    const choice = ['shortSummary','personaUpdate','personaGuidance','personaSummary'].includes(key) && configured.model===null && configured.reasoning.mode==='default' ? settings.chatInference.chat : configured
    const model = choice.model ?? settings.chatInference.chat.model
    const result: ResolvedInference = { function: key, model }
    if (choice.reasoning.mode === 'custom') result.reasoningEffort = choice.reasoning.value
    if (choice.reasoning.mode === 'preset') {
      const match = /^api:([a-f0-9-]{36}):([1-9]\d*):([A-Za-z0-9_-]+)$/.exec(model)
      const channel = match && state.channels.find(channel => channel.id === match[1] && channel.revision === Number(match[2]) && channel.enabled && !channel.deleted)
      const group = channel ? channel.reasoningPresets[Buffer.from(match![3]!, 'base64url').toString('utf8')] : undefined
      const selected = choice.reasoning
      const item = group?.presets.find(item => item.id === selected.id)
      if (!item || !group) throw new BotError('INFERENCE_PRESET_MISSING', `Select a reasoning preset for ${key}`)
      result.reasoningEffort = item.value; result.preset = { id: item.id, revision: group.revision }
    }
    return result
  }
  return { chat: resolve('chat'), recentSummary: resolve('recentSummary'), historySummary: resolve('historySummary'),
    eventExtraction: resolve('eventExtraction'), eventConsolidation: resolve('eventConsolidation'), stickerAnalysis: resolve('stickerAnalysis'),
    personSummary: resolve('personSummary'), shortSummary:resolve('shortSummary'), personaUpdate:resolve('personaUpdate'),
    personaGuidance:resolve('personaGuidance'), personaSummary:resolve('personaSummary') }
}
