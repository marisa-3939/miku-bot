/** Optional controller-owned persona memory; defaults disabled. Schema 36 uses classified bounded retries before namespace queue retirement. */
import { z } from 'zod'

const pressure = (messages: number, waitMs: number) => z.object({
  messages: z.number().int().min(2).max(4096).default(messages),
  waitMs: z.number().int().min(0).max(86400000).default(waitMs),
}).strict().prefault({})
export const personaConfigSchema = z.object({
  enabled: z.boolean().default(false),
  short: pressure(16, 180000), guidance: pressure(32, 300000),
  coldGuidanceMs: z.number().int().min(60000).max(86400000).default(3600000),
  retainedMessages: z.number().int().min(2).max(4096).default(64),
  refreshAtMessages: z.number().int().min(3).max(8192).default(128),
  middleTokens: z.number().int().min(64).max(2048).default(512),
  longTokens: z.number().int().min(128).max(4096).default(1024),
  middlePacks: z.number().int().min(1).max(8).default(4),
  inputTokens: z.number().int().min(1024).max(131072).default(32768),
  inputBytes: z.number().int().min(4096).max(1048576).default(131072),
  batchWaitMs: z.number().int().min(0).max(300000).default(30000),
  batchSize: z.number().int().min(1).max(16).default(16),
  guidanceBytes: z.number().int().min(1024).max(32768).default(8192),
  journalBytes: z.number().int().min(8192).max(1048576).default(65536),
}).strict().refine(value => value.retainedMessages < value.refreshAtMessages, 'Persona retention must be below refresh threshold')
export type PersonaConfig = z.infer<typeof personaConfigSchema>

/** A pending deadline can only move earlier until its covered messages commit. */
export function pressureDeadline(count: number, first: number, last: number,
  config: { messages: number; waitMs: number }, prior: number | null = null): number | null {
  if (!count) return null
  const wait = Math.max(0, config.waitMs * (config.messages - count) / (config.messages - 1))
  return Math.min(prior ?? Infinity, last + wait, first + config.waitMs)
}
