/** Four independently ordered static scenes; history and active instructions remain controller-owned. */
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { createMikuChatPreset } from './miku-chat-preset.ts'
import { legacyChatPresetsSchema, legacyChatPresetLayers, type LegacyChatPreset } from './legacy-chat-presets.ts'
import { staticPromptIds, staticPromptDefinition, unknownStaticVariables, renderStaticPrompt } from './static-prompts.ts'
import type { NativeMessage } from './conversation-context.ts'

/** Adapter-owned scenes; selecting an editor tab never grants owner access. */
export const chatScenes = ['owner_private', 'other_private', 'group', 'social'] as const
/** Foreground Chat attempts include failed requests and share one scene-owned allowance. */
export const chatRequestLimits = { owner_private: 4, other_private: 3, group: 3, social: 3 } as const
/** Scene resolved from registered conversation metadata. */
export type ChatScene = typeof chatScenes[number]
/** Validated preview scene. */
export const chatSceneSchema = z.enum(chatScenes)
const blockId = z.uuid().brand<'ChatPromptBlockId'>()
const presetId = z.uuid().brand<'ChatPromptPresetId'>()
/** Ordinary administrator messages contain literal text. */
export const messageBlockSchema = z.object({ id: blockId, kind: z.literal('message'), name: z.string().trim().min(1).max(100),
  enabled: z.boolean(), role: z.enum(['system', 'user', 'assistant']), content: z.string().max(20000) }).strict()
const builtinBlockSchema = z.object({ id: blockId, kind: z.literal('builtin'), functionId: z.enum(staticPromptIds),
  enabled: z.literal(true), role: z.literal('system'), content: z.string().trim().min(1).max(20000),
  note: z.string().max(2000) }).strict().superRefine((value, ctx) => {
  for (const key of unknownStaticVariables(value.functionId, value.content))
    ctx.addIssue({ code: 'custom', path: ['content'], message: `Unknown prompt variable: ${key}` })
})
/** Literal messages and required functions have distinct editable fields. */
export const chatPromptBlockSchema = z.discriminatedUnion('kind', [messageBlockSchema, builtinBlockSchema])
/** Model instruction targets; none impose response length limits. */
export const promptVariablesSchema = z.object({ sentenceTokens: z.number().int().positive(), preferredMessages: z.number().int().positive(),
  maximumMessages: z.number().int().positive(), briefCharacters: z.number().int().positive() }).strict()
  .refine(value => value.preferredMessages <= value.maximumMessages, 'Preferred messages must not exceed the prompt maximum')
/** Independent static scene and retained legacy active messages. */
export const scenePresetSchema = z.object({ blocks: z.array(chatPromptBlockSchema).min(5).max(37), variables: promptVariablesSchema,
  activeBlocks: z.array(messageBlockSchema).max(32) }).strict().superRefine((value, ctx) => {
  for (const id of staticPromptIds) if (value.blocks.filter(block => block.kind === 'builtin' && block.functionId === id).length !== 1)
    ctx.addIssue({ code: 'custom', path: ['blocks'], message: `Required static function must occur once: ${id}` })
  if (new Set(value.blocks.map(block => block.id)).size !== value.blocks.length)
    ctx.addIssue({ code: 'custom', path: ['blocks'], message: 'Block IDs must be unique' })
  if (value.blocks.reduce((sum, block) => sum + block.content.length, 0) > 164000)
    ctx.addIssue({ code: 'custom', path: ['blocks'], message: 'Scene prompt exceeds 164000 characters' })
})
/** Named preset with four independent static scenes. */
export const chatPresetSchema = z.object({ id: presetId, name: z.string().trim().min(1).max(100),
  scenes: z.object({ owner_private: scenePresetSchema, other_private: scenePresetSchema,
    group: scenePresetSchema, social: scenePresetSchema }).strict() }).strict()
/** Selected collection accepted by the administrator save API. */
export const chatPresetsSchema = z.object({ activeId: presetId, presets: z.array(chatPresetSchema).min(1).max(32) }).strict()
  .superRefine((value, ctx) => {
    if (!value.presets.some(preset => preset.id === value.activeId) || new Set(value.presets.map(preset => preset.id)).size !== value.presets.length)
      ctx.addIssue({ code: 'custom', message: 'Selected preset must exist and preset IDs must be unique' })
  })
/** Historical layouts remain readable in frozen work and migrations. */
export const readableChatPresetsSchema = z.union([chatPresetsSchema, legacyChatPresetsSchema])
/** Saved four-scene preset. */
export type ChatPreset = z.infer<typeof chatPresetSchema>
/** Current administrator preset collection. */
export type ChatPresets = z.infer<typeof chatPresetsSchema>
/** Captured scene or original historical output layout. */
export type SelectedChatPreset = (z.infer<typeof scenePresetSchema> & { id: ChatPreset['id']; name: string; scene: ChatScene }) | LegacyChatPreset

/** Create detached defaults.
 * @returns Default companion preset collection.
 */
export function defaultChatPresets(): ChatPresets {
  const preset = createMikuChatPreset()
  return { activeId: preset.id, presets: [preset] }
}

/** Capture one scene without changing historical protocols.
 * @param value - Validated current or frozen collection.
 * @param scene - Adapter-selected scene; local inspection defaults to owner private.
 * @returns Detached model configuration for one reply.
 */
export function activeChatPreset(value: z.infer<typeof readableChatPresetsSchema>, scene: ChatScene = 'owner_private'): SelectedChatPreset {
  const preset = value.presets.find(item => item.id === value.activeId)
  if (!preset) throw new Error('Selected chat preset is missing')
  return structuredClone('scenes' in preset ? { id: preset.id, name: preset.name, scene, ...preset.scenes[scene] } : preset)
}

/** Expand an old layout while preserving its active text and effective file policy.
 * @param preset - Original layout and output targets.
 * @param files - Effective global file policy.
 * @returns Four-scene replacement with the same preset identity.
 */
export function upgradeChatPreset(preset: LegacyChatPreset, files?: string): ChatPreset {
  const history = preset.blocks.findIndex(block => block.kind === 'history')
  const before = preset.blocks.slice(0, history).filter(block => block.kind === 'message')
  const activeBlocks = preset.blocks.slice(history + 1).filter(block => block.kind === 'message')
  const output = preset.output
  const variables = { sentenceTokens: output?.format === 'miku-json-v2' ? output.sentenceTokens : 20,
    preferredMessages: output?.format === 'miku-json-v2' ? output.preferredMessages : 1,
    maximumMessages: output?.format === 'miku-json-v2' ? output.maximumMessages : 4,
    briefCharacters: output && 'maxBriefCharacters' in output ? output.maxBriefCharacters : 80 }
  const scene = () => ({ variables: { ...variables }, activeBlocks: structuredClone(activeBlocks), blocks: [
    ...structuredClone(before), ...staticPromptIds.map(functionId => ({ id: randomUUID(), kind: 'builtin' as const,
      functionId, enabled: true as const, role: 'system' as const, note: '',
      content: functionId === 'files' && files !== undefined ? files : staticPromptDefinition(functionId).template })),
  ] })
  return chatPresetSchema.parse({ id: preset.id, name: preset.name,
    scenes: { owner_private: scene(), other_private: scene(), group: scene(), social: scene() } })
}

/** Render saved static order and the fixed active position.
 * @param preset - Captured scene or historical layout.
 * @param runtime - Controller-owned time and identity variables.
 * @returns Model messages without manager-only notes; missing conditional data omits only its instruction.
 */
export function chatPresetLayers(preset: SelectedChatPreset, runtime: { timeZone?: string; identities?: string; Master?: string } = {}): { static: NativeMessage[]; active: NativeMessage[] } {
  if (!('scene' in preset)) return legacyChatPresetLayers(preset)
  const master = runtime.Master
  return { static: preset.blocks.flatMap((block): NativeMessage[] => {
    if (!block.enabled || !block.content.trim()) return []
    if (block.kind === 'message') return [{ role: block.role, content: master === undefined ? block.content
      : block.content.replaceAll('{{Master}}', () => master) }]
    if (block.functionId === 'history-identity' && runtime.timeZone === undefined ||
      block.functionId === 'participant-mapping' && runtime.identities === undefined) return []
    return [{ role: 'system', content: renderStaticPrompt(block.content, { ...preset.variables, ...runtime }) }]
  }), active: preset.activeBlocks.filter(block => block.enabled && block.content.trim()).map(block => ({ role: block.role, content: block.content })) }
}

/** Assemble a captured scene around controller-owned history.
 * @param preset - Frozen scene or historical layout.
 * @param history - Retained projections.
 * @param tools - Complete native tool history.
 * @returns Static, history, active and tool messages in order.
 */
export function assembleChatPreset(preset: SelectedChatPreset, history: readonly NativeMessage[], tools: readonly NativeMessage[] = []): NativeMessage[] {
  const layers = chatPresetLayers(preset)
  return [...layers.static, ...history, ...layers.active, ...tools]
}

export { cleanChatReply } from './legacy-chat-presets.ts'
