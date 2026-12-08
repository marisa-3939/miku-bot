/** Model-selected timer labels have administrator-owned timing and score mappings. */
import { z } from 'zod'

/** Only these labels may nominate the next automatic opportunity. */
export const timerChoiceSchema = z.object({
  interval: z.enum(['soon', 'later', 'long', 'very_long', 'off']),
  motivation: z.enum(['certain', 'likely', 'possible', 'unlikely', 'rare']),
}).strict()
/** Validated final-reply labels, independent of the explicit plan tool. */
export type TimerChoice = z.infer<typeof timerChoiceSchema>
const duration = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
/** Global interval mapping, in integer milliseconds; off has no deadline. */
export const timerIntervalsSchema = z.object({
  soonMs: duration, laterMs: duration, longMs: duration, veryLongMs: duration,
}).strict().refine(v => v.soonMs < v.laterMs && v.laterMs < v.longMs && v.longMs < v.veryLongMs,
  'Timer intervals must increase')
/** Stronger motivation lowers the next timer threshold. */
export const timerOffsetsSchema = z.object({
  certain: z.number().finite(), likely: z.number().finite(), possible: z.number().finite(),
  unlikely: z.number().finite(), rare: z.number().finite(),
}).strict().refine(v => v.certain < v.likely && v.likely < v.possible && v.possible < v.unlikely && v.unlikely < v.rare,
  'Timer motivation offsets must increase')
/** A staged nomination captures its mappings before delivery and survives retries. */
export const timerNominationSchema = z.object({
  version: z.literal(1), choice: timerChoiceSchema, intervalMs: duration.nullable(),
  offset: z.number().finite(), settingsRevision: z.number().int().nonnegative(),
  epoch: z.number().int().nonnegative(),
}).strict()
/** Frozen timer mapping saved with the reply result. */
export type TimerNomination = z.infer<typeof timerNominationSchema>

/** Resolve model labels without exposing numeric mappings to the model.
 * @param choice - Validated final-reply labels.
 * @param intervals - Frozen administrator interval mapping.
 * @returns Delay in milliseconds, or null for off.
 */
export function timerDelay(choice: TimerChoice, intervals: z.infer<typeof timerIntervalsSchema>): number | null {
  const keys = { soon: 'soonMs', later: 'laterMs', long: 'longMs', very_long: 'veryLongMs' } as const
  return choice.interval === 'off' ? null : intervals[keys[choice.interval]]
}
