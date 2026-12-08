/** Transactional plan operations share the behavior scheduler's durable opportunities. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { resolveChatScene } from './memory-identities.ts'
import { plannedDelaySchema } from './behavior-config.ts'
import { KnownToolFailure } from './tool-batches.ts'

/** Strict model arguments never carry conversation or account authority. */
export const planOperations = z.discriminatedUnion('operation', [
  z.object({operation:z.literal('create'),delay:plannedDelaySchema}).strict(),
  z.object({operation:z.literal('list'),cursor:z.number().int().nonnegative().optional(),limit:z.number().int().min(1).max(50).optional()}).strict(),
  z.object({operation:z.literal('cancel'),id:z.string().min(1)}).strict()
])
/** Providers require an object at the parameter root; operation-specific validation remains strict. */
export const planArguments = z.object({operation:z.enum(['create','list','cancel']),delay:plannedDelaySchema.optional(),id:z.string().min(1).optional(),cursor:z.number().int().nonnegative().optional(),limit:z.number().int().min(1).max(50).optional()}).strict().superRefine((value,ctx)=>{
  const parsed=planOperations.safeParse(value)
  if(!parsed.success) for(const issue of parsed.error.issues)ctx.addIssue({code:'custom',message:issue.message,path:issue.path})
})
type Receipt = {delay:z.infer<typeof plannedDelaySchema>;result:{id:string;createdAt:number;due:number;state:string;replaced:number}}

/** The controller supplies authorization, account scope and reservation ownership. */
export class PlanOpportunities {
  constructor(private store:Store,private clock:()=>number,private scope:(conversation:string)=>string,
    private allowed:(conversation:string)=>boolean,private release:(scope:string)=>void) {}
  /** Commit creation and its idempotency receipt together.
   * @param conversation - Authorized conversation.
   * @param dispatch - Frozen reply batch.
   * @param callId - Admitted native call.
   * @param raw - Relative delay.
   * @returns Original durable creation result on repeated calls.
   */
  create(conversation:string,dispatch:string,callId:string,raw:unknown) {
    const delay=plannedDelaySchema.parse(raw)
    return this.store.transaction(()=>{
      const scene=resolveChatScene(this.store,conversation),cfg=this.store.settings().behavior.scenes[scene]
      if(scene==='group'||!cfg.plannedEnabled||!this.allowed(conversation))throw new KnownToolFailure('PLAN_CREATION_DISABLED')
      const key=`behavior.plan-tool.${dispatch}`,saved=this.store.getMeta<Receipt|null>(key,null)
      if(saved){
        if(saved.delay.value!==delay.value||saved.delay.unit!==delay.unit)throw new KnownToolFailure('PLAN_ALREADY_CREATED')
        return saved.result
      }
      const now=this.clock(),ms=delay.value*{minutes:60000,hours:3600000,days:86400000}[delay.unit]
      if(!Number.isSafeInteger(ms)||!Number.isSafeInteger(now+ms)||ms<cfg.minimumPlanMs||(cfg.maximumPlanMs!==null&&ms>cfg.maximumPlanMs))throw new KnownToolFailure('PLAN_DELAY_INVALID')
      const route=this.store.getMeta<unknown>(`behavior.route.${conversation}`,null)
      if(route===null)throw new KnownToolFailure('PLAN_ROUTE_UNAVAILABLE')
      const scope=this.scope(conversation),id=`plan:${dispatch}`
      const pending=this.store.db.prepare("SELECT id FROM behavior_opportunities WHERE scope=? AND kind='plan' AND state='pending' ORDER BY rowid DESC").all(scope)
      const replaced=cfg.queueLimit===null?[]:pending.slice(cfg.queueLimit-1)
      for(const old of replaced)this.store.db.prepare("UPDATE behavior_opportunities SET state='replaced' WHERE id=?").run(String(old.id))
      const result={id,createdAt:now,due:now+ms,state:'pending',replaced:replaced.length}
      this.store.db.prepare("INSERT INTO behavior_opportunities VALUES(?,?,?,'plan','pending',?,?,?)").run(id,conversation,scope,result.due,this.store.contextEpoch(conversation),JSON.stringify({delay,route,createdAt:now,dispatch,callId,protocol:2}))
      this.store.setMeta(key,{delay,result})
      this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key,conversation)
      this.store.audit('plan_tool_created',{conversation,dispatch,callId,id})
      return result
    })
  }
  private cancellable(id:string,state:string) {
    if(state==='pending')return true
    return state==='queued' && this.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(`behavior:${id}`)?.state==='queued'
      && !this.store.db.prepare('SELECT 1 FROM behavior_decisions WHERE id=?').get(`behavior:${id}`)
  }
  /** Page unfinished plans owned by one conversation.
   * @param conversation - Authorized conversation.
   * @param cursor - Exclusive row sequence.
   * @param limit - Validated page size.
   * @returns Plans and an optional continuation cursor.
   */
  list(conversation:string,cursor=0,limit=20) {
    const rows=this.store.db.prepare("SELECT rowid sequence,* FROM behavior_opportunities WHERE conversation=? AND rowid>? AND (kind='plan' OR (kind='backlog' AND json_extract(body,'$.originTrigger')='plan')) AND state IN ('pending','queued','approved') ORDER BY rowid LIMIT ?").all(conversation,cursor,limit+1)
    return {items:rows.slice(0,limit).map(row=>({id:String(row.id),due:Number(row.due),state:String(row.state),cancellable:this.cancellable(String(row.id),String(row.state))})),nextCursor:rows.length>limit?Number(rows[limit-1]!.sequence):null}
  }
  /** Cancel before judgment starts and release a queued reservation in the same transaction.
   * @param conversation - Authorized conversation.
   * @param id - Exact plan identity.
   * @returns Explicit cancellation or refusal outcome.
   */
  cancel(conversation:string,id:string) {
    return this.store.transaction(()=>{
      const row=this.store.db.prepare("SELECT * FROM behavior_opportunities WHERE conversation=? AND id=? AND (kind='plan' OR (kind='backlog' AND json_extract(body,'$.originTrigger')='plan'))").get(conversation,id)
      if(!row)return {id,status:'unavailable'}
      const state=String(row.state)
      if(state==='cancelled')return {id,status:'already_cancelled'}
      if(!['pending','queued','approved'].includes(state))return {id,status:'finished'}
      if(!this.cancellable(id,state))return {id,status:'already_started'}
      this.store.db.prepare("UPDATE behavior_opportunities SET state='cancelled' WHERE id=?").run(id)
      if(state==='queued'){
        this.store.db.prepare("UPDATE tasks SET state='cancelled' WHERE id=? AND state='queued'").run(`behavior:${id}`)
        this.release(String(row.scope))
      }
      this.store.audit('plan_tool_cancelled',{conversation,id})
      return {id,status:'cancelled'}
    })
  }
}
