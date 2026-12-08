/** Deployment configuration and frozen role mappings. */
import { z } from 'zod'
import { personaConfigSchema } from './persona-config.ts'
import { behaviorConfigSchema, readBehaviorConfig } from './behavior-config.ts'
import { chatPresetsSchema, readableChatPresetsSchema, defaultChatPresets } from './chat-presets.ts'
import { eventMemoryConfigSchema } from './memory-config.ts'
import { chatInferenceSchema, migrateInferenceSettings } from './inference-config.ts'
import { functionalPromptsSchema } from './functional-prompts.ts'
import { stickerConfigSchema } from './sticker-types.ts'
import { personMemoryConfigSchema, quoteContextConfigSchema } from './person-memory-config.ts'

export const roles = {
  chat: 'm365/Claude_Sonnet',
} as const
export type Role = keyof typeof roles
export const settingsSchema = z.object({
  behavior: behaviorConfigSchema,
  personaMemory: personaConfigSchema.prefault({}),
  eventMemory: eventMemoryConfigSchema.prefault({}),
  personMemory: personMemoryConfigSchema.prefault({}),
  quoteContext: quoteContextConfigSchema.prefault({}),
  enabled: z.boolean().default(false),
  chatContext: z.object({
    retainedMessages: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(128),
    refreshAtMessages: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(256),
  }).strict().refine(value => value.retainedMessages < value.refreshAtMessages,
    'Retained messages must be fewer than the refresh threshold').default({ retainedMessages: 128, refreshAtMessages: 256 }),
  chatDelivery: z.object({ minimumDelayMs: z.number().int().nonnegative().default(2000),
    maximumDelayMs: z.number().int().nonnegative().default(4000) }).strict()
    .refine(value => value.minimumDelayMs <= value.maximumDelayMs, 'Invalid message delay range')
    .default({ minimumDelayMs: 2000, maximumDelayMs: 4000 }),
  chatMemory: z.object({ recentPacks: z.number().int().positive().default(7), recentTokens: z.number().int().positive().default(512),
    historyTokens: z.number().int().positive().default(1024) }).strict().default({ recentPacks: 7, recentTokens: 512, historyTokens: 1024 }),
  chatRetry: z.object({ offsetsMs: z.array(z.number().int().positive()).length(3).default([10000, 30000, 60000]) })
    .strict().refine(value => value.offsetsMs.every((offset, index) => index === 0 || offset > value.offsetsMs[index - 1]!),
      'Retry offsets must increase').default({ offsetsMs: [10000, 30000, 60000] }),
  coalesceMs: z.number().int().min(0).default(1500),
  functionalPrompts: functionalPromptsSchema.refine(value => value.files === undefined, 'Static file policy belongs to preset scenes'),
  chatInference: chatInferenceSchema.prefault({}),
  stickerCache: stickerConfigSchema.prefault({}),
  chatPresets: chatPresetsSchema.default(defaultChatPresets),
  apiBase: z.url().default('http://127.0.0.1:8082/v1'),
  requestTimeoutMs: z.number().int().min(1000).default(120000),
  maxAttachmentBytes: z.number().int().min(1).max(20971520).default(20971520),
  /** Legacy budget retained for frozen executions and older management clients. */
  chatRequestBudget: z.number().int().min(1).max(10).default(3),
}).strict()
export type Settings = z.infer<typeof settingsSchema>
/** Historical frozen settings accept their original preset generation without converting it. */
export const frozenSettingsSchema = z.preprocess(migrateInferenceSettings, settingsSchema.extend({ behavior: z.unknown().optional().transform(readBehaviorConfig), chatPresets: readableChatPresetsSchema.default(defaultChatPresets), functionalPrompts: functionalPromptsSchema }))
/** Captured settings retain historical protocol semantics. */
export type FrozenSettings = z.infer<typeof frozenSettingsSchema>
/** Dashboard-owned settings, independent of model and credential configuration. */
export const chatSettingsSchema = settingsSchema.pick({ behavior: true, enabled: true, coalesceMs: true, chatContext: true,
  chatDelivery: true, chatMemory: true, chatRetry: true, chatPresets: true, functionalPrompts: true, stickerCache: true,
  personaMemory: true, personMemory: true, quoteContext: true }).extend({ chatPresets: chatPresetsSchema })
/** Project dashboard-owned fields from a complete validated configuration.
 * @param settings - Current or frozen controller settings.
 * @returns Only fields accepted by the dashboard save API.
 */
export function projectChatSettings(settings: Settings): z.infer<typeof chatSettingsSchema> {
  return chatSettingsSchema.strip().parse(settings)
}
/** Function models and reasoning selections, with the legacy budget for older clients. */
export const modelSettingsSchema = settingsSchema.pick({ chatInference: true, chatRequestBudget: true })
/** Revision-bound write; conflicts leave persisted configuration untouched. */
export const chatSettingsWriteSchema = z.object({ revision: z.number().int().nonnegative(), value: chatSettingsSchema }).strict()
export class BotError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'BotError'
  }
}
export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
import { createHash } from 'node:crypto'
