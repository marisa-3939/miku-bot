/** Deployment choices for person summaries and local historical reply context. */
import { z } from 'zod'

/** Summary targets are soft token goals; thresholds use strict greater-than comparisons. */
export const personMemoryConfigSchema = z.object({
  enabled: z.boolean().default(true), tokens: z.number().int().positive().max(4000).default(200),
  minimumMessages: z.number().int().nonnegative().default(5), minimumCharacters: z.number().int().nonnegative().default(50),
  batchPeople: z.number().int().min(1).max(32).default(8),
}).strict()

/** Only already stored messages inside this age and receipt cutoff may be restored. */
export const quoteContextConfigSchema = z.object({
  enabled: z.boolean().default(true), maximumAgeMs: z.number().int().positive().default(30 * 86400000),
  before: z.number().int().min(0).max(20).default(3), after: z.number().int().min(0).max(20).default(1),
}).strict()
