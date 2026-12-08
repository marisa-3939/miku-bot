import { storyPaused } from './story-state.ts'
import { ChatParticipation, type ReplyReceipt } from './chat-participation.ts'
import { submitPersonaText } from './persona-outbox.ts'
/** Durable window analysis never owns or waits on the foreground Chat execution lane. */
import { z } from 'zod'
import { BotError, digest, frozenSettingsSchema } from './config.ts'
import type { Store } from './store.ts'
import type { MetadataStore } from './model-state.ts'
import type { RoleDispatcher } from './role-dispatcher.ts'
import type { MemoryRuntime } from './memory-runtime.ts'
import { inferenceSnapshotSchema } from './inference-config.ts'
import { chatMemorySchema, readChatMemory, chatSummaryInstruction, type AnalysisWork } from './chat-memory.ts'
import { nativeMessageSchema, conversationMessageSchema } from './window-entries.ts'
import { authorizeWindowAccess } from './window-augmentation.ts'
import { RoleRun } from './run-owner.ts'
import { readChatJob, runChatJob, saveChatJob } from './chat-jobs.ts'
import { ToolCoordinator } from './tool-coordinator.ts'
import { ToolBatchOwner, ToolOutcomeUnknown } from './tool-batches.ts'
import { renderPrompt } from './functional-prompts.ts'

const accessSchema = z.object({ namespace:z.string(),identities:z.number(),deletions:z.number() }).nullable()
const inputSchema = z.object({ id:z.string(),conversation:z.string(),epoch:z.number().int().nonnegative(),
  from:z.number().int().nonnegative(),through:z.number().int().nonnegative(),messages:z.array(nativeMessageSchema),
  rows:z.array(z.object({seq:z.number().int().positive(),message:conversationMessageSchema}).strict()),
  memory:chatMemorySchema,settings:frozenSettingsSchema,inference:inferenceSnapshotSchema,settingsRevision:z.number().int().nonnegative() }).strict()
const bodySchema = z.object({ input:inputSchema,access:accessSchema,gaps:chatMemorySchema.shape.gaps.optional() }).strict()
const childSchema = z.object({ memoryTask:z.string().optional(),attempt:z.number().int().nonnegative(),result:z.string().optional() }).strict()
type Group = { id:string; conversation:string; epoch:number; generation:number; cutoff:number; state:string; applied_at:number|null; body:z.infer<typeof bodySchema> }
const owners = new WeakMap<Store, WindowRefresh>()
const isSummary = (kind:unknown): kind is 'history'|'recent' => kind==='history'||kind==='recent'

/** Content-free group diagnostics shared with the dashboard. */
export interface RefreshGroupStatus {
  id:string;conversation:string;state:string;cutoff:number;created_at:number;applied_at:number|null;error:string|null
  total:number;completed:number;frozen:number;gaps:{from:number;through:number;reason:string}[]
}

/** Return the application-owned worker without constructing one during inspection. */
export function windowRefreshFor(store:Store):WindowRefresh|undefined { return owners.get(store) }

/** One durable batch per active generation; individual requests use the shared five-slot analysis pool. */
export class WindowRefresh {
  private lifetime = new AbortController()
  private waits = new Map<string,AbortController>()
  private running = new Map<string,Promise<void>>()
  private preparing = new Map<string,Promise<void>>()
  private preparingConversations = new Set<string>()
  private detach:()=>void
  constructor(private store:Store,private metadata:MetadataStore,private runtime:Pick<RoleDispatcher,'execute'>,
    private allowed:(conversation:string)=>boolean,private memory?:MemoryRuntime, readonly maximumRequestBytes=16777216) {
    // Old synchronous jobs ended with the summary kind. Receipt-owned jobs end with an attempt number.
    store.db.prepare(`UPDATE chat_jobs SET state='superseded',body=json_set(body,'$.error','PARTICIPATION_REQUIRED')
      WHERE kind IN ('history','recent') AND state IN ('ready','running','waiting') AND id LIKE '%:'||kind`).run()
    owners.set(store,this)
    this.detach=store.onContextCleared(conversation=>this.cancel(conversation))
  }

  private group(id:string):Group {
    const row=this.store.db.prepare('SELECT * FROM window_refresh_groups WHERE id=?').get(id)
    if(!row)throw new BotError('REFRESH_GROUP_MISSING','Window refresh group is unavailable')
    return {id:String(row.id),conversation:String(row.conversation),epoch:Number(row.epoch),generation:Number(row.generation),
      cutoff:Number(row.cutoff),state:z.enum(['queued','running','ready','frozen','cancelled']).parse(row.state),applied_at:row.applied_at===null?null:Number(row.applied_at),body:bodySchema.parse(JSON.parse(String(row.body)))}
  }
  private authorize(group:Group):void {
    this.lifetime.signal.throwIfAborted()
    if(group.body.input.id!==group.id||group.body.input.conversation!==group.conversation||group.body.input.epoch!==group.epoch||group.body.input.through!==group.cutoff||group.body.input.rows.some(row=>row.message.conversation!==group.conversation)) throw new BotError('REFRESH_GROUP_CHANGED','The durable analysis source is inconsistent')
    if(storyPaused(this.store,group.conversation)||!this.store.settings().enabled||!this.allowed(group.conversation)||this.store.contextEpoch(group.conversation)!==group.epoch)
      throw new BotError('REFRESH_ACCESS_DENIED','Window analysis no longer belongs to this conversation')
    authorizeWindowAccess(this.store,group.conversation,group.body.access)
  }

  /** Checkpoint the actual Chat prefix; summaries become eligible only after delivery. */
  publish(dispatch:string,settings:z.infer<typeof frozenSettingsSchema>,inference:z.infer<typeof inferenceSnapshotSchema>,settingsRevision:number,call?:string):void {
    if(this.lifetime.signal.aborted)return
    if(call)new ChatParticipation(this.store).capture(dispatch,call,settings,inference,settingsRevision)
  }

  private async publishDelivered(receipt:ReplyReceipt):Promise<void> {
    const participation=new ChatParticipation(this.store)
    const {messages,binding}=await participation.material(receipt)
    this.lifetime.signal.throwIfAborted()
    const {conversation,epoch}=receipt,generation=binding.generation,settings=binding.settings,inference=binding.inference
    const id=`refresh:${digest({conversation,epoch,generation})}`
    if(this.store.db.prepare('SELECT 1 FROM window_refresh_groups WHERE id=?').get(id))return
    const rows=participation.range(receipt,0,settings.chatContext.retainedMessages)
    if(rows.at(-1)?.seq!==receipt.seq)throw new BotError('PARTICIPATION_REQUIRED','The reply is missing from the summary window')
    const input=inputSchema.parse({id,conversation,epoch,from:rows[0]!.seq,through:receipt.seq,rows,
      messages:[...messages,{role:'system',content:renderPrompt('summary-range',{records:JSON.stringify(rows.map(row=>({seq:row.seq,id:row.message.id})))})}],
      memory:readChatMemory(this.store,conversation),settings,inference,settingsRevision:binding.settingsRevision})
    const body=bodySchema.parse({input,access:binding.access})
    this.store.transaction(()=>{
      participation.requireSlidingReply({conversation,epoch,generation,cutoff:input.through})
      this.store.db.prepare('INSERT INTO window_refresh_groups VALUES(?,?,?,?,?,?,?,?,?,NULL)')
        .run(id,conversation,epoch,generation,input.through,'queued',Date.now(),JSON.stringify(body),null)
      const add=(kind:string,identity:string,memoryTask?:string)=>this.store.db.prepare('INSERT INTO window_refresh_tasks VALUES(?,?,?,?,?,NULL)')
        .run(identity,id,kind,'ready',JSON.stringify(childSchema.parse({attempt:0,...(memoryTask?{memoryTask}:{})})))
      for(const task of this.memory?.people.prepare(input)??[])add('person',`${id}:${task}`,task)
      if(this.memory&&settings.eventMemory.enabled)add('event',`${id}:event`,`events:v2:${digest({conversation,epoch,through:input.through})}`)
      if(input.memory.recent.length>=settings.chatMemory.recentPacks)add('history',`${id}:history`)
      add('recent',`${id}:recent`)
      this.store.audit('window_refresh_published',{id,conversation,generation,through:input.through})
    })
  }

  /** Discover durable work after startup or completion; never await it on a Chat path. */
  tick():void {
    if(this.lifetime.signal.aborted)return
    const participation=new ChatParticipation(this.store)
    const pending=this.store.db.prepare(`SELECT r.* FROM chat_reply_receipts r JOIN chat_participation_requests p ON p.call_id=r.call_id
      WHERE json_extract(p.body,'$.sliding')=1 AND r.seq=(SELECT max(r2.seq) FROM chat_reply_receipts r2
        JOIN chat_participation_requests p2 ON p2.call_id=r2.call_id WHERE p2.conversation=p.conversation AND p2.epoch=p.epoch
        AND p2.generation=p.generation AND json_extract(p2.body,'$.sliding')=1)
      AND NOT EXISTS(SELECT 1 FROM chat_summary_skips s WHERE s.conversation=r.conversation AND s.epoch=r.epoch AND s.kind='middle' AND s.through_seq>=r.seq)`)
      .all()
    for(const row of pending){
      const receipt={conversation:String(row.conversation),epoch:Number(row.epoch),seq:Number(row.seq),dispatch:String(row.dispatch),call_id:String(row.call_id),time:Number(row.time)}
      let binding:ReturnType<ChatParticipation['binding']>
      try{binding=participation.binding(receipt)}catch(error){
        participation.skip(receipt,'middle',error instanceof BotError?error.code:'REFRESH_SOURCE_INVALID');continue
      }
      const id=`refresh:${digest({conversation:receipt.conversation,epoch:receipt.epoch,generation:binding.generation})}`
      if(this.preparing.has(id)||this.store.db.prepare('SELECT 1 FROM window_refresh_groups WHERE id=?').get(id))continue
      if(storyPaused(this.store,receipt.conversation)||!this.allowed(receipt.conversation)||receipt.epoch!==this.store.contextEpoch(receipt.conversation))continue
      if(this.store.db.prepare(`SELECT 1 FROM chat_deliveries WHERE conversation=? AND coalesce(json_extract(body,'$.dispatchId'),id)=?
        AND state IN ('ready','waiting','sending') LIMIT 1`).get(receipt.conversation,receipt.dispatch))continue
      if(this.preparingConversations.has(receipt.conversation)||this.store.db.prepare(`SELECT 1 FROM window_refresh_groups
        WHERE conversation=? AND state IN ('queued','running') LIMIT 1`).get(receipt.conversation))continue
      this.preparingConversations.add(receipt.conversation)
      const work=this.publishDelivered(receipt).catch(error=>{
        if(!this.lifetime.signal.aborted)participation.skip(receipt,'middle',error instanceof BotError?error.code:'REFRESH_PREPARATION_FAILED')
      }).finally(()=>{this.preparing.delete(id);this.preparingConversations.delete(receipt.conversation);if(!this.lifetime.signal.aborted)this.tick()})
      this.preparing.set(id,work)
    }
    for(const row of this.store.db.prepare("SELECT id FROM window_refresh_groups WHERE state IN ('queued','running') ORDER BY created_at,id").all()) {
      let group:Group
      try {group=this.group(String(row.id))}catch{this.freeze(String(row.id),'REFRESH_GROUP_INVALID');continue}
      if(storyPaused(this.store,group.conversation))continue
      try {this.authorize(group)}catch {this.cancel(group.conversation);continue}
      const children=this.store.db.prepare('SELECT * FROM window_refresh_tasks WHERE group_id=? ORDER BY rowid').all(group.id)
      // Inspect every abandoned lease before admitting any sibling after a restart.
      try {
        if(children.some(child=>isSummary(child.kind)&&child.state!=='completed'))participation.requireSlidingReply(group)
        for(const child of children) {
          z.enum(['person','event','history','recent']).parse(child.kind)
          z.enum(['ready','running','completed','frozen']).parse(child.state)
          const body=childSchema.parse(JSON.parse(String(child.body)))
          if(child.state!=='running'||this.running.has(String(child.id)))continue
          const memoryTask=body.memoryTask?this.store.db.prepare('SELECT body FROM memory_tasks WHERE id=?').get(body.memoryTask):undefined
          const attempt=memoryTask?z.object({attempt:z.number().int().nonnegative()}).loose().parse(JSON.parse(String(memoryTask.body))).attempt:body.attempt
          const job=readChatJob(this.store,`${body.memoryTask??String(child.id)}:${attempt}`)
          if(!job)continue
          if(/UNKNOWN|CHECKPOINT|INTERRUPTED/.test(job.body.error??''))throw new BotError('REFRESH_RECOVERY_UNKNOWN','Inspect the prior analysis outcome')
          if(job.body.runId!==null) {
            const run=RoleRun.recover(this.store,job.body.runId).snapshot
            const execution=this.store.getMeta<{state:string}|null>(`role.execution.${run.executionId}`,null)
            if(run.state==='interrupted'||/UNKNOWN|PROCESS_INTERRUPTED/.test(run.failure??'')||execution&&!['completed','failed'].includes(execution.state))
              throw new BotError('REFRESH_RECOVERY_UNKNOWN','Inspect the prior analysis outcome')
          }
        }
      }catch(error){this.freeze(group.id,error instanceof BotError?error.code:'REFRESH_GROUP_INVALID');continue}
      this.store.db.prepare("UPDATE window_refresh_groups SET state='running' WHERE id=?").run(group.id)
      for(const child of children) {
        const id=String(child.id)
        if(!['ready','running','completed','frozen'].includes(String(child.state))){this.freeze(group.id,'REFRESH_TASK_INVALID');break}
        if(this.running.has(id)||!['ready','running'].includes(String(child.state)))continue
        if(child.kind==='recent'&&children.some(item=>item.kind==='history'&&item.state!=='completed'))continue
        const work=this.execute(group,id,z.enum(['person','event','history','recent']).parse(child.kind)).catch(error=>{
          if(!this.lifetime.signal.aborted)this.freeze(group.id,this.failure(error))
        }).finally(()=>{this.running.delete(id);if(!this.lifetime.signal.aborted)this.tick()})
        this.running.set(id,work)
        void work.catch(()=>{ /* A stopped database retains the last durable checkpoint. */ })
      }
      this.settle(group.id)
    }
  }

  private async execute(group:Group,id:string,kind:string):Promise<void> {
    const authorize = () => {
      this.authorize(group)
      if(isSummary(kind))new ChatParticipation(this.store).requireSlidingReply(group)
    }
    let wait=this.waits.get(group.id)
    if(!wait){wait=new AbortController();this.waits.set(group.id,wait)}
    const analysis:AnalysisWork={group:group.id,signal:this.lifetime.signal,waitSignal:wait.signal,beforeDispatch:()=>{
      authorize()
      if(!['queued','running'].includes(this.group(group.id).state))throw new BotError('REFRESH_GROUP_FROZEN','This analysis group is frozen')
    }}
    analysis.beforeDispatch()
    const child=childSchema.parse(JSON.parse(String(this.store.db.prepare('SELECT body FROM window_refresh_tasks WHERE id=?').get(id)!.body)))
    this.store.db.prepare("UPDATE window_refresh_tasks SET state='running' WHERE id=?").run(id)
    try {
      if(kind==='person') {
        await this.memory!.people.execute(child.memoryTask!,analysis)
        if(this.store.db.prepare('SELECT state FROM memory_tasks WHERE id=?').get(child.memoryTask!)?.state!=='completed')
          throw new BotError('REFRESH_PERSON_FAILED','The grouped person task did not complete')
      } else if(kind==='event') {
        await this.memory!.refresh(group.body.input,analysis)
      } else {
        const input=group.body.input,settings=input.settings
        const selection=input.inference[kind==='history'?'historySummary':'recentSummary']
        const previous=this.store.db.prepare("SELECT body FROM window_refresh_tasks WHERE group_id=? AND kind='history' AND state='completed'").get(group.id)
        const history=previous?childSchema.parse(JSON.parse(String(previous.body))).result:undefined
        const base=[...input.messages,{role:'system' as const,content:renderPrompt('middle-material',{memory:JSON.stringify(input.memory)})}]
        const messages=[...base,...(kind==='recent'&&history!==undefined?[chatSummaryInstruction('history',settings.chatMemory.historyTokens,settings.functionalPrompts),{role:'assistant' as const,content:history}]:[]),
          chatSummaryInstruction(kind==='history'?'history':'recent',kind==='history'?settings.chatMemory.historyTokens:settings.chatMemory.recentTokens,settings.functionalPrompts)]
        const result=await runChatJob(this.store,{id:`${id}:${child.attempt}`,conversation:group.conversation,epoch:group.epoch,kind:kind==='history'?'history':'recent',
          model:selection.model,binding:{messages,selection},offsetsMs:settings.chatRetry.offsetsMs,signal:this.lifetime.signal,
          authorize,beforeAttempt:analysis.beforeDispatch,waitSignal:analysis.waitSignal},async job=>{
          const owner=job.body.runId===null?RoleRun.queuedChat(this.store,1,group.conversation,undefined,selection):RoleRun.recover(this.store,job.body.runId)
          job.body.runId=owner.snapshot.id;saveChatJob(this.store,job)
          const tools=new ToolCoordinator(this.metadata,new ToolBatchOwner(this.metadata,1,'ordered'),owner.snapshot.id,[])
          if(owner.snapshot.state==='completed')return owner.snapshot.final
          if(job.body.retries||owner.snapshot.state!=='ready')owner.retryChat(tools)
          return this.runtime.execute(owner,{coordinator:tools,authorize,queuedChat:true,validateResult:raw=>{z.string().trim().min(1).parse(raw)},
            analysisGroup:group.id,beforeDispatch:analysis.beforeDispatch,prepare:body=>({...body,messages})},
            {prompt:renderPrompt('summary-task'),text:renderPrompt('summary-task'),images:true},this.lifetime.signal)
        })
        child.result=z.string().trim().min(1).parse(result)
      }
      this.store.transaction(()=>{
        authorize()
        if(isSummary(kind))this.commitSummary(group,kind,child.result!)
        this.store.db.prepare("UPDATE window_refresh_tasks SET state='completed',body=?,error=NULL WHERE id=?").run(JSON.stringify(child),id)
      })
    } catch(error) {
      if(this.lifetime.signal.aborted)throw error
      this.store.db.prepare("UPDATE window_refresh_tasks SET state='frozen',error=? WHERE id=? AND state<>'completed'")
        .run(this.failure(error),id)
      throw error
    }
  }

  private failure(error:unknown):string {return error instanceof BotError?error.code:error instanceof AggregateError||error instanceof ToolOutcomeUnknown?'REFRESH_CLEANUP_UNKNOWN':'REFRESH_TASK_FAILED'}

  /** Commit the summary and its outbox record in the receipt-checked task completion transaction. */
  private commitSummary(group:Group,kind:'history'|'recent',text:string):void {
    const row=this.store.db.prepare('SELECT revision FROM chat_memory WHERE conversation=?').get(group.conversation)
    const memory=readChatMemory(this.store,group.conversation),input=group.body.input
    if(kind==='history') {
      // A manual late recovery cannot replace a newer historical consolidation.
      if(memory.history!==input.memory.history)return
      const retained=memory.recent.filter(pack=>!input.memory.recent.some(old=>old.from===pack.from&&old.through===pack.through))
      if(memory.history===text&&retained.length===memory.recent.length)return
      memory.history=text
      memory.recent=retained
    } else {
      if(memory.recent.some(pack=>pack.from===input.from&&pack.through===input.through))return
      memory.recent.push({from:input.from,through:input.through,text})
      memory.recent.sort((a,b)=>a.through-b.through)
      memory.gaps=memory.gaps.filter(gap=>gap.from!==input.from||gap.through!==input.through)
    }
    const revision=Number(row?.revision??0)+1
    submitPersonaText(this.store,group.conversation,kind,group.id+':'+kind,revision,input.from,input.through,text,
      input.rows.map(row=>({conversation:group.conversation,message:row.message.id})),kind==='history')
    this.store.db.prepare('INSERT INTO chat_memory VALUES(?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET epoch=excluded.epoch,revision=excluded.revision,body=excluded.body')
      .run(group.conversation,group.epoch,revision,JSON.stringify(chatMemorySchema.parse(memory)))
  }
  private settle(id:string):void {
    const row=this.store.db.prepare("SELECT count(*) n FROM window_refresh_tasks WHERE group_id=? AND state<>'completed'").get(id)
    if(Number(row?.n)===0){this.store.db.prepare("UPDATE window_refresh_groups SET state='ready' WHERE id=? AND state IN ('queued','running')").run(id);this.waits.delete(id)}
  }
  /** Freeze unfinished work; active provider calls still settle and successful results remain admissible. */
  freeze(id:string,reason:string):void {
    this.store.transaction(()=>{
      this.store.db.prepare("UPDATE window_refresh_groups SET state='frozen',error=coalesce(error,?) WHERE id=? AND state<>'cancelled'").run(reason,id)
      this.store.db.prepare("UPDATE window_refresh_tasks SET state='frozen',error=coalesce(error,?) WHERE group_id=? AND state<>'completed'").run(reason,id)
    })
    this.waits.get(id)?.abort(new BotError('REFRESH_GROUP_FROZEN','Window analysis was frozen'));this.waits.delete(id)
  }
  cancel(conversation:string):void {
    for(const row of this.store.db.prepare("SELECT id FROM window_refresh_groups WHERE conversation=? AND state<>'cancelled'").all(conversation)) {
      const id=String(row.id);this.freeze(id,'REFRESH_ACCESS_DENIED')
      this.store.db.prepare("UPDATE window_refresh_groups SET state='cancelled' WHERE id=?").run(id)
    }
  }
  /** Manual group recovery preserves completed tasks and never reopens an applied window generation. */
  retry(id:string):void {
    const group=this.group(id);this.authorize(group)
    if(group.state!=='frozen'||[...this.running.keys()].some(key=>key.startsWith(id)))throw new BotError('REFRESH_RETRY_STATE','The frozen group has not settled')
    const tasks=this.store.db.prepare("SELECT * FROM window_refresh_tasks WHERE group_id=? AND state<>'completed'").all(id)
    if(tasks.some(task=>isSummary(task.kind)))new ChatParticipation(this.store).requireSlidingReply(group)
    if(tasks.some(task=>/UNKNOWN|CHECKPOINT|INTERRUPTED/.test(String(task.error))))throw new BotError('REFRESH_RETRY_UNKNOWN','Inspect the unknown provider outcome before retry')
    this.store.transaction(()=>{
      for(const task of tasks) {
        const child=childSchema.parse(JSON.parse(String(task.body)));child.attempt++
        if(child.memoryTask) {
          const old=this.store.db.prepare('SELECT body,state FROM memory_tasks WHERE id=?').get(child.memoryTask)
          if(old&&old.state!=='completed') {
            const body=z.record(z.string(),z.unknown()).parse(JSON.parse(String(old.body)));body.attempt=Number(body.attempt??0)+1
            this.store.db.prepare("UPDATE memory_tasks SET state='ready',body=?,error=NULL WHERE id=?").run(JSON.stringify(body),child.memoryTask)
          }
        }
        this.store.db.prepare("UPDATE window_refresh_tasks SET state='ready',body=?,error=NULL WHERE id=?").run(JSON.stringify(child),String(task.id))
      }
      this.store.db.prepare("UPDATE window_refresh_groups SET state='queued',error=NULL WHERE id=?").run(id)
    })
    this.waits.delete(id);this.tick()
  }
  /** Metadata only; private frozen source material is not included in the dashboard list. */
  status():RefreshGroupStatus[] {
    return this.store.db.prepare(`SELECT g.id,g.conversation,g.state,g.cutoff,g.created_at,g.applied_at,g.error,json_extract(g.body,'$.gaps') gaps,
      count(t.id) total,sum(t.state='completed') completed,sum(t.state='frozen') frozen
      FROM window_refresh_groups g LEFT JOIN window_refresh_tasks t ON t.group_id=g.id GROUP BY g.id ORDER BY CASE WHEN g.applied_at IS NULL AND g.state<>'cancelled' THEN 0 ELSE 1 END,g.created_at DESC LIMIT 50`).all().map(row=>({id:String(row.id),conversation:String(row.conversation),state:String(row.state),cutoff:Number(row.cutoff),created_at:Number(row.created_at),applied_at:row.applied_at===null?null:Number(row.applied_at),error:row.error===null?null:String(row.error),total:Number(row.total),completed:Number(row.completed),frozen:Number(row.frozen),gaps:chatMemorySchema.shape.gaps.parse(row.gaps===null?[]:JSON.parse(String(row.gaps)))}))
  }
  async close():Promise<void> {
    this.lifetime.abort(new BotError('REFRESH_STOPPED','Window analysis stopped'));this.detach()
    for(const wait of this.waits.values())wait.abort(this.lifetime.signal.reason)
    this.waits.clear()
    await Promise.allSettled([...this.running.values(),...this.preparing.values()])
  }
}
