import { storyPaused } from './story-state.ts'
import { validateOutput, retrySuffix } from './inference-failure.ts'
import { PersonaQueue } from './persona-queue.ts'
import { ChatParticipation } from './chat-participation.ts'
/** Background persona work shares counted inference and never waits on the Chat lane. */
import { z } from 'zod'
import { BotError, digest, frozenSettingsSchema } from './config.ts'
import type { Store } from './store.ts'
import type { MetadataStore } from './model-state.ts'
import type { RoleDispatcher } from './role-dispatcher.ts'
import { RoleRun } from './run-owner.ts'
import { runChatJob, saveChatJob } from './chat-jobs.ts'
import { ToolCoordinator } from './tool-coordinator.ts'
import { ToolBatchOwner } from './tool-batches.ts'
import { captureInference } from './inference.ts'
import { resolvedInferenceSchema, type InferenceFunction } from './inference-config.ts'
import { PersonaMemory, submitPersonaSummary, personaCandidateSchema, guidanceSchema, type SummarySubmission } from './persona-memory.ts'
import { continuityValueSchema, continuityItemSchema } from './continuity-memory.ts'
import { pressureDeadline } from './persona-config.ts'
import { nativeMessageSchema } from './window-entries.ts'
import { type NativeMessage } from './conversation-context.ts'
import { activeChatPreset } from './chat-presets.ts'
import { resolveChatScene } from './memory-identities.ts'
import { captureMasterTemplate } from './master-template.ts'
import { windowAccess, authorizeWindowAccess } from './window-augmentation.ts'
import { renderPrompt } from './functional-prompts.ts'
import { activatePersonaSummaries } from './persona-cutover.ts'
import { measurePersonaRequest, personaTokens } from './persona-tokens.ts'

export const personaShortSchema = z.object({facts:z.string().max(4000).optional(),subjective:z.string().max(4000).optional(),items:z.array(z.object({
  channel:z.enum(['facts','subjective']),subject:continuityValueSchema.shape.subject,kind:continuityValueSchema.shape.kind,
  content:z.string().trim().min(1).max(4000),epistemic:continuityValueSchema.shape.epistemic,status:continuityValueSchema.shape.status,
  sources:z.array(z.string().min(1)).min(1).max(32),
}).strict()).max(16).default([])}).strict()
export const personaUpdateSchema = z.object({take:z.array(z.object({ref:z.string().optional(),prior:z.string().optional(),submission:z.string().optional(),candidate:z.number().int().nonnegative().optional(),
  id:z.uuid().optional(),revision:z.number().int().nonnegative().default(0),status:continuityValueSchema.shape.status,sharing:z.enum(['source','mood','attitude']).optional(),
}).strict()).max(128)}).strict()
export const personaGuideSchema = z.object({subjective:z.string().max(4000),messages:z.array(z.never()).max(0).optional()}).strict()
const pressureBodySchema=z.object({count:z.number(),first:z.number(),last:z.number(),wanted:z.number().optional()}).strict()
const jobSchema=z.object({messages:z.array(nativeMessageSchema),selection:resolvedInferenceSchema,settings:frozenSettingsSchema,
  epoch:z.number(),access:z.unknown(),input:z.unknown(),raw:z.string().optional()}).strict()
type Work = { namespace:string; generation:number; id:string|null }
type RuntimeCall = (kind: 'short'|'integrate'|'guidance'|'compact', messages:NativeMessage[], authorize:()=>void, id:string) => Promise<string>
const owners=new WeakMap<Store,PersonaRuntime>()
export function personaFor(store:Store):PersonaRuntime|undefined{return owners.get(store)}

/** One logical persona per namespace, using durable per-conversation source and guide watermarks. */
export class PersonaRuntime {
  readonly memory:PersonaMemory
  readonly queue:PersonaQueue
  private lifetime=new AbortController()
  private running=new Map<string,Promise<void>>()
  private refreshChecks=new Map<string,{at:number;needed:boolean}>()
  private guideWaits = new Map<string, Promise<void>>()
  private detach:()=>void
  private readonly initialBoundary:{messagesThrough:number;submissionsThrough:number}
  constructor(readonly store:Store,private metadata:MetadataStore,private runtime:Pick<RoleDispatcher,'execute'>,
    private allowed:(conversation:string)=>boolean,private testCall?:RuntimeCall) {
    this.memory=new PersonaMemory(store);this.queue=new PersonaQueue(store);owners.set(store,this)
    this.initialBoundary={messagesThrough:Number(store.db.prepare('SELECT coalesce(max(seq),0) n FROM context_messages').get()!.n),
      submissionsThrough:Number(store.db.prepare('SELECT coalesce(max(seq),0) n FROM persona_submissions').get()!.n)}
    this.detach=store.onContextCleared(()=>{ /* Every admission and commit rechecks epoch and access. */ })
    if(!testCall){
      this.recoverInterrupted()
      const retired=new Set<string>()
      for(const row of store.db.prepare("SELECT namespace,id,error FROM persona_jobs WHERE state='frozen' ORDER BY rowid").all()){
        const namespace=String(row.namespace);if(retired.has(namespace))continue
        retired.add(namespace)
        this.resetNamespace(namespace,this.queue.state(namespace).generation,String(row.id),String(row.error??'PERSONA_LEGACY_FROZEN'),Date.now())
      }
    }
  }

  /** A new arrival must never hide an unresolved pre-crash request behind a new task identity. */
  private recoverInterrupted():void {
    for(const row of this.store.db.prepare("SELECT id,namespace,body FROM persona_jobs WHERE state='running'").all()){
      try{
        const binding=jobSchema.parse(JSON.parse(String(row.body)))
        const common=this.store.db.prepare('SELECT state,body FROM chat_jobs WHERE id=?').get(`persona:${row.id}`)
        const checkpoint=common?z.object({inputHash:z.string(),model:z.string(),runId:z.string().nullable(),result:z.unknown().optional()}).loose().parse(JSON.parse(String(common.body))):null
        const {raw:_raw,...requestBinding}=binding
        if(checkpoint&&(checkpoint.inputHash!==digest(requestBinding)||checkpoint.model!==binding.selection.model))throw new BotError('PERSONA_RECOVERY_BINDING','The stored inference checkpoint belongs to another request')
        const run=checkpoint?.runId?z.object({state:z.string(),executionId:z.string().optional(),attempts:z.number(),activeCall:z.string().nullable(),final:z.unknown().optional()}).loose()
          .safeParse(this.metadata.read(`role.run.${checkpoint.runId}`)):null
        if(binding.raw===undefined&&common?.state==='completed'&&typeof checkpoint?.result==='string')binding.raw=checkpoint.result
        if(binding.raw===undefined&&run?.success&&run.data.state==='completed'&&run.data.activeCall===null&&typeof run.data.final==='string')binding.raw=run.data.final
        const undispatched=!common||checkpoint?.runId===null||run?.success&&run.data.attempts===0&&run.data.activeCall===null
        const waiting=common?.state==='waiting'&&run?.success&&run.data.activeCall===null&&run.data.state!=='interrupted'&&
          z.object({state:z.literal('failed')}).loose().safeParse(this.metadata.read(`role.execution.${run.data.executionId}`)).success
        const safe=binding.raw!==undefined||undispatched||waiting
        this.store.db.prepare('UPDATE persona_jobs SET state=?,body=?,error=? WHERE id=?')
          .run(safe?'ready':'frozen',JSON.stringify(binding),safe?null:'PERSONA_RECOVERY_UNKNOWN',String(row.id))
      }catch{
        this.store.db.prepare("UPDATE persona_jobs SET state='frozen',error='PERSONA_RECOVERY_CORRUPT' WHERE id=?").run(String(row.id))
      }
    }
  }
  private async resumePendingWork(namespace:string,now:number):Promise<boolean> {
    const rows=this.store.db.prepare("SELECT id,kind,conversation,body FROM persona_jobs WHERE namespace=? AND state IN ('ready','running') ORDER BY rowid").all(namespace)
    let handled=0
    for(const row of rows){
      const binding=jobSchema.parse(JSON.parse(String(row.body))),conversation=String(row.conversation),id=String(row.id)
      if(storyPaused(this.store,conversation)) continue
      // A never-sent guidance request belongs to its foreground admission, not the idle timer.
      if(row.kind==='guidance'&&binding.raw===undefined)continue
      handled++
      if(row.kind==='short'){
        const input=z.object({after:z.number(),through:z.number()}).strict().parse(binding.input)
        const progress=this.scan(conversation,'short',now)
        if(progress.through>=input.through){this.finish(id);continue}
        if(progress.through!==input.after){this.store.db.prepare("UPDATE persona_jobs SET state='superseded' WHERE id=?").run(id);continue}
        await this.summarize(conversation,input.through,now,id)
      }else if(row.kind==='integrate'){
        const input=z.object({submissions:z.array(z.string()),revision:z.number()}).strict().parse(binding.input)
        const state=this.memory.state(namespace),expected=this.taskId('integrate',namespace,{namespace,revision:state.revision,watermark:this.memory.continuity.watermark(namespace),submissions:input.submissions})
        if(expected!==id){this.store.db.prepare("UPDATE persona_jobs SET state='superseded' WHERE id=?").run(id);continue}
        await this.integrate(namespace,input.submissions.map(source=>this.memory.submission(source)),now,id)
      }else if(row.kind==='guidance'){
        const input=z.object({through:z.number(),signature:z.string(),request:z.string().optional()}).strict().parse(binding.input)
        await this.guide(conversation,input.through,now,id)
      }else if(row.kind==='compact'){
        if(!id.startsWith(this.compactId(namespace,this.memory.state(namespace).revision)+':')){this.store.db.prepare("UPDATE persona_jobs SET state='superseded' WHERE id=?").run(id);continue}
        await this.compact(namespace,conversation,id)
      }else throw new BotError('PERSONA_RECOVERY_KIND','Unknown persona task kind')
    }
    return handled>0
  }

  /** Initialize current material only; enabling never creates a paid historical backfill. */
  bootstrap(now=Date.now()):void {
    if(!this.store.settings().personaMemory.enabled)return
    for(const row of this.store.db.prepare('SELECT DISTINCT namespace FROM memory_contexts').all()) {
      const namespace=String(row.namespace),state=this.memory.state(namespace)
      if(state.format!==2&&!state.journal.length&&!state.checkpoint)
        activatePersonaSummaries(this.store,namespace,[],state.revision,now,this.initialBoundary)
    }
    for(const row of this.store.db.prepare('SELECT conversation FROM memory_contexts').all()) {
      const conversation=String(row.conversation),key=`persona.seed.${digest(conversation)}`
      const namespace=this.memory.identities.context(conversation).namespace
      if(this.memory.state(namespace).format!==2)continue
      if(!this.queue.check(conversation)){
        const progress=this.store.db.prepare("SELECT through_seq FROM persona_pressure WHERE conversation=? AND kind='guidance'").get(conversation)
        if(this.activity(conversation)===0||progress&&Number(progress.through_seq)>=this.activity(conversation))this.queue.saveCheck(conversation,{signature:this.guideInput(conversation,now).signature,
          activity:this.activity(conversation),generation:this.queue.state(namespace).generation})
      }
      if(this.store.getMeta(key,false))continue
      this.store.transaction(()=>{
        const namespace=this.memory.identities.context(conversation).namespace,activation=`persona.activation.${digest(namespace)}`
        if(this.store.getMeta(activation,null)===null)this.store.setMeta(activation,Number(this.store.db.prepare('SELECT coalesce(max(seq),0) n FROM context_messages').get()!.n))
        const cutoff=Math.min(this.store.messageSequence(conversation),this.store.getMeta<number>(activation,0))
        for(const kind of ['short','guidance'])this.store.db.prepare('INSERT OR IGNORE INTO persona_pressure VALUES(?,?,?,?,NULL,?)')
          .run(conversation,kind,this.store.contextEpoch(conversation),cutoff,JSON.stringify({count:0,first:now,last:now}))
        // Old namespaces require an explicit administrator seed; bootstrap never imports old source packages.
        this.store.setMeta(key,true)
      })
    }
  }
  /** System notices are not interaction pressure and cannot hold a guidance refresh behind a false cutoff. */
  private activity(conversation:string):number {
    return Number(this.store.db.prepare("SELECT seq FROM context_messages WHERE conversation=? AND NOT EXISTS (SELECT 1 FROM json_each(body,'$.segments') WHERE json_extract(value,'$.type')='system') ORDER BY seq DESC LIMIT 1").get(conversation)?.seq??0)
  }
  /** Persist an earlier deadline; count records in this conversation, not gaps in global seq. */
  scan(conversation:string,kind:'short'|'guidance',now:number) {
    const old=this.store.db.prepare('SELECT * FROM persona_pressure WHERE conversation=? AND kind=?').get(conversation,kind)
    const epoch=this.store.contextEpoch(conversation)
    const covered=old&&Number(old.epoch)===epoch?Number(old.through_seq):0
    const participation = new ChatParticipation(this.store)
    const through=Math.max(covered,this.queue.discarded(conversation),participation.skipped(conversation,kind))
    const receipts = participation.receipts(conversation,through)
    const anchor = receipts.at(-1)
    const pending = anchor ? participation.range(anchor,through) : []
    const pressure = receipts[0] ? participation.rows(conversation,receipts[0].seq-1) : []
    const previous=old&&Number(old.epoch)===epoch?pressureBodySchema.parse(JSON.parse(String(old.body))):null
    const first = Math.min(now,receipts[0]?.time??now)
    const last = Math.min(now,pressure.at(-1)?.message.time??now)
    const due=pressureDeadline(pressure.length,first,last,this.store.settings().personaMemory[kind],old&&previous?.count&&old.due_at!==null?Number(old.due_at):null)
    const body=pressureBodySchema.parse({count:pressure.length,first,last,...(anchor?{wanted:anchor.seq}:{})})
    this.store.db.prepare('INSERT INTO persona_pressure VALUES(?,?,?,?,?,?) ON CONFLICT(conversation,kind) DO UPDATE SET epoch=excluded.epoch,through_seq=excluded.through_seq,due_at=excluded.due_at,body=excluded.body')
      .run(conversation,kind,epoch,covered,due,JSON.stringify(body))
    return {through,covered,discardedThrough:this.queue.discarded(conversation),pending,due,body,anchor}
  }
  private advance(conversation:string,kind:string,through:number):void {
    this.store.db.prepare('UPDATE persona_pressure SET through_seq=max(through_seq,?),due_at=NULL,body=? WHERE conversation=? AND kind=?')
      .run(through,JSON.stringify({count:0,first:0,last:0}),conversation,kind)
  }
  private authorization(conversation:string,epoch:number,access:ReturnType<typeof windowAccess>):()=>void {
    return ()=>{this.lifetime.signal.throwIfAborted();if(!this.store.settings().enabled||!this.store.settings().personaMemory.enabled||!this.allowed(conversation)||this.store.contextEpoch(conversation)!==epoch)
      throw new BotError('PERSONA_ACCESS_DENIED','Persona work no longer belongs to an admitted conversation')
    authorizeWindowAccess(this.store,conversation,access)}
  }
  private async infer(work:Work,kind:'short'|'integrate'|'guidance'|'compact',id:string,conversation:string,messages:NativeMessage[],input:unknown,
    frozen?:{settings:z.infer<typeof frozenSettingsSchema>;selection:z.infer<typeof resolvedInferenceSchema>;access:ReturnType<typeof windowAccess>;epoch:number}, validate:(raw:string)=>void=()=>{}):Promise<string> {
    this.queue.assert(work.namespace,work.generation);work.id=id
    this.queue.register(id,work.generation)
    const previous=this.store.db.prepare('SELECT state,body FROM persona_jobs WHERE id=?').get(id)
    if(previous&&['frozen','cancelled','superseded','discarded','failed','failed_unknown'].includes(String(previous.state)))throw new BotError('PERSONA_JOB_STOPPED','Inspect the prior persona task before retrying')
    const settings=this.store.settings(),purpose:InferenceFunction=kind==='short'?'shortSummary':kind==='integrate'?'personaUpdate':kind==='guidance'?'personaGuidance':'personaSummary'
    const binding=previous?jobSchema.parse(JSON.parse(String(previous.body))):jobSchema.parse({messages,settings:frozen?.settings??settings,selection:frozen?.selection??captureInference(this.store,settings)[purpose],
      epoch:frozen?.epoch??this.store.contextEpoch(conversation),access:frozen?frozen.access:windowAccess(this.store,conversation),input})
    const authorize=()=>{this.queue.assert(work.namespace,work.generation);this.authorization(conversation,binding.epoch,binding.access as ReturnType<typeof windowAccess>)()
      if(kind==='integrate')for(const source of z.object({submissions:z.array(z.string())}).loose().parse(binding.input).submissions){const s=this.memory.submission(source);this.memory.authorize(s);if(!this.allowed(s.conversation))throw new BotError('PERSONA_SOURCE_REVOKED','A source is no longer admitted')}
    }
    authorize()
    if(kind!=='short'){
      const measured=measurePersonaRequest(binding.messages,binding.selection.model)
      this.store.db.prepare('INSERT OR REPLACE INTO persona_request_sizes VALUES(?,?,?,?)').run(id,kind,measured.tokens,measured.bytes)
      if(measured.tokens>settings.personaMemory.inputTokens||measured.bytes>settings.personaMemory.inputBytes)
        throw new BotError('PERSONA_INPUT_LIMIT','Persona summary input exceeds its bounded allowance')
    }
    if(!previous)this.store.db.prepare("INSERT INTO persona_jobs VALUES(?,?,?,?,'ready',?,NULL)")
      .run(id,this.memory.identities.context(conversation).namespace,conversation,kind,JSON.stringify(binding))
    if(binding.raw!==undefined){
      this.store.db.prepare("UPDATE persona_jobs SET state='running' WHERE id=?").run(id)
      validateOutput(()=>validate(binding.raw!));return binding.raw
    }
    this.store.db.prepare("UPDATE persona_jobs SET state='running' WHERE id=?").run(id)
    const raw=await runChatJob(this.store,{id:`persona:${id}`,conversation,epoch:binding.epoch,kind:'memory',model:binding.selection.model,
      binding,offsetsMs:binding.settings.chatRetry.offsetsMs,signal:this.lifetime.signal,authorize},async job=>{
      if(this.testCall){
        const messages=[...binding.messages,...(job.body.retryState?.feedback?[{role:'system' as const,content:retrySuffix(job.body.retryState.feedback)}]:[])]
        const raw=await this.testCall(kind,messages,authorize,id)
        validateOutput(()=>validate(raw));return raw
      }
      const owner=job.body.runId===null?RoleRun.queuedChat(this.store,1,conversation,undefined,binding.selection):RoleRun.recover(this.store,job.body.runId)
      job.body.runId=owner.snapshot.id;saveChatJob(this.store,job)
      if(owner.snapshot.state==='completed'&&!job.body.retryState?.feedback){const raw=z.string().parse(owner.snapshot.final);validateOutput(()=>validate(raw));return raw}
      const coordinator=new ToolCoordinator(this.metadata,new ToolBatchOwner(this.metadata,1,'ordered'),owner.snapshot.id,[])
      if(job.body.retries||owner.snapshot.state!=='ready')owner.retryChat(coordinator)
      const raw=z.string().parse(await this.runtime.execute(owner,{coordinator,authorize,queuedChat:true,validateResult:validate,analysisKeys:[`persona:${this.memory.identities.context(conversation).namespace}`],
        prepare:body=>({...body,messages:binding.messages}),
        ...(kind==='short'?{}:{validatePrepared:body=>{
          const measured=measurePersonaRequest(body.messages.map(message=>nativeMessageSchema.parse(message)),body.model)
          const bytes=Buffer.byteLength(JSON.stringify(body))
          this.store.db.prepare('UPDATE persona_request_sizes SET tokens=?,bytes=? WHERE job=?').run(measured.tokens,bytes,id)
          if(measured.tokens>settings.personaMemory.inputTokens||bytes>settings.personaMemory.inputBytes)
            throw new BotError('PERSONA_INPUT_LIMIT','The final persona request exceeds its bounded allowance')
        }}),
      },{prompt:renderPrompt('persona-task'),text:renderPrompt('persona-task'),images:true},this.lifetime.signal))
      validateOutput(()=>validate(raw));return raw
    })
    binding.raw=z.string().parse(raw)
    this.store.db.prepare('UPDATE persona_jobs SET body=? WHERE id=?').run(JSON.stringify(binding),id)
    authorize();return binding.raw
  }
  private finish(id:string):void{this.refreshChecks.clear();this.store.db.prepare("UPDATE persona_jobs SET state='completed',error=NULL WHERE id=?").run(id)}
  private headPrefix(namespace:string,task:string,conversation?:string,ids?:string[]):NativeMessage[] {
    const state=this.memory.state(namespace)
    if(state.format!==2)throw new BotError('PERSONA_SEED_REQUIRED','An administrator must consolidate the previous persona context before activation')
    return [{role:'system',content:renderPrompt('persona-core')},
      {role:'system',content:renderPrompt('persona-admin-core',{presets:JSON.stringify(this.personaCores(conversation?resolveChatScene(this.store,conversation):undefined,conversation))})},
      {role:'system',content:task},...this.memory.blocks().messages(ids??[...(state.longTerm?[state.longTerm]:[]),...(state.middle??[]),...(state.window??[])],conversation)]
  }
  /** Execute one frozen uncovered range. Both empty and nonempty validated summaries advance coverage. */
  async summarize(conversation:string,through:number,now:number,restoring?:string):Promise<void> {
    return this.work(conversation,now,work=>this.summarizeWork(work,conversation,through,now,restoring))
  }
  private async summarizeWork(work:Work,conversation:string,through:number,now:number,restoring?:string):Promise<void> {
    const cursor=this.scan(conversation,'short',now),participation=new ChatParticipation(this.store)
    const anchor=participation.receipts(conversation,cursor.through).filter(receipt=>receipt.seq<=through).at(-1)
    const stored=restoring?this.store.db.prepare('SELECT body FROM persona_jobs WHERE id=?').get(restoring):undefined
    const received=stored?jobSchema.parse(JSON.parse(String(stored.body))):null
    let prefix:NativeMessage[],rows:ReturnType<ChatParticipation['rows']>
    let frozen:{settings:z.infer<typeof frozenSettingsSchema>;selection:z.infer<typeof resolvedInferenceSchema>;access:ReturnType<typeof windowAccess>;epoch:number}
    if(anchor){
      let material:Awaited<ReturnType<ChatParticipation['material']>>
      try { material=await participation.material(anchor) }
      catch(error){
        if(error instanceof BotError&&error.code.startsWith('CHAT_PREFIX_')){
          participation.skip(anchor,'short',error.code)
          if(restoring)this.store.db.prepare("UPDATE persona_jobs SET state='superseded',error=? WHERE id=?").run(error.code,restoring)
          return
        }
        throw error
      }
      prefix=material.messages
      rows=participation.range(anchor,cursor.through,material.binding.settings.chatContext.retainedMessages)
      frozen={settings:material.binding.settings,selection:material.binding.inference.shortSummary,access:material.binding.access,epoch:anchor.epoch}
    }else if(received?.raw!==undefined){
      // A pre-migration response can settle its original frozen contract without another request.
      prefix=received.messages.slice(0,-1)
      rows=participation.rows(conversation,cursor.through,through)
      frozen={settings:received.settings,selection:received.selection,access:received.access as ReturnType<typeof windowAccess>,epoch:received.epoch}
    }else{
      if(restoring)this.store.db.prepare("UPDATE persona_jobs SET state='superseded',error='PARTICIPATION_REQUIRED' WHERE id=?").run(restoring)
      return
    }
    if(!rows.length)return
    const sourceContext=this.memory.identities.context(conversation)
    for(const row of rows)if(row.message.direction==='in')this.memory.identities.observe(sourceContext.namespace,sourceContext.platform,row.message.sender,row.message.name)
    const end=rows.at(-1)!.seq,id=restoring??this.taskId('short',work.namespace,{conversation,epoch:this.store.contextEpoch(conversation),after:cursor.through,end})
    const messages=[...prefix,{role:'system' as const,content:renderPrompt('persona-short',{after:cursor.through,through:end,
      records:JSON.stringify(rows.map(row=>({seq:row.seq,id:row.message.id,platform:this.memory.identities.context(conversation).platform,account:row.message.sender,direction:row.message.direction}))),subjects:JSON.stringify([{kind:'self'},...rows.filter(row=>row.message.direction==='in').map(row=>({kind:'account',platform:sourceContext.platform,account:row.message.sender}))])})}]
    const validate=(raw:string)=>{
    const result=personaShortSchema.parse(JSON.parse(raw)),context=this.memory.identities.context(conversation)
    for(const item of result.items){
      const summary=item.channel==='facts'?result.facts:result.subjective
      if(summary!==undefined&&!summary.includes(item.content))throw new BotError('PERSONA_SHORT_CONTENT','Evidence annotations must quote the corresponding summary')
    }
    const candidates=result.items.map(item=>{
      const source=rows.filter(row=>item.sources.includes(row.message.id))
      if(source.length!==new Set(item.sources).size)throw new BotError('PERSONA_SHORT_SOURCE','A short summary may cite only newly covered real messages')
      if(item.subject.kind==='account'&&item.subject.platform===context.platform&&rows.some(row=>row.message.selfId=== (item.subject.kind==='account'?item.subject.account:'')))item.subject={kind:'self'}
      if(item.subject.kind==='account'&&(item.subject.platform!==context.platform||!rows.some(row=>row.message.direction==='in'&&row.message.sender===(item.subject.kind==='account'?item.subject.account:''))))
        throw new BotError('PERSONA_SHORT_SUBJECT','A summary subject must occur in the frozen source range')
      const {channel,sources:_sources,...value}=item
      return personaCandidateSchema.parse({channel,value:{...value,sources:source.map(row=>({conversation,message:row.message.id})),
        sharing:'source',occurredAt:Math.max(...source.map(row=>row.message.time))}})
    })
      return {result,candidates}
    }
    const raw=await this.infer(work,'short',id,conversation,messages,{after:cursor.through,through:end},
      frozen,raw=>{validate(raw)})
    const {result,candidates}=validate(raw)
    this.store.transaction(()=>{this.queue.assert(work.namespace,work.generation);this.authorization(conversation,this.store.contextEpoch(conversation),windowAccess(this.store,conversation))()
      submitPersonaSummary(this.store,{conversation,kind:'short',origin:id,revision:1,from:rows[0]!.seq,through:end,text:JSON.stringify(result),
        sources:rows.map(row=>({conversation,message:row.message.id})),ownerOnly:false,candidates},now)
      this.advance(conversation,'short',end);this.finish(id)})
  }
  /** Only source-authored candidate text may enter current continuity state. */
  async integrate(namespace:string,submissions:SummarySubmission[],now:number,restoring?:string):Promise<void> {
    if(!submissions.length)return
    if(!restoring){
      const state=this.memory.state(namespace),config=this.store.settings().personaMemory
      const preview=this.headPrefix(namespace,renderPrompt('persona-integrate'))
      const size=measurePersonaRequest(preview,captureInference(this.store,this.store.settings()).personaUpdate.model)
      if((state.window??[]).length>config.retainedMessages&&(size.tokens>config.inputTokens||size.bytes+1024>config.inputBytes))
        await this.work(submissions[0]!.conversation,now,work=>this.compactWork(work,namespace,submissions[0]!.conversation,undefined,true))
    }
    return this.work(submissions[0]!.conversation,now,work=>this.integrateWork(work,namespace,submissions,now,restoring))
  }
  private async integrateWork(work: Work, namespace: string, submissions: SummarySubmission[], now: number, restoring?: string): Promise<void> {
    submissions = submissions.filter(source => this.store.db.prepare("SELECT 1 FROM persona_submissions WHERE id=? AND state='pending'").get(source.id))
    if (!submissions.length) return
    for (const source of submissions) {
      this.memory.authorize(source)
      if (!this.allowed(source.conversation)) throw new BotError('PERSONA_SOURCE_REVOKED', 'A source is no longer admitted')
    }
    const state = this.memory.state(namespace), blocks = this.memory.blocks()
    if (state.format !== 2) throw new BotError('PERSONA_SEED_REQUIRED', 'Consolidate the previous persona context first')
    const allBlocks = this.store.transaction(() => submissions.map(source => blocks.fromSubmission(source, now)))
    let selected = submissions
    let added = allBlocks.filter(block => block !== null)
    const markBatch = () => {
      if (!added[0]) return
      const first = { ...added[0], batchStart: true }
      this.store.db.prepare('UPDATE persona_blocks SET body=? WHERE id=?').run(JSON.stringify(first), first.id)
    }
    markBatch()
    let messages = this.headPrefix(namespace, renderPrompt('persona-integrate'), undefined, [
      ...(state.longTerm ? [state.longTerm] : []), ...(state.middle ?? []), ...(state.window ?? []), ...added.map(block => block.id),
    ])
    const model = captureInference(this.store, this.store.settings()).personaUpdate.model
    const config = this.store.settings().personaMemory
    while (selected.length > 1 && (measurePersonaRequest(messages, model).tokens > config.inputTokens ||
      Buffer.byteLength(JSON.stringify(messages)) + 1024 > config.inputBytes)) {
      selected = selected.slice(0, Math.max(1, Math.floor(selected.length / 2)))
      added = allBlocks.slice(0, selected.length).filter(block => block !== null)
      messages = this.headPrefix(namespace, renderPrompt('persona-integrate'), undefined, [
        ...(state.longTerm ? [state.longTerm] : []), ...(state.middle ?? []), ...(state.window ?? []), ...added.map(block => block.id),
      ])
    }
    if (!added.length) {
      this.store.transaction(() => {
        this.queue.assert(namespace, work.generation)
        for (const source of selected) this.store.db.prepare("UPDATE persona_submissions SET state='consumed' WHERE id=?").run(source.id)
      })
      return
    }
    const conversation = selected[0]!.conversation
    const id = restoring ?? this.taskId('integrate', namespace, { namespace, revision: state.revision,
      watermark: this.memory.continuity.watermark(namespace), submissions: selected.map(source => source.id) })
    const references = new Map<string, { source: SummarySubmission; index: number }>()
    for (const blockId of [...(state.window ?? []), ...added.map(block => block.id)]) {
      const block = blocks.get(blockId)
      if (!block.submission) continue
      const source = this.memory.submission(block.submission)
      for (const [index] of source.candidates.entries()) references.set(`${block.id}.${index}`, { source, index })
    }
    const current = this.store.db.prepare('SELECT body FROM continuity_items WHERE namespace=?').all(namespace)
      .map(row => continuityItemSchema.parse(JSON.parse(String(row.body)))).filter(item => this.memory.currentSubject(namespace, item))
    const priorItems = new Map<string, typeof current[number]>()
    for (const [ref, value] of references) {
      const link = this.store.db.prepare('SELECT item FROM persona_links WHERE submission=? AND candidate=?').get(value.source.id, value.index)
      const item = link ? current.find(item => item.id === link.item) : undefined
      if (item) priorItems.set(ref, item)
    }
    const validate=(raw:string)=>{
      const result=personaUpdateSchema.parse(JSON.parse(raw))
      const seen = new Set<string>()
      const operations = result.take.flatMap(take => {
        const reference = take.ref ? references.get(take.ref) : undefined
        const source = reference?.source ?? selected.find(source => source.id === take.submission)
        const index = reference?.index ?? take.candidate
        if (source && !selected.some(item => item.id === source.id)) return []
        const candidate = index === undefined ? undefined : source?.candidates[index]
        if (!source || !candidate || source.ownerOnly) throw new BotError('PERSONA_CANDIDATE_MISSING', 'Select an evidence-backed short reference in this batch')
        const captured = take.prior ? priorItems.get(take.prior) : take.id ? [...priorItems.values()].find(item => item.id === take.id) : undefined
        if ((take.prior || take.id) && !captured) throw new BotError('PERSONA_STALE_DECISION', 'The prior item must be represented in the frozen summary view')
        const identity = captured?.id ?? `${source.id}:${index}`
        if (seen.has(identity)) throw new BotError('PERSONA_DUPLICATE_UPDATE', 'Update a memory item only once per batch')
        seen.add(identity)
        const old = captured ? this.memory.continuity.get(captured.id) : null
        if (captured && (!old || old.revision !== captured.revision)) throw new BotError('CONTINUITY_CONFLICT', 'The referenced revision changed')
        if (old && ['cancelled', 'withdrawn'].includes(old.value.status) && take.status === 'active' && candidate.value.occurredAt <= old.value.occurredAt) return []
        const sources = [...new Map([...(old?.value.sources ?? []), ...candidate.value.sources].map(source => [source.conversation + '\\0' + source.message, source])).values()]
        const sharing = take.sharing ?? 'source'
        const duplicate = old ?? current.find(item => item.value.content === candidate.value.content && item.value.kind === candidate.value.kind &&
          JSON.stringify(item.value.subject) === JSON.stringify(candidate.value.subject) && item.value.status === take.status && item.value.sharing === sharing &&
          candidate.value.sources.every(source => item.value.sources.some(previous => previous.conversation === source.conversation && previous.message === source.message)))
        if (duplicate && duplicate.value.content === candidate.value.content && duplicate.value.status === take.status &&
          duplicate.value.sharing === sharing && sources.every(source => duplicate.value.sources.some(previous => previous.conversation === source.conversation && previous.message === source.message))) return []
        return [{ source, index: index!, operation: { ...(old ? { id: old.id } : {}), revision: old?.revision ?? 0,
          value: { ...candidate.value, status: take.status, sharing, sources } } }]
      })
      return operations
    }
    const raw = await this.infer(work, 'integrate', id, conversation, messages,
      { submissions: selected.map(source => source.id), revision: state.revision },undefined,raw=>{validate(raw)})
    this.store.transaction(() => {
      this.queue.assert(namespace, work.generation)
      if (this.memory.state(namespace).revision !== state.revision) throw new BotError('PERSONA_STATE_CONFLICT', 'Persona state changed during inference')
      for (const source of selected) this.memory.authorize(source)
      const operations=validate(raw)
      for (let start = 0; start < operations.length; start += 64) {
        const chunk = operations.slice(start, start + 64)
        const committed = this.memory.continuity.commit(namespace, `${id}:${start}`, chunk.map(item => item.operation), now)
        for (const [index, item] of committed.entries()) {
          const source = chunk[index]!
          this.store.db.prepare('INSERT INTO persona_links VALUES(?,?,?,?) ON CONFLICT(item) DO UPDATE SET submission=excluded.submission,candidate=excluded.candidate,channel=excluded.channel')
            .run(item.id, source.source.id, source.index, source.source.candidates[source.index]!.channel)
        }
      }
      state.window = [...(state.window ?? []), ...added.map(block => block.id)]
      state.consumed += selected.length
      this.memory.saveState(namespace, state, state.revision)
      for (const source of selected) this.store.db.prepare("UPDATE persona_submissions SET state='consumed' WHERE id=? AND state='pending'").run(source.id)
      this.finish(id)
    })
  }
  /** Compact processed cognitive log only; current facts and pending submissions remain independent. */
  async compact(namespace:string,conversation:string,restoring?:string):Promise<void> {
    return this.work(conversation,Date.now(),work=>this.compactWork(work,namespace,conversation,restoring))
  }
  private async compactWork(work: Work, namespace: string, conversation: string, _restoring?: string, force = false): Promise<void> {
    const state = this.memory.state(namespace), config = this.store.settings().personaMemory
    const window = state.window ?? []
    if (state.format !== 2 || window.length <= (force ? config.retainedMessages : config.refreshAtMessages) ||
      state.revision <= this.queue.state(namespace).compactBlockedRevision) return
    const evicted = window.slice(0, -config.retainedMessages)
    const middle = await this.summarizeBlocks(work, namespace, conversation, evicted, config.middleTokens, 'middle')
    let longTerm = state.longTerm ?? null
    let recent = state.middle ?? []
    if (recent.length >= config.middlePacks) {
      const historical = await this.summarizeBlocks(work, namespace, conversation,
        [...(longTerm ? [longTerm] : []), ...recent], config.longTokens, 'long')
      longTerm = historical
      recent = []
    }
    this.store.transaction(() => {
      this.queue.assert(namespace, work.generation)
      if (this.memory.state(namespace).revision !== state.revision) throw new BotError('PERSONA_STATE_CONFLICT', 'Compaction belongs to a prior revision')
      state.longTerm = longTerm
      state.middle = [...recent, middle]
      state.window = window.slice(-config.retainedMessages)
      state.generation++
      this.memory.saveState(namespace, state, state.revision)
    })
  }

  private async summarizeBlocks(work: Work, namespace: string, conversation: string, parents: string[],
    budget: number, tier: 'middle' | 'long'): Promise<string> {
    const blocks = this.memory.blocks(), config = this.store.settings().personaMemory
    const makeMessages = (ids: string[]) => this.headPrefix(namespace,
      renderPrompt(tier === 'middle' ? 'persona-middle' : 'persona-long', { budget }), undefined, ids)
    let input = parents, messages = makeMessages(input)
    const model = captureInference(this.store, this.store.settings()).personaSummary.model
    const size = measurePersonaRequest(messages, model)
    if (size.tokens > config.inputTokens || size.bytes + 1024 > config.inputBytes) {
      if (parents.length < 2) throw new BotError('PERSONA_INPUT_LIMIT', 'A single summary block exceeds the compaction allowance')
      const split = Math.ceil(parents.length / 2)
      const left = await this.summarizeBlocks(work, namespace, conversation, parents.slice(0, split), budget, tier)
      const right = await this.summarizeBlocks(work, namespace, conversation, parents.slice(split), budget, tier)
      input = [left, right]
      messages = makeMessages(input)
    }
    const id = this.compactId(namespace, this.memory.state(namespace).revision) + ':' + tier + ':' + digest({ input, budget, messages, model })
    const cached = this.store.db.prepare('SELECT id FROM persona_blocks WHERE origin=?').get(id)
    if (cached) return String(cached.id)
    const validate=(raw:string)=>{
    const text = z.string().trim().min(1).max(32000).parse(raw)
    if(text.startsWith('{')||text.startsWith('[')||text.startsWith('```'))throw new BotError('PERSONA_SUMMARY_SHAPE','Consolidation must be a natural-language summary')
    const section={facts:text,subjective:'',submissions:[]}
    if(personaTokens(blocks.text([section]))>budget)throw new BotError('PERSONA_SUMMARY_LIMIT','Consolidation exceeded its visible token allowance')
    return text
    }
    const raw = await this.infer(work, 'compact', id, conversation, messages, { revision: this.memory.state(namespace).revision, tier, budget },undefined,raw=>{validate(raw)})
    const text = validate(raw)
    const sources = [...new Set(parents.flatMap(parent => blocks.evidence(parent).map(source => source.id)))]
    const section = { facts: text, subjective: '', submissions: sources }
    if (personaTokens(blocks.text([section])) > budget) throw new BotError('PERSONA_SUMMARY_LIMIT', 'Consolidation exceeded its visible token allowance')
    return this.store.transaction(() => {
      this.queue.assert(namespace, work.generation)
      const originals = parents.map(id => blocks.get(id))
      const block = blocks.create({ namespace, tier, occurredAt: Math.min(...originals.map(block => block.occurredAt)),
        throughAt: Math.max(...originals.map(block => block.throughAt)), sections: [section], parents, createdAt: Date.now(), submission: null })
      this.store.db.prepare('UPDATE persona_blocks SET origin=? WHERE id=?').run(id, block.id)
      this.finish(id)
      return block.id
    })
  }
  async guide(conversation:string,through:number,now:number,restoring?:string,requestIdentity?:string):Promise<void> {
    return this.work(conversation,now,work=>this.guideWork(work,conversation,through,now,restoring,requestIdentity))
  }

  guidanceReason(conversation:string,through:number,now:number):'missing'|'invalid'|'idle'|'age'|'window'|null {
    const guide=this.memory.guidance(conversation)
    if(!guide)return 'missing'
    if(!this.memory.currentGuidance(conversation,now))return 'invalid'
    const participation=new ChatParticipation(this.store),last=participation.receipts(conversation).at(-1)
    const lifetime=this.store.settings().personaMemory.coldGuidanceMs
    const position=this.store.db.prepare('SELECT * FROM persona_guidance_positions WHERE conversation=? AND revision=? AND epoch=?')
      .get(conversation,guide.revision,this.store.contextEpoch(conversation))
    if(!position&&!this.store.db.prepare('SELECT 1 FROM persona_guidance_positions WHERE conversation=? AND epoch=?')
      .get(conversation,this.store.contextEpoch(conversation)))return 'missing'
    if(now-Number(position?.time??guide.createdAt)>=lifetime)return 'age'
    if(last&&now-last.time>=lifetime&&guide.createdAt<last.time+lifetime)return 'idle'
    if(position&&Number(position.seq)<participation.windowStart(conversation,through,this.memory.projection(conversation,now,through)))return 'window'
    return null
  }

  /** Admission calls this before acquiring the Chat lane or freezing a new reply. */
  async beforeReply(conversation:string,dispatch:string,through:number,now=Date.now()):Promise<void> {
    if(!this.store.settings().personaMemory.enabled)return
    const existing=this.guideWaits.get(conversation)
    if(existing){await existing;return}
    const reason=this.guidanceReason(conversation,through,now)
    if(!reason){
      const pressure=this.scan(conversation,'guidance',now)
      if(pressure.due!==null&&pressure.due<=now)
        this.launch(this.memory.identities.context(conversation).namespace,()=>this.guide(conversation,through,now))
      return
    }
    const work=(async()=>{
      const prior=this.running.get(this.memory.identities.context(conversation).namespace)
      if(prior)await prior
      await this.guide(conversation,through,now,undefined,dispatch)
    })()
    this.guideWaits.set(conversation,work)
    try{await work}finally{if(this.guideWaits.get(conversation)===work)this.guideWaits.delete(conversation)}
  }
  private guideInput(conversation: string, now: number) {
    const context = this.memory.identities.context(conversation), state = this.memory.state(context.namespace)
    const view = this.memory.summaryView(conversation,now)
    const facts = { items: view.items, watermark: state.revision, omitted: view.omitted }
    const signature = digest({ view: view.hash, access: windowAccess(this.store, conversation),
      core: this.personaCores(resolveChatScene(this.store, conversation), conversation) })
    return { context, state, view, facts, signature }
  }
  private async guideWork(work: Work, conversation: string, through: number, now: number, restoring?: string, requestIdentity?:string): Promise<void> {
    const { context, state, view, facts, signature } = this.guideInput(conversation, now)
    if (!requestIdentity&&this.store.getMeta(`persona.guide-input.${digest(conversation)}`, null) === signature &&
      this.memory.currentGuidance(conversation, now)) {
      if (restoring) this.finish(restoring)
      this.queue.saveCheck(conversation, { signature, activity: this.activity(conversation), generation: work.generation })
      this.advance(conversation, 'guidance', through)
      return
    }
    const id = restoring ?? (requestIdentity?`guidance:${digest({conversation,epoch:this.store.contextEpoch(conversation),request:requestIdentity})}`
      :this.taskId('guidance', work.namespace, { conversation, signature, through, epoch: this.store.contextEpoch(conversation) }))
    const published=this.store.db.prepare('SELECT body FROM persona_guidance_revisions WHERE id=?').get(id)
    if(published){
      const original=guidanceSchema.parse(JSON.parse(String(published.body)))
      if(original.id===this.memory.currentGuidance(conversation,now)?.id)return
      throw new BotError('PERSONA_JOB_STOPPED','The original guidance admission has already settled')
    }
    const previous=this.store.db.prepare('SELECT body FROM persona_jobs WHERE id=?').get(id)
    if(previous){
      const original=jobSchema.parse(JSON.parse(String(previous.body)))
      const input=z.object({signature:z.string()}).loose().parse(original.input)
      if(input.signature!==signature){
        this.store.db.prepare("UPDATE persona_jobs SET state='superseded',error='PERSONA_STATE_CONFLICT' WHERE id=?").run(id)
        throw new BotError('PERSONA_STATE_CONFLICT','The authorized guidance view changed before recovery')
      }
    }
    const task = renderPrompt('persona-guide', { peer: JSON.stringify({ platform: context.platform, account: context.peer }),
      subjectiveBytes: Math.max(0, this.store.settings().personaMemory.guidanceBytes - Buffer.byteLength(JSON.stringify({ facts: facts.items, subjective: '' }))) })
    const messages = [...this.headPrefix(context.namespace, task, conversation, []), ...view.messages]
    const validate=(raw:string)=>{
      const result=personaGuideSchema.parse(JSON.parse(raw))
      if(Buffer.byteLength(JSON.stringify({facts:facts.items,subjective:result.subjective}))>this.store.settings().personaMemory.guidanceBytes)
        throw new BotError('PERSONA_GUIDANCE_LIMIT','Guidance exceeds its configured projection budget')
    }
    const raw = await this.infer(work, 'guidance', id, conversation, messages, { through, signature,...(requestIdentity?{request:requestIdentity}:{}) },undefined,validate)
    const result = personaGuideSchema.parse(JSON.parse(raw)), old = this.memory.guidance(conversation)
    const guidance = guidanceSchema.parse({ id, revision: (old?.revision ?? 0) + 1, conversation, namespace: context.namespace,
      epoch: this.store.contextEpoch(conversation), through, watermark: facts.watermark, stateRevision: state.revision,
      access: windowAccess(this.store, conversation), facts: facts.items, subjective: result.subjective,
      factIds: facts.items.map(item => String(item.id)), omitted: facts.omitted, createdAt: now, format: 2, viewHash: view.hash })
    if (Buffer.byteLength(JSON.stringify({ facts: guidance.facts, subjective: guidance.subjective })) > this.store.settings().personaMemory.guidanceBytes)
      throw new BotError('PERSONA_GUIDANCE_LIMIT', 'Guidance exceeds its configured projection budget')
    this.store.transaction(() => {
      this.queue.assert(context.namespace, work.generation)
      if (this.memory.state(context.namespace).revision !== state.revision || this.memory.summaryView(conversation,now).hash !== view.hash)
        throw new BotError('PERSONA_STATE_CONFLICT', 'The authorized summary view changed during generation')
      const body = JSON.stringify(guidance)
      this.store.db.prepare('INSERT INTO persona_guidance VALUES(?,?) ON CONFLICT(conversation) DO UPDATE SET body=excluded.body').run(conversation, body)
      this.store.db.prepare('INSERT INTO persona_guidance_revisions VALUES(?,?,?)').run(id, conversation, body)
      this.queue.saveCheck(conversation, { signature, activity: this.activity(conversation), generation: work.generation })
      this.store.setMeta(`persona.guide-input.${digest(conversation)}`, signature)
      this.advance(conversation, 'guidance', through)
      this.finish(id)
    })
  }
  private taskId(kind:string,namespace:string,data:Record<string,unknown>):string {
    const generation=this.queue.state(namespace).generation
    return `${kind}:${digest(generation?{...data,queueGeneration:generation}:data)}`
  }
  private compactId(namespace:string,revision:number):string {
    const generation=this.queue.state(namespace).generation
    return `compact:${namespace}:${revision}${generation?`:q${generation}`:''}`
  }
  /** Character text only; required Chat protocols and inactive presets never become persona instructions. */
  private personaCores(only?:ReturnType<typeof resolveChatScene>,conversation?:string) {
    return (only?[only]:['owner_private','other_private','group','social'] as const).map(scene=>{
      const preset=activeChatPreset(this.store.settings().chatPresets,scene),master=conversation?captureMasterTemplate(this.store,conversation,preset):null
      const messages:NativeMessage[]=preset.blocks.flatMap(block=>block.kind==='message'&&block.enabled&&block.content.trim()?[{role:block.role,content:master===null?block.content:block.content.replaceAll('{{Master}}',()=>master)}]:[])
      return {scene,messages}
    })
  }
  private resetNamespace(namespace:string,generation:number,id:string|null,code:string,now:number):void {
    this.store.transaction(()=>{
      if(!this.queue.reset(namespace,generation,id,code,now))return
      this.refreshChecks.clear()
      for(const row of this.store.db.prepare('SELECT conversation FROM memory_contexts WHERE namespace=?').all(namespace)){
        const conversation=String(row.conversation)
        let signature='unavailable'
        try{signature=this.guideInput(conversation,now).signature}catch{ /* Unavailable source/config data cannot roll back queue retirement. */ }
        this.queue.saveCheck(conversation,{signature,activity:this.activity(conversation),generation:generation+1})
      }
    })
  }
  private async work(conversation:string,now:number,perform:(work:Work)=>Promise<void>):Promise<void> {
    const namespace=this.memory.identities.context(conversation).namespace,work={namespace,generation:this.queue.state(namespace).generation,id:null as string|null}
    try{await perform(work)}catch(error){
      if(this.lifetime.signal.aborted||this.queue.state(namespace).generation!==work.generation)throw error
      const code=error instanceof BotError?error.code:error instanceof SyntaxError?'PERSONA_JSON_INVALID':error instanceof z.ZodError?'PERSONA_OUTPUT_INVALID':'PERSONA_TASK_FAILED'
      if(['PERSONA_STATE_CONFLICT','CONTINUITY_CONFLICT'].includes(code)){
        if(work.id)this.store.db.prepare("UPDATE persona_jobs SET state='superseded',error=? WHERE id=?").run(code,work.id)
      }else if(!['PERSONA_QUEUE_CHANGED','PERSONA_JOB_STOPPED'].includes(code))this.resetNamespace(namespace,work.generation,work.id,code,this.testCall?now:Math.max(now,Date.now()))
      this.store.audit('persona_work_failed',{namespace,code})
      throw error
    }
  }

  private launch(key:string,work:()=>Promise<void>):void {
    if(this.running.has(key))return
    const generation=this.queue.state(key).generation
    const running=work().catch(error=>{
      // Individual operations already settled their queue. Recovery/scan failures also cannot block a namespace forever.
      if(!this.lifetime.signal.aborted){
        const code=error instanceof BotError?error.code:'PERSONA_TASK_FAILED'
        if(!['PERSONA_STATE_CONFLICT','CONTINUITY_CONFLICT','PERSONA_QUEUE_CHANGED','PERSONA_JOB_STOPPED'].includes(code))this.resetNamespace(key,generation,null,code,Date.now())
        this.store.audit('persona_maintenance_failed',{namespace:key,code})
      }
    }).finally(()=>this.running.delete(key))
    this.running.set(key,running)
  }
  /** Nonblocking maintenance; one sequence per namespace and fair source batching. */
  tick(now=Date.now()):void {
    if(this.lifetime.signal.aborted||!this.store.settings().enabled||!this.store.settings().personaMemory.enabled)return
    this.bootstrap(now);this.refreshChecks.clear()
    for(const row of this.store.db.prepare('SELECT DISTINCT namespace FROM memory_contexts').all()){
      const namespace=String(row.namespace)
      if([...this.guideWaits.keys()].some(conversation=>this.memory.identities.context(conversation).namespace===namespace))continue
      this.launch(namespace,async()=>{
        if(await this.resumePendingWork(namespace,now))return
        const conversations=this.store.db.prepare('SELECT conversation FROM memory_contexts WHERE namespace=? ORDER BY conversation').all(namespace).map(row=>String(row.conversation)).filter(c=>this.allowed(c)&&!storyPaused(this.store,c))
        for(const conversation of conversations){const short=this.scan(conversation,'short',now)
          this.scan(conversation,'guidance',now)
          if(short.pending.length&&short.due!==null&&short.due<=now)
            await this.summarize(conversation,short.pending.at(-1)!.seq,now)
        }
        const pending=this.memory.pending(namespace,this.store.settings().personaMemory.batchSize)
        const guideDue=conversations.some(c=>{const r=this.store.db.prepare("SELECT due_at FROM persona_pressure WHERE conversation=? AND kind='guidance'").get(c);return r?.due_at!==null&&r?.due_at!==undefined&&Number(r.due_at)<=now})
        if(pending.length&&(guideDue||now-Math.min(...pending.map(s=>s.createdAt))>=this.store.settings().personaMemory.batchWaitMs))await this.integrate(namespace,pending,now)
        if(conversations[0])await this.compact(namespace,conversations[0])
      })
    }
  }
  async settled():Promise<void>{await Promise.all(this.running.values())}
  async close():Promise<void>{this.lifetime.abort(new BotError('PERSONA_STOPPED','Persona work stopped'));this.detach();await this.settled();await Promise.allSettled(this.guideWaits.values())}
}
