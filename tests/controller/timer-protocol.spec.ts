/** Timer labels remain backend metadata across output protocols, acknowledged delivery and restart. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, SCHEMA_VERSION } from '../../src/store.ts'
import { BehaviorRuntime } from '../../src/behavior.ts'
import { behaviorConfigSchema, defaultBehavior, readBehaviorConfig } from '../../src/behavior-config.ts'
import { timerChoiceSchema } from '../../src/timer-policy.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { deliverChatBatch, chatDeliverySchema } from '../../src/chat-delivery.ts'
import { BotError } from '../../src/config.ts'
import { digest } from '../../src/config.ts'
import { z } from 'zod'
import type { RoleDispatcher } from '../../src/role-dispatcher.ts'

const cleanup:(()=>void|Promise<void>)[]=[]
afterEach(async()=>{for(const f of cleanup.splice(0).reverse())await f()})
function fixture(memory=false){
 const store=new Store(':memory:');cleanup.push(()=>store.close())
 const conversation='internal:companion',metadata=new SqliteMetadata(store.db)
 store.saveSettings({...store.settings(),enabled:true,eventMemory:{...store.settings().eventMemory,enabled:memory}})
 store.db.prepare("INSERT INTO companion_conversations VALUES(?,'internal',?,'main','Test',0,'active')").run(conversation,JSON.stringify({participants:[{id:'owner',external:[]},{id:'bot',external:[]}]}))
 const behavior=new BehaviorRuntime(store,{judge:async()=>{throw new Error('no judgment in protocol test')}},()=>true,()=>{});cleanup.push(()=>behavior.close())
 behavior.incoming(conversation,{type:'private',target:'owner',mention:false})
 return {store,conversation,metadata,behavior}
}
it.each([false,true])('parses timer labels after the complete final reply with event memory=%s',async(memory)=>{
 const f=fixture(memory),choice={interval:'later',motivation:'likely'}
 const runner:Pick<RoleDispatcher,'execute'>={execute:async(_run,options)=>{
   const input=await options.prepare!({model:f.store.settings().chatInference.chat.model,messages:[]})
   expect(JSON.stringify(input.messages)).toContain('nextTimer')
   expect(JSON.stringify(input.messages)).not.toContain('2400000')
   expect(input.messages.filter(m=>typeof m.content==='string' && m.content.includes('motivation 表示'))).toMatchSnapshot('static timer label instruction')
   const reply={brief:'brief',messages:['第一句','第二句']}
   return JSON.stringify({is_main_text:true,reply:{...(memory?{version:'miku-memory-v1',reply,memoryActions:{thaw:[]}}:reply),behaviorActions:{nextTimer:choice}}})
 }}
 const memoryRuntime=memory?new MemoryRuntime(f.store,f.metadata,runner,()=>true):undefined
 if(memoryRuntime)cleanup.push(()=>memoryRuntime.close())
 const generate=createChatGenerator(f.store,f.metadata,new AttachmentStore(f.store,'unused'),runner,8,undefined,memoryRuntime)
 expect(await generate(f.conversation,new AbortController().signal,'reply')).toEqual(['第一句','第二句'])
 expect(f.store.getMeta<{choice:unknown}>('behavior.timer-choice.reply',{choice:null}).choice).toEqual(choice)
 expect(f.store.db.prepare('SELECT count(*) n FROM behavior_opportunities').get()?.n).toBe(0)
 const frozen=f.metadata.read('chat.dispatch.v2.reply')
 expect(frozen).toMatchObject({timerProtocol:1})
})

it.each(['missing','invalid'] as const)('rejects %s labels through bounded output retries without arming',async(kind)=>{
 const f=fixture();const s=f.store.settings();s.chatRetry.offsetsMs=[1,2,3];f.store.saveSettings(s)
 let calls=0
 const generate=createChatGenerator(f.store,f.metadata,new AttachmentStore(f.store,'unused'),{execute:async()=>{calls++;return JSON.stringify({is_main_text:true,reply:{brief:'x',messages:['正文'],...(kind==='invalid'?{behaviorActions:{nextTimer:{interval:'soon',motivation:'always'}}}:{})}})}},8)
 await expect(generate(f.conversation,new AbortController().signal,'invalid')).rejects.toMatchObject({code:kind==='missing'?'CHAT_TIMER_LABELS_REQUIRED':'MODEL_OUTPUT_INVALID'})
 expect(calls).toBe(2)
 expect(f.store.getMeta('behavior.timer-choice.invalid',null)).toBeNull()
 expect(f.store.db.prepare('SELECT count(*) n FROM behavior_opportunities').get()?.n).toBe(0)
})

it.each([false,true])('arms once inside the final acknowledgement transaction; unknown send=%s',async(unknown)=>{
 const f=fixture();f.behavior.stageTimer(f.conversation,'batch',{interval:'soon',motivation:'certain'},f.store.settings().behavior,0,0)
 const body=chatDeliverySchema.parse({ids:['batch'],type:'private',target:'owner',mention:false,version:null,minimumDelayMs:0,maximumDelayMs:0,
  items:['one','two'].map(text=>({text,state:'pending',nextAt:null,messageId:null}))})
 f.store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES('batch',?,'delivering',1,'{}')").run(f.conversation)
 f.store.db.prepare("INSERT INTO chat_deliveries VALUES('batch',?,0,'ready',?)").run(f.conversation,JSON.stringify(body))
 let sends=0
 const work=deliverChatBatch(f.store,{kind:'external',selfId:'bot',owns:()=>true,allowed:()=>true,send:async()=>{
  expect(f.store.db.prepare('SELECT count(*) n FROM behavior_opportunities').get()?.n).toBe(0)
  sends++;if(unknown && sends===2)throw new Error('acknowledgement lost')
  return 'message-'+sends
 }},'batch',new AbortController().signal)
 if(unknown)await expect(work).rejects.toThrow('acknowledgement lost');else await work
 expect(f.store.db.prepare('SELECT count(*) n FROM behavior_opportunities').get()?.n).toBe(unknown?0:1)
 await deliverChatBatch(f.store,{kind:'external',selfId:'bot',owns:()=>true,allowed:()=>true,send:async()=>{throw new BotError('UNEXPECTED_RESEND','No resend expected')}},'batch',new AbortController().signal)
 expect(sends).toBe(2)
})

it('validates shared mappings and reads old frozen configuration without mutating it',()=>{
 const {timerIntervals:_i,timerOffsets:_o,...old}=structuredClone(defaultBehavior)
 const legacy={...old,scenes:Object.fromEntries(Object.entries(old.scenes).map(([key,v])=>[key,{...v,timerMs:1234,timerMaximumMs:9999,timerMultiplier:2,coldMs:20}]))}
 const original=JSON.stringify(legacy),converted=readBehaviorConfig(legacy)
 expect(converted.timerIntervals).toEqual(defaultBehavior.timerIntervals);expect(JSON.stringify(legacy)).toBe(original)
 expect(behaviorConfigSchema.safeParse(legacy).success).toBe(false)
 expect(behaviorConfigSchema.safeParse({...defaultBehavior,timerOffsets:{...defaultBehavior.timerOffsets,likely:defaultBehavior.timerOffsets.certain}}).success).toBe(false)
 expect(behaviorConfigSchema.safeParse({...defaultBehavior,timerIntervals:{...defaultBehavior.timerIntervals,soonMs:.5}}).success).toBe(false)
 expect(timerChoiceSchema.safeParse({interval:20,motivation:'certain'}).success).toBe(false)
 expect(timerChoiceSchema.safeParse({interval:'soon',motivation:'certain',purpose:'say hello'}).success).toBe(false)
})

it('resumes an unversioned frozen reply using its original binding and no new label requirement',async()=>{
 const f=fixture();await f.behavior.close()
 const abort=new AbortController(),first=createChatGenerator(f.store,f.metadata,new AttachmentStore(f.store,'unused'),{execute:async(_run,options)=>{
  await options.prepare!({model:f.store.settings().chatInference.chat.model,messages:[]})
  abort.abort(new Error('simulated shutdown'));throw abort.signal.reason
 }},8)
 await expect(first(f.conversation,abort.signal,'old')).rejects.toThrow('simulated shutdown')
 const existing=z.object({settings:z.object({behavior:z.unknown()}).loose()}).loose().parse(f.metadata.read('chat.dispatch.v2.old'))
 const {timerIntervals:_i,timerOffsets:_o,...old}=f.store.settings().behavior
 existing.settings.behavior={...old,scenes:Object.fromEntries(Object.entries(old.scenes).map(([key,v])=>[key,{...v,timerMs:1800000,timerMaximumMs:14400000,timerMultiplier:2,coldMs:1200000}]))}
 f.metadata.write('chat.dispatch.v2.old',existing)
 // Reproduce the digest written by the old controller; readers must not hash migrated settings.
 f.store.db.prepare("UPDATE chat_jobs SET body=json_set(body,'$.inputHash',?) WHERE id='old:reply'").run(digest({dispatchId:'old',frozen:existing}))
 const runtime=new BehaviorRuntime(f.store,{judge:async()=>{throw new Error('no rejudgment')}},()=>true,()=>{});cleanup.push(()=>runtime.close())
 const resumed=createChatGenerator(f.store,f.metadata,new AttachmentStore(f.store,'unused'),{execute:async()=>JSON.stringify({is_main_text:true,reply:{brief:'old',messages:['原协议完成']}})},8)
 expect(await resumed(f.conversation,new AbortController().signal,'old')).toEqual(['原协议完成'])
 runtime.delivered(f.conversation,'old')
 expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(0)
})

it('migrates schema 23 timers once, preserves started work, plans and sleep, and restores new deadlines',async()=>{
 const root=mkdtempSync(join(tmpdir(),'timer-migration-'));cleanup.push(()=>rmSync(root,{recursive:true,force:true}))
 const path=join(root,'db.sqlite'),source=new Store(path),conversation='internal:companion'
 source.db.prepare("INSERT INTO companion_conversations VALUES(?,'internal','{}','main','Test',0,'active')").run(conversation)
 const settings=source.settings(),{timerIntervals:_i,timerOffsets:_o,...old}=settings.behavior
 source.setMeta('settings',{...settings,behavior:{...old,scenes:Object.fromEntries(Object.entries(old.scenes).map(([key,v])=>[key,{...v,timerMs:1800000,timerMaximumMs:14400000,timerMultiplier:2,coldMs:1200000}]))}})
 source.setMeta('behavior.sleep.main',{state:'sleeping',day:'saved',wakeAt:123,until:0,lastExchange:0,greeted:'saved'})
 source.setMeta('behavior.cycle.'+conversation,{conversation,last:0,next:99,attempts:3,used:1,reserved:1,scene:'owner_private',epoch:0,route:{target:'owner',type:'private',mention:false}})
 for(const [id,kind] of [['old','timer'],['started','timer'],['existing-plan','plan']])source.db.prepare("INSERT INTO behavior_opportunities VALUES(?,?,?,?,'pending',100,0,'{}')").run(id!,conversation,conversation,kind!)
 source.db.prepare("INSERT INTO behavior_decisions VALUES('behavior:started',?,0,1,?)").run(conversation,JSON.stringify({accepted:true,state:'completed'}))
 source.db.exec('PRAGMA user_version=23');source.close()
 const store=new Store(path);cleanup.push(()=>store.close())
 expect(store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
 expect(store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='old'").get()?.state).toBe('cancelled')
 expect(store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='started'").get()?.state).toBe('pending')
 expect(store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='existing-plan'").get()?.state).toBe('pending')
 expect(store.getMeta('behavior.sleep.main',null)).toMatchObject({day:'saved',wakeAt:123})
 expect(store.getMeta('behavior.cycle.'+conversation,{})).not.toHaveProperty('next')
 expect(store.getMeta('migration.behavior.fixed-timers',null)).toMatchObject({behavior:{scenes:{owner_private:{timerMs:1800000}}}})
 const runtime=new BehaviorRuntime(store,{judge:async()=>{throw new Error('not called')}},()=>true,()=>{},()=>10000)
 runtime.incoming(conversation,{target:'owner',type:'private',mention:false})
 runtime.stageTimer(conversation,'new',{interval:'soon',motivation:'certain'},store.settings().behavior,store.settingsRevision(),0)
 runtime.delivered(conversation,'new');await runtime.close()
 const inspector=new DatabaseSync(path,{readOnly:true});expect(inspector.prepare("SELECT due FROM behavior_opportunities WHERE id='timer:new'").get()?.due).toBe(1210000);inspector.close()
 const second=new Store(path,5000,false);expect(second.db.prepare("SELECT due FROM behavior_opportunities WHERE id='timer:new'").get()?.due).toBe(1210000);second.close()
})
