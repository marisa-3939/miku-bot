/** Administrator-owned semantic admission, proactive timing and sleep policy. */
import { z } from 'zod'
import { timerIntervalsSchema, timerOffsetsSchema } from './timer-policy.ts'

const positive = z.number().int().positive()
const quiet = z.number().int().min(0).max(5000)
const coefficient = z.number().finite().nonnegative()
const attentionSchema = z.object({
  directedHeat: coefficient, replyHeat: coefficient, maximumHeat: coefficient,
  heatHalfLifeMs: positive, fatigueHalfLifeMs: positive,
  fatigueStart: coefficient, fatigueStep: coefficient, maximumFatigueOffset: coefficient,
  heatStep: coefficient,
}).strict()
const scene = z
  .object({
    forceWakeEnabled: z.boolean().default(false),
    forceWakeWindowMs: positive.default(40000),
    forceWakeCount: positive.default(3),
    alphaLevel: z.number().int().min(0).max(4),
    threshold: z.number().finite(),
    sleepOffset: z.number().nonnegative().finite(),
    eventOffsets: z.object({ poke:z.number().finite(), mention:z.number().finite(), quote:z.number().finite(), proactiveReply:z.number().finite() }).strict(),
    timerEnabled: z.boolean(),
    limit: positive,
    plannedEnabled: z.boolean(),
    queueLimit: positive.nullable(),
    maximumPlanMs: positive.nullable(),
    minimumPlanMs: positive,

  })
  .strict()
function defaults(threshold: number, sleepOffset: number, queueLimit: number | null) {
  return {
    forceWakeEnabled: false, forceWakeWindowMs: 40000, forceWakeCount: 3,
    alphaLevel: 2, threshold, sleepOffset,
    eventOffsets: { poke: -0.03, mention: 0, quote: 0, proactiveReply: 0 },
    timerEnabled: true,
    limit: 2,
    plannedEnabled: true,
    queueLimit,
    maximumPlanMs: null,
    minimumPlanMs: 5 * 60000,

  }
}
/** Default four-scene policy; every tunable is persisted and editable. */
export const defaultBehavior = {
  scenes: {
    owner_private: { ...ownerDefaults(), forceWakeEnabled: true, defaultQuietMs: 1500, unansweredPenalty: 0.15 },
    other_private: { ...defaults(0.2, 0.4, 1), defaultQuietMs: 2000, timerEnabled: false, eventOffsets: { poke: 0, mention: 0, quote: 0, proactiveReply: 0 } },
    group: { ...defaults(0.3, 0.3, 1), defaultQuietMs: 3000,
      attention: { directedHeat: 0.5, replyHeat: 1, maximumHeat: 4, heatHalfLifeMs: 600000,
        fatigueHalfLifeMs: 1800000, fatigueStart: 6, fatigueStep: 0.18, maximumFatigueOffset: 1.2, heatStep: 0.06 },
      plannedEnabled: false, eventOffsets: { poke: -0.03, mention: -0.08, quote: 0, proactiveReply: 0 } },
    social: {
      ...defaults(0.4, 0, 3),
      maximumPlanMs: 48 * 3600000,
      eventOffsets: { poke: 0, mention: 0, quote: 0.03, proactiveReply: 0.08 }
    }
  },
  timerIntervals: { soonMs: 1200000, laterMs: 2400000, longMs: 7200000, veryLongMs: 21600000 },
  timerOffsets: { certain: -0.487, likely: -0.181, possible: -0.082, unlikely: -0.031, rare: 0.104 },
  alphaLevels: [0.72, 0.893, 0.971, 1.177, 1.775],
  jitter: 0.02,
  qualityWeights: { meaningless: -0.5, junk: -0.4, advertisement: -1, chat: 0.5, important: 0.8 },
  intentWeights: { no: -0.25, maybe: 0.2, yes: 0.5, important: 1 },
  sleepIdleMs: 30 * 60000,
  awakeMs: 20 * 60000,
  localAwakeMs: 10 * 60000,
  graceMs: 30 * 60000,
  contextMessages: 24,
  contextTokens: 4096,
  nightBatchMin: 1,
  nightBatchMax: 2,
  backlogDelayMinMs: 15000,
  backlogDelayMaxMs: 25000,
  wakeCurve: [
    { minute: 390, density: 0.01 },
    { minute: 450, density: 0.08 },
    { minute: 510, density: 1 },
    { minute: 600, density: 0.75 },
    { minute: 720, density: 0 }
  ]
}
function ownerDefaults() {
  const { limit: _limit, ...value } = defaults(0.1, 0.15, null)
  return value
}
/** Parsed controller settings; clock and sleep state are never model writable. */
const currentBehaviorSchema = z
  .object({
    scenes: z.object({
      owner_private: scene.omit({limit:true}).extend({defaultQuietMs:quiet,unansweredPenalty:coefficient}),
      other_private: scene.extend({defaultQuietMs:quiet}),
      group: scene.extend({defaultQuietMs:quiet,attention:attentionSchema}), social: scene,
    }).strict(),
    timerIntervals: timerIntervalsSchema,
    timerOffsets: timerOffsetsSchema,
    alphaLevels: z.array(z.number().nonnegative().finite()).length(5).refine(v=>v.every((n,i)=>i===0 || n>v[i-1]!)),
    jitter: z.number().nonnegative().finite(),
    qualityWeights: z.object({ meaningless:z.number().finite(),junk:z.number().finite(),advertisement:z.number().finite(),chat:z.number().finite(),important:z.number().finite() }).strict(),
    intentWeights: z.object({ no:z.number().finite(),maybe:z.number().finite(),yes:z.number().finite(),important:z.number().finite() }).strict(),
    sleepIdleMs: positive,
    awakeMs: positive,
    localAwakeMs: positive,
    graceMs: positive,
    contextMessages: positive.max(256),
    contextTokens: positive.min(1024).max(8192),
    nightBatchMin: positive,
    nightBatchMax: positive,
    backlogDelayMinMs: positive,
    backlogDelayMaxMs: positive,
    wakeCurve: z
      .array(z.object({ minute: z.number().min(390).max(720), density: z.number().nonnegative() }).strict())
      .min(2)
  })
  .strict()
  .refine(
    (v) =>
      v.nightBatchMin <= v.nightBatchMax &&
      v.backlogDelayMinMs <= v.backlogDelayMaxMs &&
      v.wakeCurve.some((p) => p.density > 0) &&
      v.wakeCurve.every((p, i) => i === 0 || p.minute > v.wakeCurve[i - 1]!.minute),
    'Invalid timing or wake curve'
  )
  .refine(v => !v.scenes.group.plannedEnabled && v.scenes.owner_private.queueLimit===null && v.scenes.social.maximumPlanMs!==null && v.scenes.social.maximumPlanMs<=48*3600000, 'Unsupported scene capability or social horizon')
  .refine(v=>v.scenes.owner_private.threshold<v.scenes.other_private.threshold && v.scenes.other_private.threshold<v.scenes.group.threshold && v.scenes.group.threshold<v.scenes.social.threshold,"Scene thresholds must increase")
  .default(defaultBehavior)
/** A model may nominate one relative delay, never an action or absolute timestamp. */
export const plannedDelaySchema = z
  .object({ value: z.number().positive().finite(), unit: z.enum(['minutes', 'hours', 'days']) })
  .strict()
/** Current writes reject retired timer fields and invalid mappings. */
export const behaviorConfigSchema = currentBehaviorSchema
/** Read historical frozen settings without rewriting their stored evidence.
 * @param raw - Current or historical settings.
 * @returns Current score settings for runtime consumers.
 */
export function readBehaviorConfig(raw: unknown): BehaviorConfig { return z.preprocess(raw=>{
 const parsed=z.record(z.string(),z.unknown()).safeParse(raw)
 if(!parsed.success)return raw
 const old=parsed.data
 if(old.scenes===undefined)return raw
 const scenes=z.record(z.string(),z.record(z.string(),z.unknown())).parse(old.scenes)
 return {...defaultBehavior,...old,scenes:Object.fromEntries(Object.entries(scenes).map(([key,value])=>{
 const {bias,prompt,cap,sleepBias,sleepPrompt,triggerBias,levels,level,timerMs,timerMaximumMs,timerMultiplier,coldMs,...rest}=value
 if(key==='owner_private')delete rest.limit
 return [key,{...defaultBehavior.scenes[key as keyof typeof defaultBehavior.scenes],...rest}]
 }))}
},currentBehaviorSchema).parse(raw) }
/** Validated behavior configuration. */
export type BehaviorConfig = z.infer<typeof currentBehaviorSchema>
