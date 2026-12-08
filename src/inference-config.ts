/** Function-specific model selections and provider-owned reasoning presets. */
import { z } from 'zod'

/** Stable function names are independent of the single Chat execution role. */
export const inferenceFunctions = ['chat', 'recentSummary', 'historySummary', 'eventExtraction', 'eventConsolidation', 'stickerAnalysis', 'personSummary', 'shortSummary', 'personaUpdate', 'personaGuidance', 'personaSummary'] as const
/** A controller-selected inference purpose. */
export type InferenceFunction = typeof inferenceFunctions[number]
/** Preset IDs remain stable when their display name or effort changes. */
export const reasoningPresetSchema = z.object({ id: z.uuid().brand<'ReasoningPresetId'>(), name: z.string().trim().min(1).max(100), value: z.string().trim().min(1).max(256) }).strict()
/** Optimistic revision is independent of the provider's transport revision. */
export const modelPresetsSchema = z.object({ revision: z.number().int().nonnegative(), presets: z.array(reasoningPresetSchema).max(64) }).strict()
/** A default omits provider fields; a preset retains a model-local reference. */
export const reasoningSelectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('default') }).strict(),
  z.object({ mode: z.literal('custom'), value: z.string().min(1).max(256).refine(value => value.trim().length > 0) }).strict(),
  z.object({ mode: z.literal('preset'), id: reasoningPresetSchema.shape.id }).strict(),
])
const functionSchema = z.object({ model: z.string().min(1).nullable().default(null), reasoning: reasoningSelectionSchema.default({ mode: 'default' }) }).strict()
/** Chat requires an explicit model; all other functions may follow it. */
export const chatInferenceSchema = z.object({
  chat: functionSchema.extend({ model: z.string().min(1).default('m365/Claude_Sonnet') }).prefault({}),
  recentSummary: functionSchema.prefault({}), historySummary: functionSchema.prefault({}),
  eventExtraction: functionSchema.prefault({}), eventConsolidation: functionSchema.prefault({}),
  stickerAnalysis: functionSchema.prefault({}),
  personSummary: functionSchema.prefault({}),
  shortSummary: functionSchema.prefault({}), personaUpdate: functionSchema.prefault({}),
  personaGuidance: functionSchema.prefault({}), personaSummary: functionSchema.prefault({}),
}).strict()
/** The resolved choices are persisted before a task can enter the model queue. */
export const resolvedInferenceSchema = z.object({ function: z.enum(inferenceFunctions), model: z.string().min(1),
  reasoningEffort: z.string().max(256).optional(), preset: z.object({ id: reasoningPresetSchema.shape.id, revision: z.number().int().nonnegative() }).strict().optional() }).strict()
/** Frozen function choices used by retries and request evidence. */
export type ResolvedInference = z.infer<typeof resolvedInferenceSchema>

/** Convert only legacy model fields, retaining their effective settings.
 * @param value - Historical controller settings JSON.
 * @returns Detached settings with one authoritative inference configuration.
 */
export function migrateInferenceSettings(value: unknown): Record<string, unknown> {
  const raw = z.record(z.string(), z.unknown()).parse(value)
  if ('chatInference' in raw) return raw
  const { models, reasoningEffort, eventMemory, ...rest } = raw
  const model = z.object({ chat: z.string() }).parse(models ?? { chat: 'm365/Claude_Sonnet' }).chat
  const effort = z.object({ chat: z.string().optional() }).parse(reasoningEffort ?? {}).chat
  const memory = z.record(z.string(), z.unknown()).parse(eventMemory ?? {})
  const { extractionModel, consolidationModel, ...memoryConfig } = memory
  const reasoning = effort?.trim() ? { mode: 'custom' as const, value: effort } : { mode: 'default' as const }
  return { ...rest, eventMemory: memoryConfig, chatInference: chatInferenceSchema.parse({
    chat: { model, reasoning }, recentSummary: { reasoning }, historySummary: { reasoning },
    eventExtraction: { model: extractionModel ?? null, reasoning }, eventConsolidation: { model: consolidationModel ?? null, reasoning },
  }) }
}

/** Complete task-level snapshot, captured before asynchronous preparation. */
export const inferenceSnapshotSchema = z.object({ chat: resolvedInferenceSchema, recentSummary: resolvedInferenceSchema,
  historySummary: resolvedInferenceSchema, eventExtraction: resolvedInferenceSchema, eventConsolidation: resolvedInferenceSchema,
  stickerAnalysis: resolvedInferenceSchema.optional(), personSummary: resolvedInferenceSchema.optional(), shortSummary: resolvedInferenceSchema.optional(),
  personaUpdate: resolvedInferenceSchema.optional(), personaGuidance: resolvedInferenceSchema.optional(), personaSummary: resolvedInferenceSchema.optional() }).strict().transform(value => ({ ...value,
    stickerAnalysis: value.stickerAnalysis ?? { ...value.chat, function: 'stickerAnalysis' as const },
    shortSummary: value.shortSummary ?? {...value.chat,function:'shortSummary' as const},
    personaUpdate: value.personaUpdate ?? {...value.chat,function:'personaUpdate' as const},
    personaGuidance: value.personaGuidance ?? {...value.chat,function:'personaGuidance' as const},
    personaSummary: value.personaSummary ?? {...value.chat,function:'personaSummary' as const},
    personSummary: value.personSummary ?? { ...value.chat, function: 'personSummary' as const } }))
