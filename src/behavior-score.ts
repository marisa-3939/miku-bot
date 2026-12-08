/** Named choice distributions and controller-owned score arithmetic. */
import { z } from 'zod'
import type { BehaviorConfig } from './behavior-config.ts'
const probability=z.number().min(0).max(1)
/** Reject missing categories and malformed distributions at the worker API. */
export const choiceResultSchema=z.object({
 quality:z.object({meaningless:probability,junk:probability,advertisement:probability,chat:probability,important:probability}).strict(),
 intent:z.object({no:probability,maybe:probability,yes:probability,important:probability}).strict(),
 quietMs:z.number().int().min(0).max(5000),
 evidence:z.unknown()
}).strict().refine(v=>[v.quality,v.intent].every(p=>Math.abs(Object.values(p).reduce((a,b)=>a+b,0)-1)<0.002),'Invalid probability total')
/** Validated named model distributions. */
export type ChoiceResult=z.infer<typeof choiceResultSchema>
/** Compute both expectations without converting the score into a probability.
 * @param result - Validated worker answers.
 * @param config - Frozen global coefficients.
 * @param alpha - Selected global level.
 * @returns Quality, clamped intention and combined score.
 */
export function choiceScore(result:ChoiceResult,config:BehaviorConfig,alpha:number){
 const quality=Object.entries(result.quality).reduce((s,[k,p])=>s+p*config.qualityWeights[k as keyof typeof result.quality],0)
 const intent=Math.max(0,Object.entries(result.intent).reduce((s,[k,p])=>s+p*config.intentWeights[k as keyof typeof result.intent],0))
 return {quality,intent,score:quality+alpha*intent}
}
