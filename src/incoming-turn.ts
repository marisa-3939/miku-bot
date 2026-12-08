/** Revisable incoming judgments settle before a reply acquires immutable model work. */
import { z } from 'zod'
import type { Store, ConversationMessage } from './store.ts'
import { resolveChatScene } from './memory-identities.ts'
import { AirReading, quietDelay } from './air-reading.ts'

const actorSchema=z.object({participant:z.string(),messageIds:z.array(z.string()),directed:z.boolean(),decision:z.string(),
  accepted:z.boolean(),quietMs:z.number().int().min(0).max(5000),completedAt:z.number()}).strict()
const turnSchema=z.object({version:z.literal(1),dispatch:z.string(),epoch:z.number(),revision:z.number(),inputVersion:z.number(),
  taskIds:z.array(z.string()),messageIds:z.array(z.string()),acceptedMessageIds:z.array(z.string()),
  state:z.enum(['judging','quiet','admitted','skipped','cancelled']),draws:z.record(z.string(),z.number()),
  actors:z.array(actorSchema),deadline:z.number().nullable(),cutoff:z.number()}).strict()
/** Durable pre-model progress; actor results are scoped to an exact input revision. */
export type IncomingTurn=z.infer<typeof turnSchema>
/** Complete admitted task selection; rejected actors never become delivery targets. */
export interface IncomingAdmission { dispatch:string; taskIds:string[]; messageIds:string[]; cutoff:number }
/** Frozen parameters passed to the existing semantic score owner. */
export interface IncomingAssessment { decision:string; dispatch:string; messageIds:string[]; allMessageIds:string[]; draw:number }

/** Serializes judgment revisions and owns cancellable, wakeable quiet deadlines. */
export class IncomingTurns {
  private listeners=new Map<string,Set<()=>void>>()
  constructor(private store:Store,private air:AirReading,
    private assess:(conversation:string,input:IncomingAssessment,signal:AbortSignal)=>Promise<void>,
    private finalize:(conversation:string,accepted:boolean)=>void,
    private allowed:(conversation:string)=>boolean,private clock:()=>number,private random:()=>number) {}
  /** Signal a committed input or recall without starting a second judgment.
   * @param conversation - Input owner.
   */
  changed(conversation:string):void {
    this.air.save(conversation,`behavior.air.input.${conversation}`,this.inputVersion(conversation)+1)
    for(const listener of this.listeners.get(conversation)??[])listener()
  }
  private inputVersion(conversation:string) { return z.number().int().nonnegative().parse(this.store.getMeta(`behavior.air.input.${conversation}`,0)) }
  /** Read one validated checkpoint for generation, delivery and diagnostics.
   * @param dispatch - Logical batch identity.
   * @returns Stored turn, or null for historical and proactive work.
   */
  read(dispatch:string):IncomingTurn|null { return turnSchema.nullable().parse(this.store.getMeta(`behavior.air.turn.${dispatch}`,null)) }
  /** Whether a recall should revise the incoming batch instead of aborting generation.
   * @param conversation - Recall owner.
   * @returns True while judgment or quiet waiting is revisable.
   */
  settling(conversation:string):boolean {
    const dispatch=this.store.getMeta<string|null>(`behavior.air.pending.${conversation}`,null)
    const turn=dispatch?this.read(dispatch):null
    return !!turn&&(['judging','quiet'].includes(turn.state)||turn.state==='admitted'
      &&this.store.getMeta(`chat.dispatch.v2.${turn.dispatch}`,null)===null
      &&!!this.store.db.prepare("SELECT 1 FROM tasks WHERE conversation=? AND state='queued' AND json_extract(result,'$.dispatchId')=? LIMIT 1").get(conversation,turn.dispatch))
  }
  /** Rejudge late input after asynchronous prerequisites, before Chat freezes any request.
   * @param conversation - Original input owner.
   * @param dispatch - Admission whose prerequisites just settled.
   * @returns True when the scheduler must collect and judge the current input again.
   */
  reopen(conversation:string,dispatch:string):boolean {
    const turn=this.read(dispatch)
    if(!turn||turn.state!=='admitted'||turn.epoch!==this.store.contextEpoch(conversation)
      ||this.store.getMeta(`chat.dispatch.v2.${dispatch}`,null)!==null||turn.inputVersion===this.inputVersion(conversation))return false
    turn.state='quiet'
    this.save(conversation,turn)
    return true
  }
  /** Retire unstarted input when the adapter or global reply switch is disabled.
   * @param conversation - Conversation losing input authorization.
   */
  invalidate(conversation:string):void {
    const dispatch=this.store.getMeta<string|null>(`behavior.air.pending.${conversation}`,null),turn=dispatch?this.read(dispatch):null
    if(turn&&this.settling(conversation)){turn.state='cancelled';this.save(conversation,turn)}
    this.store.db.prepare("UPDATE tasks SET state='cancelled',error='CHAT_ACCESS_DENIED' WHERE conversation=? AND state='queued' AND json_extract(body,'$.behavior') IS NULL").run(conversation)
    this.changed(conversation)
  }
  private save(conversation:string,turn:IncomingTurn) { this.air.save(conversation,`behavior.air.turn.${turn.dispatch}`,turn) }
  private tasks(conversation:string) {
    return this.store.db.prepare("SELECT id,body FROM tasks WHERE conversation=? AND state='queued' AND json_extract(body,'$.behavior') IS NULL ORDER BY rowid").all(conversation)
      .map(row=>({id:String(row.id),body:z.object({messageIds:z.array(z.string())}).loose().parse(JSON.parse(String(row.body)))}))
  }
  private messages(conversation:string,ids:string[]):ConversationMessage[] {
    return this.store.db.prepare(`SELECT body FROM context_messages m WHERE conversation=? AND id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS(SELECT 1 FROM qq_recalls r WHERE r.conversation=m.conversation AND r.message=m.id) ORDER BY seq`)
      .all(conversation,JSON.stringify(ids)).map(row=>JSON.parse(String(row.body)) as ConversationMessage)
  }
  private preparing(conversation:string):boolean {
    return !!this.store.db.prepare(`SELECT 1 FROM qq_receipts q WHERE conversation=? AND state IN ('pending','preparing','prepared')
      AND NOT EXISTS(SELECT 1 FROM qq_recalls r WHERE r.conversation=q.conversation AND r.message=q.id) LIMIT 1`).get(conversation)
  }
  private wait(conversation:string,ms:number|null,signal:AbortSignal):Promise<void> {
    signal.throwIfAborted()
    return new Promise((resolve,reject)=>{
      let timer:ReturnType<typeof setTimeout>|undefined
      const listeners=this.listeners.get(conversation)??new Set<()=>void>()
      this.listeners.set(conversation,listeners)
      const dispose=()=>{if(timer!==undefined)clearTimeout(timer);listeners.delete(done);if(!listeners.size)this.listeners.delete(conversation);signal.removeEventListener('abort',cancel)}
      const done=()=>{dispose();resolve()}
      const cancel=()=>{dispose();reject(signal.reason)}
      listeners.add(done);signal.addEventListener('abort',cancel,{once:true})
      if(ms!==null)timer=setTimeout(done,Math.max(0,ms))
    })
  }
  /** Revise queued input until quiet, then atomically commit actor effects and task selection.
   * @param conversation - Non-social incoming conversation.
   * @param signal - Scheduler lifetime, cancellation and context-clear signal.
   * @returns Accepted tasks, or null when no input is eligible for generation.
   */
  async prepare(conversation:string,signal:AbortSignal):Promise<IncomingAdmission|null> {
    const scene=resolveChatScene(this.store,conversation)
    if(scene==='social')throw new Error('Social input does not use incoming quiet turns')
    const epoch=this.store.contextEpoch(conversation),pending=this.store.getMeta<string|null>(`behavior.air.pending.${conversation}`,null)
    let turn=pending?this.read(pending):null
    if(turn?.epoch!==epoch||turn&&!['quiet','judging'].includes(turn.state))turn=null
    let resumeQuiet=turn?.state==='quiet'
    for(;;) {
      signal.throwIfAborted()
      if(this.store.contextEpoch(conversation)!==epoch)return null
      if(!this.store.settings().enabled||!this.allowed(conversation)){this.invalidate(conversation);return null}
      if(this.preparing(conversation)) {await this.wait(conversation,null,signal);continue}
      const tasks=this.tasks(conversation),messages=this.messages(conversation,tasks.flatMap(task=>task.body.messageIds))
      const messageIds=messages.map(message=>message.id),valid=new Set(messageIds)
      const taskIds=tasks.filter(task=>task.body.messageIds.some(id=>valid.has(id))).map(task=>task.id)
      if(!taskIds.length) {
        if(turn){turn.state='cancelled';this.save(conversation,turn)}
        return null
      }
      if(!turn) {
        turn={version:1,dispatch:taskIds[0]!,epoch,revision:-1,inputVersion:-1,taskIds:[],messageIds:[],acceptedMessageIds:[],
          state:'judging',draws:{},actors:[],deadline:null,cutoff:0}
        this.air.save(conversation,`behavior.air.pending.${conversation}`,turn.dispatch)
      }
      const same=turn.inputVersion===this.inputVersion(conversation)&&JSON.stringify(turn.messageIds)===JSON.stringify(messageIds)
      if(!resumeQuiet||!same) {
        if(turn.actors.length)this.store.db.prepare("UPDATE behavior_decisions SET body=json_set(body,'$.state','superseded') WHERE id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(turn.actors.map(actor=>actor.decision)))
        turn={...turn,revision:turn.revision+1,inputVersion:this.inputVersion(conversation),taskIds,messageIds,acceptedMessageIds:[],
          state:'judging',actors:[],deadline:null,cutoff:this.store.messageSequence(conversation)}
        this.save(conversation,turn)
        const groups=new Map<string,ConversationMessage[]>()
        for(const message of messages) {
          const participant=scene==='group'?message.sender:messages[0]!.sender
          groups.set(participant,[...(groups.get(participant)??[]),message])
        }
        for(const [participant,inputs] of groups) {
          if(turn.inputVersion!==this.inputVersion(conversation))break
          const drawKey=JSON.stringify(participant),draw=turn.draws[drawKey]??this.random();turn.draws[drawKey]=draw
          const decision=`air:${JSON.stringify([turn.dispatch,turn.revision,participant])}`
          const actor={participant,messageIds:inputs.map(input=>input.id),directed:this.air.directed(inputs),decision,accepted:false,quietMs:0,completedAt:0}
          turn.actors.push(actor)
          this.save(conversation,turn)
          await this.assess(conversation,{decision,dispatch:turn.dispatch,messageIds:inputs.map(input=>input.id),allMessageIds:messageIds,draw},signal)
          signal.throwIfAborted()
          if(this.store.contextEpoch(conversation)!==epoch)return null
          if(!this.store.settings().enabled||!this.allowed(conversation)){this.invalidate(conversation);return null}
          const row=this.store.db.prepare('SELECT body FROM behavior_decisions WHERE id=?').get(decision)
          const result=z.object({accepted:z.boolean(),quietMs:z.number().int().min(0).max(5000),completedAt:z.number()}).parse(JSON.parse(String(row?.body)))
          Object.assign(actor,result)
          this.save(conversation,turn)
        }
        if(turn.inputVersion!==this.inputVersion(conversation)){resumeQuiet=false;continue}
        const cfg=this.store.settings().behavior.scenes[scene]
        turn.deadline=Math.max(...turn.actors.map(actor=>actor.completedAt+quietDelay(cfg.defaultQuietMs,actor.quietMs)))
        turn.state='quiet';this.save(conversation,turn)
      }
      resumeQuiet=true
      if(turn.inputVersion!==this.inputVersion(conversation))continue
      const remaining=(turn.deadline??this.clock())-this.clock()
      if(remaining>0){await this.wait(conversation,remaining,signal);continue}
      signal.throwIfAborted()
      if(this.store.contextEpoch(conversation)!==epoch)return null
      if(!this.store.settings().enabled||!this.allowed(conversation)){this.invalidate(conversation);return null}
      const settled=turn
      return this.store.transaction(()=>{
        settled.acceptedMessageIds=settled.actors.filter(actor=>actor.accepted).flatMap(actor=>actor.messageIds)
        const accepted=new Set(settled.acceptedMessageIds),acceptedTasks=tasks.filter(task=>task.body.messageIds.some(id=>accepted.has(id))).map(task=>task.id)
        settled.state=acceptedTasks.length?'admitted':'skipped'
        if(scene==='group')for(const actor of settled.actors)this.air.interaction(conversation,settled.dispatch,actor.participant,actor.directed,false)
        this.save(conversation,settled)
        this.store.db.prepare('INSERT OR REPLACE INTO behavior_decisions VALUES(?,?,?,?,?)').run(settled.dispatch,conversation,this.clock(),acceptedTasks.length?1:0,
          JSON.stringify({state:'completed',scoringVersion:3,scene,trigger:'incoming',accepted:acceptedTasks.length>0,quiet: settled}))
        for(const task of tasks)if(!acceptedTasks.includes(task.id))this.store.db.prepare("UPDATE tasks SET state='skipped',result=?,error=NULL WHERE id=? AND state='queued'")
          .run(JSON.stringify({dispatchId:settled.dispatch}),task.id)
        for(const id of acceptedTasks)this.store.db.prepare("UPDATE tasks SET result=? WHERE id=? AND state='queued'").run(JSON.stringify({dispatchId:settled.dispatch}),id)
        this.finalize(conversation,acceptedTasks.length>0)
        return acceptedTasks.length?{dispatch:settled.dispatch,taskIds:acceptedTasks,messageIds:settled.acceptedMessageIds,cutoff:settled.cutoff}:null
      })
    }
  }
}
