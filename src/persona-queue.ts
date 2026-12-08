/** A failed persona operation abandons only its namespace's bounded queue, never its evidence. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError } from './config.ts'

const resetSchema=z.object({at:z.number(),kind:z.string(),reason:z.string(),job:z.string().nullable(),submissionsThrough:z.number(),
  discardedJobs:z.number(),discardedSubmissions:z.number(),messages:z.array(z.object({conversation:z.string(),through:z.number()}))}).strict()
const stateSchema=z.object({lastReset:resetSchema.nullable().default(null),compactBlockedRevision:z.number().int().default(-1)}).strict()
export const guideCheckSchema=z.object({signature:z.string(),activity:z.number().int(),generation:z.number().int()}).strict()

export class PersonaQueue {
  constructor(readonly store:Store) {}
  state(namespace:string) {
    const row=this.store.db.prepare('SELECT * FROM persona_queue_state WHERE namespace=?').get(namespace)
    return {generation:row?z.number().int().nonnegative().parse(row.generation):0,
      ...stateSchema.parse(row?JSON.parse(String(row.body)):{})}
  }
  assert(namespace:string,generation:number):void {
    if(this.state(namespace).generation!==generation)throw new BotError('PERSONA_QUEUE_CHANGED','The persona request belongs to an abandoned queue')
  }
  register(id:string,generation:number):void {
    this.store.db.prepare('INSERT OR IGNORE INTO persona_queue_jobs VALUES(?,?)').run(id,generation)
    const row=this.store.db.prepare('SELECT generation FROM persona_queue_jobs WHERE id=?').get(id)!
    if(Number(row.generation)!==generation)throw new BotError('PERSONA_QUEUE_CHANGED','An old persona request cannot be re-admitted')
  }
  discarded(conversation:string):number {
    const row=this.store.db.prepare('SELECT * FROM persona_queue_progress WHERE conversation=?').get(conversation)
    return row&&Number(row.epoch)===this.store.contextEpoch(conversation)?Number(row.discarded_through):0
  }
  check(conversation:string):z.infer<typeof guideCheckSchema>|null {
    const row=this.store.db.prepare('SELECT body FROM persona_guide_checks WHERE conversation=?').get(conversation)
    return row?guideCheckSchema.parse(JSON.parse(String(row.body))):null
  }
  saveCheck(conversation:string,value:z.infer<typeof guideCheckSchema>):void {
    this.store.db.prepare('INSERT INTO persona_guide_checks VALUES(?,?) ON CONFLICT(conversation) DO UPDATE SET body=excluded.body')
      .run(conversation,JSON.stringify(guideCheckSchema.parse(value)))
  }
  /** Compare-and-reset makes duplicate/late failure callbacks harmless to newer work. */
  reset(namespace:string,generation:number,job:string|null,reason:string,now:number):boolean {
    return this.store.transaction(()=>{
      const old=this.state(namespace)
      if(old.generation!==generation)return false
      const submissionsThrough=Number(this.store.db.prepare('SELECT coalesce(max(seq),0) n FROM persona_submissions WHERE namespace=?').get(namespace)!.n)
      const messages=this.store.db.prepare('SELECT conversation FROM memory_contexts WHERE namespace=?').all(namespace)
        .map(row=>({conversation:String(row.conversation),through:this.store.messageSequence(String(row.conversation))}))
      const tasks=this.store.db.prepare("SELECT id FROM persona_jobs WHERE namespace=? AND state IN ('ready','running','frozen')").all(namespace)
      for(const row of tasks){
        const id=String(row.id)
        this.store.db.prepare('UPDATE persona_jobs SET state=?,error=? WHERE id=?')
          .run(id===job?(reason.includes('UNKNOWN')?'failed_unknown':'failed'):'discarded',reason,id)
        this.store.db.prepare("UPDATE chat_jobs SET state='cancelled',body=json_set(body,'$.nextAt',NULL,'$.error',?) WHERE id=? AND state NOT IN ('completed','failed','cancelled','superseded')")
          .run(reason,`persona:${id}`)
      }
      const discardedSubmissions=Number(this.store.db.prepare("UPDATE persona_submissions SET state='discarded' WHERE namespace=? AND seq<=? AND state='pending'").run(namespace,submissionsThrough).changes)
      for(const {conversation,through} of messages){
        this.store.db.prepare('INSERT INTO persona_queue_progress VALUES(?,?,?) ON CONFLICT(conversation) DO UPDATE SET epoch=excluded.epoch,discarded_through=excluded.discarded_through')
          .run(conversation,this.store.contextEpoch(conversation),through)
        this.store.db.prepare('UPDATE persona_pressure SET due_at=NULL,body=? WHERE conversation=?').run(JSON.stringify({count:0,first:0,last:0}),conversation)
        this.store.db.prepare('DELETE FROM persona_guide_checks WHERE conversation=?').run(conversation)
      }
      const revision=Number(this.store.db.prepare("SELECT json_extract(body,'$.revision') revision FROM persona_states WHERE namespace=?").get(namespace)?.revision??0)
      const kind=job?String(this.store.db.prepare('SELECT kind FROM persona_jobs WHERE id=?').get(job)?.kind??'maintenance'):'maintenance'
      const lastReset=resetSchema.parse({at:now,kind,reason,job,submissionsThrough,discardedJobs:tasks.length,discardedSubmissions,messages})
      this.store.db.prepare('INSERT INTO persona_queue_state VALUES(?,?,?) ON CONFLICT(namespace) DO UPDATE SET generation=excluded.generation,body=excluded.body')
        .run(namespace,generation+1,JSON.stringify(stateSchema.parse({lastReset,compactBlockedRevision:revision})))
      this.store.audit('persona_queue_reset',{namespace,generation:generation+1,...lastReset})
      return true
    })
  }
}
