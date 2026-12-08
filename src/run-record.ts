/** Persisted role records keep logical task identity separate from disposable execution identity. */
import { z } from 'zod'
import { retryStateSchema } from './inference-failure.ts'
import { resolvedInferenceSchema } from './inference-config.ts'

/** Strict local records; changing execution identity never resets counted requests or approved models. */
export const runRecordSchema = z.object({ id: z.uuid(), executionId: z.uuid(), corrections: z.number().int().min(0).max(1),
  engine: z.enum(['dsh', 'miku']).optional(),
  localRuntimeVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  runtimeImage: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
  compositionHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  role: z.literal('chat'),
  memoryModel: z.boolean().optional(),
  reasoningEffort: z.string().max(256).optional(),
  inference: resolvedInferenceSchema.optional(),
  model: z.string().regex(/^(?:m365\/[A-Za-z0-9_]+|api:[a-f0-9-]{36}:[1-9]\d*:[A-Za-z0-9_-]+)$/), task: z.object({ id: z.string(), revision: z.number().int().positive(),
    hash: z.string().regex(/^[a-f0-9]{64}$/), modelsHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().nullable(),
  state: z.enum(['ready', 'running', 'waiting_model', 'budget_exhausted', 'interrupted', 'completed', 'failed']),
  activeCall: z.string().nullable(), failure: z.string().nullable(), createdAt: z.number().nonnegative(),
  maxRequests: z.number().int().positive().nullable(), attempts: z.number().int().nonnegative(), final: z.unknown().optional(),
  queuedChat: z.boolean().optional(), retryRequests: z.number().int().nonnegative().optional(), retryPending: z.boolean().optional(),
  retryState: retryStateSchema.optional(),
  requestPolicy: z.literal('scene-v1').optional(),
}).strict()

/** Add execution fields to an existing v2 record without altering its evidence or eligibility.
 * @param value - Untrusted JSON from the v2 controller database.
 * @returns Validated v3 record; partial or inconsistent new fields are rejected.
 */
export function migrateRunRecord(value: unknown): z.infer<typeof runRecordSchema> {
  const current = runRecordSchema.safeParse(value)
  if (current.success) return current.data
  const legacy = runRecordSchema.omit({ executionId: true, corrections: true }).parse(value)
  return runRecordSchema.parse({ ...legacy, executionId: legacy.id, corrections: 0 })
}
