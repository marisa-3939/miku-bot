/** Validated deployment choices for episodic memory and its independent models. */
import { z } from 'zod'

/** Runtime tunables are persisted with ordinary Chat settings. */
export const eventMemoryConfigSchema = z.object({
  enabled: z.boolean().default(true),
  idleMs: z.number().int().positive().default(5 * 86400000),
  consolidationMs: z.number().int().positive().default(5 * 86400000),
  minimumChanges: z.number().int().positive().default(5),
  batchCharacters: z.number().int().min(4000).max(100000).default(24000),
  bindingTtlMs: z.number().int().positive().default(86400000),
}).strict()
