/** Historical frozen layouts retain their movable history separator and original output limits. */
import { z } from 'zod'
import { renderPrompt } from './functional-prompts.ts'
import type { NativeMessage } from './conversation-context.ts'

const blockId = z.uuid().brand<'ChatPromptBlockId'>()
const presetId = z.uuid().brand<'ChatPromptPresetId'>()
const common = z.object({ id: blockId, name: z.string().trim().min(1).max(100) })
/** Missing output configuration retains legacy plain replies. */
export const legacyChatOutputSchema = z.discriminatedUnion('format', [
  z.object({ format: z.literal('plain') }).strict(),
  z.object({ format: z.literal('miku-json-v1'), maxBodyCharacters: z.number().int().min(1).max(20000),
    maxBriefCharacters: z.number().int().min(1).max(2000) }).strict(),
  z.object({ format: z.literal('miku-json-v2'), maxBriefCharacters: z.number().int().min(1).max(2000),
    sentenceTokens: z.number().int().positive().default(20), preferredMessages: z.number().int().positive().default(1),
    maximumMessages: z.number().int().positive().default(4) }).strict()
    .refine(value => value.preferredMessages <= value.maximumMessages, 'Preferred messages must not exceed the prompt maximum'),
])
/** Message roles never grant tools or management authority. */
export const legacyChatPromptBlockSchema = z.discriminatedUnion('kind', [
  common.extend({ kind: z.literal('message'), enabled: z.boolean(), role: z.enum(['system', 'user', 'assistant']),
    content: z.string().max(20000) }).strict(),
  common.extend({ kind: z.literal('history'), enabled: z.literal(true) }).strict(),
])
/** A preset includes history once; repeated windows cannot inflate context or tool history. */
export const legacyChatPresetSchema = z.object({ id: presetId, name: z.string().trim().min(1).max(100),
  output: legacyChatOutputSchema.optional(), blocks: z.array(legacyChatPromptBlockSchema).min(1).max(32) }).strict().superRefine((value, ctx) => {
  if (value.blocks.filter(block => block.kind === 'history').length !== 1)
    ctx.addIssue({ code: 'custom', message: 'A preset requires exactly one enabled history block', path: ['blocks'] })
  if (new Set(value.blocks.map(block => block.id)).size !== value.blocks.length)
    ctx.addIssue({ code: 'custom', message: 'Block IDs must be unique', path: ['blocks'] })
  if (value.blocks.reduce((sum, block) => sum + (block.kind === 'message' ? block.content.length : 0), 0) > 64000)
    ctx.addIssue({ code: 'custom', message: 'Preset text exceeds 64000 characters', path: ['blocks'] })
})
/** Validated selected preset and retained alternatives. */
export const legacyChatPresetsSchema = z.object({ activeId: presetId, presets: z.array(legacyChatPresetSchema).min(1).max(32) }).strict()
  .superRefine((value, ctx) => {
    if (!value.presets.some(preset => preset.id === value.activeId) || new Set(value.presets.map(preset => preset.id)).size !== value.presets.length)
      ctx.addIssue({ code: 'custom', message: 'Selected preset must exist and preset IDs must be unique' })
  })
/** Frozen prompt layout used by Chat. */
export type LegacyChatPreset = z.infer<typeof legacyChatPresetSchema>
/** Saved administrator preset collection. */
export type LegacyChatPresets = z.infer<typeof legacyChatPresetsSchema>

/** Select a detached layout after configuration validation.
 * @param value - Validated collection containing its selected ID.
 * @returns Active preset, independent of subsequent administrator edits.
 */
export function activeLegacyChatPreset(value: LegacyChatPresets): LegacyChatPreset {
  const preset = value.presets.find(item => item.id === value.activeId)
  if (!preset) throw new Error('Selected chat preset is missing')
  return structuredClone(preset)
}

/** Order preset messages around history, then enforce the selected output format before native tool history.
 * @param preset - Frozen, validated prompt blocks.
 * @param history - Window instructions and retained messages preserving their original roles.
 * @param tools - Complete controller-owned tool history.
 * @returns New native messages without importing upstream conversation history.
 */
export function assembleLegacyChatPreset(preset: LegacyChatPreset, history: readonly NativeMessage[],
  tools: readonly NativeMessage[] = []): NativeMessage[] {
  const layers = legacyChatPresetLayers(preset)
  return [...layers.static, ...history, ...layers.active, ...tools]
}

/** Resolve the prompt blocks around their single history separator.
 * @param preset - Administrator-selected layout frozen for this reply.
 * @returns Stable prefix messages and post-history active messages.
 */
export function legacyChatPresetLayers(preset: LegacyChatPreset): { static: NativeMessage[]; active: NativeMessage[] } {
  const result: { static: NativeMessage[]; active: NativeMessage[] } = { static: [], active: [] }
  let layer: 'static' | 'active' = 'static'
  for (const block of preset.blocks) {
    if (block.kind === 'history') { layer = 'active'; continue }
    if (!block.enabled) continue
    const content = block.content
    if (content.trim()) result[layer].push({ role: block.role, content })
  }
  if (!preset.output || preset.output.format === 'plain') result.static.push({ role: 'system', content: renderPrompt('plain-output') })
  if (preset.output?.format === 'miku-json-v1') result.static.push({ role: 'system', content:
    renderPrompt('output-v1', { maxBriefCharacters: preset.output.maxBriefCharacters, maxBodyCharacters: preset.output.maxBodyCharacters }) })
  if (preset.output?.format === 'miku-json-v2') result.static.push({ role: 'system', content:
    renderPrompt('output-v2', { maxBriefCharacters: preset.output.maxBriefCharacters, sentenceTokens: preset.output.sentenceTokens, preferredMessages: preset.output.preferredMessages, maximumMessages: preset.output.maximumMessages }) })
  return result
}

/** Remove only the legacy bot metadata prefix, retaining the rest of a reply verbatim.
 * @param value - Generated assistant text or a retained legacy message.
 * @returns Reply text without a leading retained bot label.
 */
export function cleanChatReply(value: string): string {
  return value.replace(/^\s*\[QQ [^;\]\r\n]+;\s*bot\]\s*/, '')
}
