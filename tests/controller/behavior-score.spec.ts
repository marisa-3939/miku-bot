/** Arithmetic and wire validation exercise named distributions rather than labels. */
import { expect,it } from 'vitest'
import { choiceScore,choiceResultSchema } from '../../src/behavior-score.ts'
import { behaviorConfigSchema,defaultBehavior } from '../../src/behavior-config.ts'
const result={quality:{meaningless:0,junk:0,advertisement:0,chat:1,important:0},intent:{no:0,maybe:0,yes:1,important:0},quietMs:0,evidence:null}
it('uses all probabilities and clamps negative intention only',()=>{
 expect(choiceScore(result,defaultBehavior,2)).toEqual({quality:.5,intent:.5,score:1.5})
 expect(choiceScore({...result,intent:{no:1,maybe:0,yes:0,important:0}},defaultBehavior,100).score).toBe(.5)
 expect(choiceScore({...result,quality:{meaningless:.5,junk:0,advertisement:0,chat:.5,important:0}},defaultBehavior,0).quality).toBe(0)
})
it('rejects missing categories and invalid totals at the worker interface',()=>{
 expect(choiceResultSchema.safeParse(result).success).toBe(true)
 expect(choiceResultSchema.safeParse({...result,intent:{yes:1}}).success).toBe(false)
 expect(choiceResultSchema.safeParse({...result,intent:{...result.intent,no:1}}).success).toBe(false)
 const {quietMs:_quiet,...missing}=result
 expect(choiceResultSchema.safeParse(missing).success).toBe(false)
 for(const quietMs of [-1,5001,1.5,NaN])expect(choiceResultSchema.safeParse({...result,quietMs}).success).toBe(false)
})
it('rejects unordered global levels and scene thresholds',()=>{
 expect(behaviorConfigSchema.safeParse({...defaultBehavior,alphaLevels:[1,1,2,3,4]}).success).toBe(false)
 expect(behaviorConfigSchema.safeParse({...defaultBehavior,scenes:{...defaultBehavior.scenes,group:{...defaultBehavior.scenes.group,threshold:0}}}).success).toBe(false)
})
