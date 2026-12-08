export {submitPersonaSummary,submitPersonaText,personaCandidateSchema,submissionSchema} from './persona-outbox.ts'
export type {SummarySubmission} from './persona-outbox.ts'
import {submissionSchema,type SummarySubmission} from './persona-outbox.ts'
/** Transactional summary outbox and immutable, source-restricted persona state. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError, digest } from './config.ts'
import { MemoryIdentities } from './memory-identities.ts'
import { PersonMemories } from './person-memory.ts'
import { ContinuityMemory, continuityConfigSchema, type ContinuityItem } from './continuity-memory.ts'
import { authorizeWindowAccess } from './window-augmentation.ts'
import { renderPrompt } from './functional-prompts.ts'
import type { NativeMessage } from './conversation-context.ts'
import { PersonaQueue } from './persona-queue.ts'
import { ChatParticipation } from './chat-participation.ts'
import { PersonaBlocks } from './persona-blocks.ts'

const journalSchema = z.object({ submission: z.string().optional(), role: z.enum(['user','assistant']), content: z.string() }).strict()
export const personaStateSchema = z.object({ revision: z.number().int().nonnegative(), generation: z.number().int().nonnegative(),
  checkpoint: z.string().nullable(), journal: z.array(journalSchema), consumed: z.number().int().nonnegative(),
  format: z.literal(2).optional(), longTerm: z.string().nullable().optional(), middle: z.array(z.string()).optional(),
  window: z.array(z.string()).optional() }).strict()
export const guidanceSchema = z.object({ id: z.string(), revision: z.number().int().positive(), conversation: z.string(), namespace: z.string(),
  epoch: z.number().int(), through: z.number().int().nonnegative(), watermark: z.number().int().nonnegative(),
  stateRevision: z.number().int().nonnegative(), access: z.object({ namespace:z.string(),identities:z.number(),deletions:z.number() }).nullable(),
  facts: z.array(z.record(z.string(),z.unknown())), subjective: z.string().max(12000), createdAt:z.number(),
  factIds:z.array(z.string()), omitted:z.number().int().nonnegative(),format:z.literal(2).optional(),viewHash:z.string().optional() }).strict()
export type PersonaGuidance = z.infer<typeof guidanceSchema>

/** Current facts use the common continuity store; global prose never becomes a Chat projection. */
export class PersonaMemory {
  readonly continuity: ContinuityMemory
  readonly identities: MemoryIdentities
  constructor(readonly store: Store) { this.continuity=new ContinuityMemory(store);this.identities=this.continuity.identities }
  blocks(): PersonaBlocks { return new PersonaBlocks(this.store, (conversation, source) => this.visible(conversation, source)) }
  summaryView(conversation: string, now=Date.now()) {
    const state=this.state(this.identities.context(conversation).namespace)
    const ids=[...(state.longTerm?[state.longTerm]:[]),...(state.middle??[]),...(state.window??[])]
    const messages:NativeMessage[]=[]
    for(const id of ids){
      const block=this.blocks().get(id),corrections:string[]=[]
      let expiredOnly=false
      if(block.submission){
        const source=this.submission(block.submission)
        const supports=source.candidates.map((candidate,index)=>{
          const row=this.store.db.prepare('SELECT item FROM persona_links WHERE submission=? AND candidate=?').get(source.id,index)
          return {candidate,index,item:row?this.continuity.get(String(row.item)):null}
        })
        expiredOnly=supports.length>0&&supports.every(s=>s.item?.value.kind==='mood'&&now-s.item.committedAt>=7200000)
        for(const {candidate,index,item} of supports){
          if(!item||!this.currentSubject(block.namespace,item))continue
          if(item.value.sharing==='source'&&!item.value.sources.every(source=>this.identities.visible(conversation,source.conversation)))continue
          if(item.value.content!==candidate.value.content||item.value.status!==candidate.value.status)
            corrections.push(`${id}.${index} ${item.value.status} ${item.value.content}`)
        }
      }
      if(expiredOnly)continue
      const message=this.blocks().message(id,conversation)
      if(!message)continue
      messages.push(message)
      if(corrections.length)messages.push({role:'user',content:`摘要更正\n${corrections.join('\n')}`})
    }
    // Shared finite labels carry neither the private cause nor the originating account.
    const labels:Record<string,string>={calm:'平静',happy:'愉快',low:'低落',tired:'疲惫',familiar:'熟悉',ordinary:'平常',cautious:'谨慎'}
    for(const item of this.facts(conversation,now).items){
      if('sources' in item||!labels[String(item.content)])continue
      const link=this.store.db.prepare('SELECT submission FROM persona_links WHERE item=?').get(String(item.id))
      const block=link?this.store.db.prepare('SELECT id FROM persona_blocks WHERE submission=?').get(String(link.submission)):null
      if(!block)continue
      const accounts=Array.isArray(item.currentAccounts)?item.currentAccounts as {account:string}[]:[]
      const target=item.kind==='mood'?'当前轻度心境':`当前对象 ${accounts.map(account=>account.account).join('、')} 的关系态度`
      messages.push({role:'user',content:`[${String(block.id)} 有限标签]\n${target} ${labels[String(item.content)]}`})
    }
    const hash=digest(messages)
    const items:Record<string,unknown>[]=[]
    let bytes=2
    for(const message of [...messages].reverse()) {
      const content=String(message.content),id=/^\[(b[0-9a-z]+)/.exec(content)?.[1]
      const item={id,content},size=Buffer.byteLength(JSON.stringify(item))
      if(bytes+size>this.store.settings().personaMemory.guidanceBytes*.65)continue
      bytes+=size;items.unshift(item)
    }
    return {messages,hash,items,omitted:messages.length-items.length}
  }

  state(namespace: string) {
    const row=this.store.db.prepare('SELECT body FROM persona_states WHERE namespace=?').get(namespace)
    return personaStateSchema.parse(row?JSON.parse(String(row.body)):{revision:0,generation:0,checkpoint:null,journal:[],consumed:0})
  }
  saveState(namespace: string, state: z.infer<typeof personaStateSchema>, expected: number): void {
    if(!this.store.db.isTransaction){this.store.transaction(()=>this.saveState(namespace,state,expected));return}
    if(this.state(namespace).revision!==expected)throw new BotError('PERSONA_STATE_CONFLICT','Read the newer persona state before merging')
    const next=personaStateSchema.parse({...state,revision:expected+1}),body=JSON.stringify(next)
    this.store.db.prepare('INSERT INTO persona_states VALUES(?,?) ON CONFLICT(namespace) DO UPDATE SET body=excluded.body').run(namespace,body)
    this.store.db.prepare('INSERT INTO persona_state_revisions VALUES(?,?,?)').run(namespace,next.revision,body)
  }
  submission(id: string): SummarySubmission {
    const row=this.store.db.prepare('SELECT body FROM persona_submissions WHERE id=?').get(id)
    if(!row)throw new BotError('PERSONA_SUBMISSION_MISSING','Persona submission is unavailable')
    return submissionSchema.parse(JSON.parse(String(row.body)))
  }
  /** Select one oldest submission per conversation before filling remaining batch slots. */
  pending(namespace: string, maximum: number): SummarySubmission[] {
    const rows=this.store.db.prepare(`WITH ordered AS (
      SELECT id,conversation,seq,row_number() OVER(PARTITION BY conversation ORDER BY seq) rank
      FROM persona_submissions WHERE namespace=? AND state='pending')
      SELECT id FROM ordered ORDER BY CASE WHEN rank=1 THEN 0 ELSE 1 END,
      CASE WHEN rank=1 THEN coalesce((SELECT max(p.seq) FROM persona_submissions p WHERE p.namespace=? AND p.conversation=ordered.conversation AND p.state='consumed'),0) ELSE seq END,seq LIMIT ?`).all(namespace,namespace,maximum)
    return rows.map(row=>this.submission(String(row.id)))
  }
  authorize(submission: SummarySubmission): void {
    if(this.store.contextEpoch(submission.conversation)!==submission.epoch || this.identities.context(submission.conversation).namespace!==submission.namespace)
      throw new BotError('PERSONA_SOURCE_REVOKED','A persona source was cleared or remapped')
  }
  /** Check every contributing conversation, before any top-k or size limit. */
  visible(conversation: string, submission: SummarySubmission): boolean {
    const context=this.identities.context(conversation)
    if(context.namespace!==submission.namespace)return false
    if(this.identities.scene(conversation)==='owner_private')return true
    if(submission.ownerOnly)return false
    const peer=this.identities.account(context.namespace,context.platform,context.peer)
    return submission.sources.length>0&&submission.sources.every(source=>{
      const origin=this.identities.context(source.conversation)
      if(origin.namespace!==context.namespace)return false
      if(context.kind!=='private')return source.conversation===conversation
      return origin.kind==='private'&&!!peer&&this.identities.account(origin.namespace,origin.platform,origin.peer)?.person===peer.person
    })
  }
  /** Unlinking fences the former combined identity; historical records never transfer automatically. */
  currentSubject(namespace:string,item:ContinuityItem):boolean {
    if(item.value.subject.kind==='self')return true
    const subject=item.value.subject,account=this.identities.account(namespace,subject.platform,subject.account),people=new PersonMemories(this.store)
    return !!account&&people.canonical(namespace,account.person)===people.canonical(namespace,item.person)
  }
  /** Global candidate text is copied exactly from a source, never invented by the merger. */
  facts(conversation: string, now: number, cutoff?: number, receiptCutoff=Number.MAX_SAFE_INTEGER) {
    const context=this.identities.context(conversation)
    const accounts=context.kind==='private'?[context.peer]:this.store.db.prepare("SELECT json_extract(body,'$.sender') account FROM context_messages WHERE conversation=? AND seq<=? AND json_extract(body,'$.direction')='in' ORDER BY seq DESC LIMIT 256").all(conversation,receiptCutoff).map(row=>String(row.account))
    const actors=[...new Set(accounts)].sort().flatMap(account=>{const known=this.identities.account(context.namespace,context.platform,account);return known?[{person:known.person,platform:context.platform,account}]:[]})
    const owner=this.identities.scene(conversation)==='owner_private'
    const people=owner?this.store.db.prepare('SELECT id FROM memory_people WHERE namespace=?').all(context.namespace).map(row=>String(row.id)):[...new Set(actors.map(actor=>actor.person))]
    const project=this.continuity.project(conversation,people,cutoff??this.continuity.watermark(context.namespace),now,continuityConfigSchema.parse({projectionBytes:this.store.settings().personaMemory.guidanceBytes*4}))
    const visible=project.items.filter(item=>{
      const link=this.store.db.prepare('SELECT submission FROM persona_links WHERE item=?').get(String(item.id))
      if(!link||!this.currentSubject(context.namespace,this.continuity.get(String(item.id))!))return false
      const source=this.submission(String(link.submission))
      const newer=this.store.db.prepare("SELECT 1 FROM persona_submissions WHERE namespace=? AND json_extract(body,'$.kind')=? AND json_extract(body,'$.origin')=? AND json_extract(body,'$.revision')>? LIMIT 1").get(source.namespace,source.kind,source.origin,source.revision)
      const layout=this.store.db.prepare('SELECT body FROM persona_layouts WHERE namespace=?').get(context.namespace)
      const cutoff=layout?z.object({submissionsThrough:z.number()}).loose().parse(JSON.parse(String(layout.body))).submissionsThrough:0
      const sequence=Number(this.store.db.prepare('SELECT seq FROM persona_submissions WHERE id=?').get(source.id)?.seq??0)
      return sequence>cutoff&&!newer&&(!('sources' in item)||this.visible(conversation,source))
    })
    const items:Record<string,unknown>[]=[];let bytes=2,omitted=project.omitted
    for(const item of visible){
      const value=this.continuity.get(String(item.id))!.value,currentAccounts=actors.filter(actor=>actor.person===item.person).map(({platform,account})=>({platform,account}))
      const subject=value.subject.kind==='self'?value.subject:value.sharing==='source'||owner?value.subject:{kind:'account',...currentAccounts[0]}
      const projected={...item,subject,currentAccounts},size=Buffer.byteLength(JSON.stringify(projected))+(items.length?1:0)
      if(bytes+size>this.store.settings().personaMemory.guidanceBytes*.65){omitted++;continue}
      bytes+=size;items.push(projected)
    }
    return {...project,items,omitted}
  }
  guidance(conversation: string): PersonaGuidance | null {
    const row=this.store.db.prepare('SELECT body FROM persona_guidance WHERE conversation=?').get(conversation)
    return row?guidanceSchema.parse(JSON.parse(String(row.body))):null
  }
  /** Expired, superseded or revoked supporting facts cannot keep old subjective prose alive. */
  currentGuidance(conversation: string, now: number, authorized?: ReturnType<PersonaMemory['facts']>): PersonaGuidance | null {
    return this.guidanceValidity(conversation,now,authorized)==='valid'?this.guidance(conversation):null
  }
  guidanceValidity(conversation:string,now:number,authorized?:ReturnType<PersonaMemory['facts']>):'missing'|'epoch'|'access'|'expired'|'support_changed'|'valid' {
    const old=this.guidance(conversation)
    if(!old)return 'missing'
    const layout=this.store.db.prepare('SELECT body FROM persona_layouts WHERE namespace=?').get(old.namespace)
    if(layout&&old.createdAt<Number(JSON.parse(String(layout.body)).at))return 'epoch'
    if(old.epoch!==this.store.contextEpoch(conversation))return 'epoch'
    try{authorizeWindowAccess(this.store,conversation,old.access)}catch{return 'access'}
    if(this.state(old.namespace).format===2){
      if(old.format===2&&old.viewHash===this.summaryView(conversation,now).hash)return 'valid'
      for(const id of old.factIds){
        const row=this.store.db.prepare('SELECT id FROM persona_blocks WHERE id=?').get(id)
        if(!row)continue
        const block=this.blocks().get(id)
        if(!block.submission)continue
        const source=this.submission(block.submission)
        for(const [index] of source.candidates.entries()){
          const link=this.store.db.prepare('SELECT item FROM persona_links WHERE submission=? AND candidate=?').get(source.id,index)
          const item=link?this.continuity.get(String(link.item)):null
          if(item?.value.kind==='mood'&&now-item.committedAt>=7200000&&old.createdAt<item.committedAt+7200000)return 'expired'
        }
      }
      return 'support_changed'
    }
    const facts=authorized??this.facts(conversation,now)
    const missing=old.factIds.filter(id=>!facts.items.some(item=>`${item.id}:${item.revision}`===id))
    if(missing.length){
      const config=continuityConfigSchema.parse({})
      return missing.some(id=>{const item=this.continuity.get(id.split(':')[0]!);if(!item)return false
        const horizon=item.value.kind==='mood'?config.moodMs:['topic','episode'].includes(item.value.kind)?config.shortMs:item.value.kind==='relationship'?config.mediumMs:Infinity
        return now-item.committedAt>=horizon})?'expired':'support_changed'
    }
    return 'valid'
  }
  /** Called atomically with request persistence; the call's outcome is reported separately. */
  recordInjection(conversation:string,callId:string):void {
    const row=this.store.db.prepare('SELECT body FROM calls WHERE id=?').get(callId)
    if(!row)return
    const call=z.object({request:z.object({messages:z.array(z.object({role:z.string(),content:z.unknown()}).loose())}).loose()}).loose().parse(JSON.parse(String(row.body)))
    const prefix=renderPrompt('persona-material',{material:''})
    const material=call.request.messages.filter(m=>m.role==='system'&&typeof m.content==='string'&&m.content.startsWith(prefix)).at(-1)
    if(!material)return
    const data=z.object({version:z.number().int().nonnegative()}).loose().parse(JSON.parse(String(material.content).slice(prefix.length)))
    this.store.db.prepare('INSERT INTO persona_guide_injections VALUES(?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET call_id=excluded.call_id,revision=excluded.revision,time=excluded.time')
      .run(conversation,callId,data.version,Date.now())
    const captured=this.store.db.prepare('SELECT epoch,body FROM chat_participation_requests WHERE call_id=?').get(callId)
    if(captured&&data.version>0)this.store.db.prepare(`INSERT INTO persona_guidance_positions VALUES(?,?,?,?,?)
      ON CONFLICT(conversation) DO UPDATE SET epoch=excluded.epoch,revision=excluded.revision,seq=excluded.seq,time=excluded.time
      WHERE persona_guidance_positions.epoch<>excluded.epoch OR persona_guidance_positions.revision<>excluded.revision`)
      .run(conversation,Number(captured.epoch),data.version,Number(JSON.parse(String(captured.body)).through),Date.now())
  }
  /** Immutable append entry; corrections are readable before new subjective generation completes. */
  projection(conversation: string, now: number, receiptCutoff=Number.MAX_SAFE_INTEGER): { id:string; projection:NativeMessage } | null {
    if(!this.store.settings().personaMemory.enabled)return null
    const state=this.state(this.identities.context(conversation).namespace)
    if(state.format===2){
      const view=this.summaryView(conversation,now),guide=this.currentGuidance(conversation,now)
      const data={format:2,version:guide?.revision??0,watermark:state.revision,facts:view.items,omitted:view.omitted,subjective:guide?.subjective??''}
      return {id:digest(data),projection:{role:'system',content:renderPrompt('persona-material',{material:JSON.stringify(data)})}}
    }
    const facts=this.facts(conversation,now,undefined,receiptCutoff),guide=this.currentGuidance(conversation,now,facts)
    const data={version:guide?.revision??0,watermark:Math.max(0,...facts.items.map(item=>Number(item.revision))),facts:facts.items,omitted:facts.omitted,subjective:guide?.subjective??''}
    return {id:digest(data),projection:{role:'system',content:renderPrompt('persona-material',{material:JSON.stringify(data)})}}
  }
  /** Reserve before dispatch in a task-wide ledger that is never reset by a new run directory. */
  reserveEvaluation(budget: string, call: string, kind: string, maximum = 16): void {
    this.store.transaction(()=>{
      this.store.db.prepare('INSERT OR IGNORE INTO persona_eval_budget VALUES(?,0,?)').run(budget,maximum)
      const row=this.store.db.prepare('SELECT used,maximum FROM persona_eval_budget WHERE id=?').get(budget)!
      if(Number(row.maximum)!==maximum||Number(row.used)>=Math.min(16,maximum))throw new BotError('PERSONA_EVAL_LIMIT','The shared 16-call evaluation limit is exhausted')
      this.store.db.prepare('INSERT INTO persona_eval_calls VALUES(?,?,?,?)').run(call,budget,kind,Date.now())
      this.store.db.prepare('UPDATE persona_eval_budget SET used=used+1 WHERE id=?').run(budget)
    })
  }
  /** Content-free dashboard status; accounting remains in the normal counted-call tables. */
  status() {
    const queue=new PersonaQueue(this.store),now=Date.now()
    return {enabled:this.store.settings().personaMemory.enabled,
      recovery:this.store.db.prepare('SELECT DISTINCT namespace FROM memory_contexts').all().map(row=>({namespace:String(row.namespace),...queue.state(String(row.namespace))})),
      queue:this.store.db.prepare('SELECT namespace,state,count(*) count,min(created_at) oldest FROM persona_submissions GROUP BY namespace,state').all(),
      states:this.store.db.prepare('SELECT namespace,body FROM persona_states').all().map(row=>{const state=personaStateSchema.parse(JSON.parse(String(row.body)));return {namespace:String(row.namespace),revision:state.revision,generation:state.generation,entries:state.format===2?(state.window??[]).length:state.journal.length,consumed:state.consumed,format:state.format??1,longBlocks:state.longTerm?1:0,middleBlocks:(state.middle??[]).length}}),
      requestSizes:this.store.db.prepare('SELECT kind,tokens,bytes FROM persona_request_sizes ORDER BY rowid DESC LIMIT 20').all(),
      pressure:this.store.db.prepare('SELECT conversation,kind,through_seq,due_at,body FROM persona_pressure').all().map(row=>{
        const conversation=String(row.conversation),participation=new ChatParticipation(this.store)
        const skipped=Math.max(queue.discarded(conversation),participation.skipped(conversation,String(row.kind)))
        const anchor=participation.receipts(conversation,Math.max(Number(row.through_seq),skipped)).at(-1)
        return {conversation,kind:String(row.kind),through_seq:Number(row.through_seq),due_at:row.due_at===null?null:Number(row.due_at),
          discardedThrough:skipped,waitingForReply:!anchor,anchor:anchor?.seq??null}
      }),
      slides:this.store.db.prepare(`SELECT conversation,generation,json_extract(body,'$.input.from') first,cutoff,state
        FROM window_refresh_groups ORDER BY created_at DESC LIMIT 20`).all(),
      guidance:this.store.db.prepare('SELECT conversation FROM memory_contexts').all().map(row=>{
        const conversation=String(row.conversation),g=this.guidance(conversation)
        const injection=this.store.db.prepare('SELECT i.revision,i.time,c.state FROM persona_guide_injections i JOIN calls c ON c.id=i.call_id WHERE i.conversation=?').get(conversation)
        const position=this.store.db.prepare('SELECT seq,time FROM persona_guidance_positions WHERE conversation=? AND epoch=? AND revision=?')
          .get(conversation,this.store.contextEpoch(conversation),g?.revision??0)
        const validity=this.guidanceValidity(conversation,now)
        const last=new ChatParticipation(this.store).receipts(conversation).at(-1)
        const lifetime=this.store.settings().personaMemory.coldGuidanceMs
        const knownPosition=this.store.db.prepare('SELECT 1 FROM persona_guidance_positions WHERE conversation=? AND epoch=?')
          .get(conversation,this.store.contextEpoch(conversation))
        const coldReason:'missing'|'invalid'|'age'|'idle'|'window'|null=!g||!position&&!knownPosition?'missing':validity!=='valid'?'invalid':now-Number(position?.time??g.createdAt)>=lifetime?'age'
          :last&&now-last.time>=lifetime&&g.createdAt<last.time+lifetime?'idle'
          :position&&Number(position.seq)<new ChatParticipation(this.store).windowStart(conversation,this.store.messageSequence(conversation))?'window':null
        return {conversation,revision:g?.revision??0,through:g?.through??0,watermark:g?.watermark??0,createdAt:g?.createdAt??null,
          validity,coldReason,originSeq:position?Number(position.seq):null,
          injection:injection?{revision:Number(injection.revision),time:Number(injection.time),state:String(injection.state)}:null}
      }),
      usage:this.store.db.prepare(`SELECT json_extract(m.value,'$.inference.function') purpose,count(*) count,sum(u.input) input,sum(u.output) output,sum(u.cache_hit) cache_hit,sum(u.cache_miss) cache_miss
        FROM call_usage u JOIN meta m ON m.key='role.run.'||u.run_id WHERE json_extract(m.value,'$.inference.function') IN ('shortSummary','personaUpdate','personaGuidance','personaSummary') GROUP BY purpose`).all(),
      jobs:this.store.db.prepare('SELECT kind,state,count(*) count FROM persona_jobs GROUP BY kind,state').all()}
  }
}
