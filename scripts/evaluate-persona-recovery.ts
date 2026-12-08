/** Explicit, fixed <=24-call recovery probe. No adapters, JSON mode, repair or implicit rerun. */
import assert from 'node:assert/strict'
import { readFileSync,writeFileSync,mkdirSync,lstatSync } from 'node:fs'
import { resolve,join,dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { SCHEMA_VERSION,Store,type ConversationMessage } from '../src/store.ts'
import { SqliteMetadata } from '../src/metadata.ts'
import { ApiChannels,apiChannelStateSchema } from '../src/api-channels.ts'
import { ChannelAvailability } from '../src/channel-runtime.ts'
import { ModelScheduler } from '../src/scheduler.ts'
import { CountedInference } from '../src/counted-inference.ts'
import { AgentRunner } from '../src/agent-runner.ts'
import { RoleRun } from '../src/run-owner.ts'
import { RoleDispatcher } from '../src/role-dispatcher.ts'
import { ToolCoordinator } from '../src/tool-coordinator.ts'
import { ToolBatchOwner } from '../src/tool-batches.ts'
import { PersonaRuntime,personaShortSchema,personaUpdateSchema,personaGuideSchema } from '../src/persona-runtime.ts'
import { submitPersonaSummary } from '../src/persona-memory.ts'
import { settingsSchema,BotError,digest } from '../src/config.ts'
import { captureInference } from '../src/inference.ts'
import { renderPrompt } from '../src/functional-prompts.ts'
import { createChatGenerator } from '../src/chat-agent.ts'
import { AttachmentStore } from '../src/attachments.ts'
import { toolsFor } from '../src/tool-registry.ts'
import { windowRefreshFor } from '../src/window-refresh.ts'
import { startupConfigSchema } from '../src/startup.ts'
import type { NativeMessage } from '../src/conversation-context.ts'

if(SCHEMA_VERSION>=34)throw new Error('Historical evaluation is sealed. Use evaluate-persona-summaries.ts for the bounded summary-format validation.')
const args=process.argv.slice(2),option=(name:string)=>args[args.indexOf(name)+1]
if(!args.includes('--live'))throw new Error('Explicit --live required: this experiment permits at most 24 total calls')
const config=startupConfigSchema.parse(JSON.parse(readFileSync(resolve(z.string().parse(option('--config'))),'utf8')))
const source=resolve(import.meta.dirname,'..'),common=execFileSync('git',['rev-parse','--git-common-dir'],{cwd:source,encoding:'utf8'}).trim()
const privateRoot=join(dirname(resolve(source,common)),'.generated','persona-recovery-evaluation-20261105')
mkdirSync(privateRoot,{recursive:true})
for(let path=privateRoot;;){if(lstatSync(path).isSymbolicLink())throw new Error('Linked evidence paths are not admitted');const parent=dirname(path);if(path===parent)break;path=parent}
const budget=new DatabaseSync(join(privateRoot,'budget.sqlite'))
budget.exec('CREATE TABLE IF NOT EXISTS budget(id TEXT PRIMARY KEY,used INTEGER NOT NULL,maximum INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY,label TEXT NOT NULL,time INTEGER NOT NULL,request_hash TEXT NOT NULL);')
const budgetId='persona-recovery-20261105',maximum=24
budget.prepare('INSERT OR IGNORE INTO budget VALUES(?,0,?)').run(budgetId,maximum)
const used=()=>Number(budget.prepare('SELECT used FROM budget WHERE id=?').get(budgetId)!.used)
if(used()>0&&!args.includes('--remaining'))throw new Error('An existing experiment cannot be rerun implicitly; inspect it and explicitly use only its remaining budget')
const runId=randomUUID(),output=join(privateRoot,runId);mkdirSync(output)
const production=new DatabaseSync(config.application.database,{readOnly:true})
let settings:z.infer<typeof settingsSchema>,channelsState:z.infer<typeof apiChannelStateSchema>
try{
 settings=settingsSchema.parse(JSON.parse(String(production.prepare("SELECT value FROM meta WHERE key='settings'").get()!.value)))
 channelsState=apiChannelStateSchema.parse(JSON.parse(String(production.prepare("SELECT value FROM meta WHERE key='role.api-channels'").get()!.value)))
}finally{production.close()}
const gatewayKey=readFileSync(config.credentials.gateway,'utf8').trim()
const fingerprint=digest(readFileSync(join(source,'src/persona-runtime.ts'),'utf8'))
const oldSource=execFileSync('git',['show','dfa13d42f69c2358a38ccc389b41fb4d5eb336ed:src/functional-prompts.ts'],{cwd:source,encoding:'utf8'})
const oldTemplates=new Map<string,string>()
for(const line of oldSource.split('\n')){const found=/^\s+"(persona-[^"]+)": (\{.*\}),?\s*$/.exec(line);if(found)oldTemplates.set(found[1]!,z.object({template:z.string()}).loose().parse(JSON.parse(found[2]!)).template)}
function oldPrompt(id:string,values:Record<string,unknown>){return oldTemplates.get(id)!.replace(/\{\{([^{}]+)\}\}/g,(_match,key:string)=>String(values[key]))}
let label='',serial=0
const measurements:{label:string;valid:boolean;error:string|null;calls:number}[]=[],chains:unknown[]=[]
function save(){writeFileSync(join(output,'summary.json'),JSON.stringify({runId,used:used(),maximum,measurements,chains,productionMutated:false,platformMessages:0,extraJsonMode:false,modelRepair:false},null,2))}
function reserve(body:unknown){
 budget.exec('BEGIN IMMEDIATE')
 try{
  const current=budget.prepare('SELECT used,maximum FROM budget WHERE id=?').get(budgetId)!
  if(Number(current.maximum)!==maximum||Number(current.used)>=maximum)throw new BotError('PERSONA_EVAL_LIMIT','The fixed 24-call recovery budget is exhausted')
  budget.prepare('INSERT INTO calls VALUES(?,?,?,?)').run(randomUUID(),label,Date.now(),digest(body))
  budget.prepare('UPDATE budget SET used=used+1 WHERE id=?').run(budgetId);budget.exec('COMMIT')
 }catch(error){budget.exec('ROLLBACK');throw error}
}
const active=new Set<ReturnType<typeof fixture>>()
function fixture(name:string,group=false){
 const store=new Store(join(output,`${serial++}-${name}.sqlite`)),metadata=new SqliteMetadata(store.db)
 const chosen=settingsSchema.parse({...settings,enabled:true,chatRequestBudget:1,
  eventMemory:{...settings.eventMemory,enabled:false},personMemory:{...settings.personMemory,enabled:false},quoteContext:{...settings.quoteContext,enabled:false},
  personaMemory:{...settings.personaMemory,enabled:true,batchWaitMs:0}})
 store.saveSettings(chosen);store.setMeta('role.local-runtime',fingerprint);store.setMeta('role.api-channels',channelsState)
 const channels=new ApiChannels(metadata,config.application.gateway,{baseURL:config.application.gateway.gatewayURL,apiKey:gatewayKey,models:[chosen.chatInference.chat.model]})
 const configured=[...new Set(Object.values(captureInference(store)).map(x=>x.model))]
 const availability=new ChannelAvailability(metadata,channels,configured,config.application.availability)
 const scheduler=new ModelScheduler(availability)
 const inference=new CountedInference(scheduler,{...config.application.gateway,apiKey:gatewayKey},{route:reference=>channels.route(reference),validateRequest:body=>channels.validateRequest(body),complete:async(body,signal)=>{reserve(body);return channels.complete(body,signal)}})
 const runner=()=>new AgentRunner(metadata,inference,{...config.application.agent,runtimeVersion:fingerprint})
 const dispatcher=new RoleDispatcher(availability,runner(),runner()),conversation=group?`qq:group:eval-${name}`:`internal:debug:eval-${name}`,namespace=`debug:eval-${name}`
 let persona=new PersonaRuntime(store,metadata,dispatcher,()=>true)
 persona.memory.identities.register({conversation,namespace,platform:group?'qq':'internal',kind:group?'group':'private',peer:group?'group':'alice',adapter:'internal'})
 persona.memory.identities.observe(namespace,group?'qq':'internal','alice')
 if(!group)persona.memory.identities.owner(namespace,'internal','alice')
 persona.bootstrap()
 const f={store,metadata,dispatcher,conversation,namespace,get persona(){return persona},set persona(value:PersonaRuntime){persona=value},
  append(text:string,sender='alice',direction:'in'|'out'='in'){
   const message:ConversationMessage={id:randomUUID(),conversation,selfId:'bot',sender:direction==='out'?'bot':sender,name:sender,time:Date.now(),direction,segments:[{type:'text',data:{text}}]}
   store.append(message);return store.messageSequence(conversation)
  },
  async close(){await persona.close();await windowRefreshFor(store)?.close();await dispatcher.close();await toolsFor(store).close();scheduler.close();store.close();active.delete(f)}
 }
 active.add(f);return f
}
type Fixture=ReturnType<typeof fixture>
async function step(name:string,work:()=>Promise<void>,required=true){
 label=name;const before=used()
 try{await work();measurements.push({label:name,valid:true,error:null,calls:used()-before});process.stdout.write(JSON.stringify({label:name,valid:true,used:used()})+'\n')}
 catch(error){const code=error instanceof BotError?error.code:error instanceof z.ZodError?'INVALID_SCHEMA':error instanceof SyntaxError?'INVALID_JSON':error instanceof assert.AssertionError?'ASSERTION_FAILED':'EVALUATION_FAILED'
  measurements.push({label:name,valid:false,error:code,calls:used()-before});process.stdout.write(JSON.stringify({label:name,valid:false,error:code,used:used()})+'\n');if(required)throw error
 }finally{save()}
}
function seed(f:Fixture){
 const message=String(f.store.db.prepare('SELECT id FROM messages WHERE conversation=? ORDER BY seq LIMIT 1').get(f.conversation)!.id)
 const subject={kind:'account' as const,platform:f.conversation.startsWith('qq:')?'qq':'internal',account:'alice'}
 return submitPersonaSummary(f.store,{conversation:f.conversation,kind:'short',origin:'local-fixture',revision:1,from:1,through:f.store.messageSequence(f.conversation),text:'用户改为周六看演出',ownerOnly:false,
  sources:[{conversation:f.conversation,message}],candidates:[{channel:'facts',value:{subject,kind:'commitment',content:'用户改为周六看演出',epistemic:'confirmed',status:'active',occurredAt:Date.now(),sources:[{conversation:f.conversation,message}],sharing:'source'}}]})!
}
async function pure(f:Fixture,messages:NativeMessage[],kind:'short'|'integrate'|'guidance'){
 const selection=captureInference(f.store)[kind==='short'?'shortSummary':kind==='integrate'?'personaUpdate':'personaGuidance']
 const owner=RoleRun.queuedChat(f.store,1,f.conversation,undefined,selection)
 const tools=new ToolCoordinator(f.metadata,new ToolBatchOwner(f.metadata,1,'ordered'),owner.snapshot.id,[])
 return z.string().parse(await f.dispatcher.execute(owner,{coordinator:tools,queuedChat:true,prepare:body=>({...body,messages})},{prompt:renderPrompt('persona-task'),text:renderPrompt('persona-task'),images:true},new AbortController().signal))
}
async function pairs(){
 for(const scenario of ['group-short','self-short','integrate','guidance'] as const){
  const kind=scenario.includes('short')?'short':scenario==='integrate'?'integrate':'guidance',f=fixture(`pair-${scenario}`,scenario==='group-short')
  f.append('我之前说周五，纠正一下，改为周六去看演出。');f.append('好，我记得是周六。','bot','out')
  let captured:NativeMessage[]=[]
  await f.persona.close()
  f.persona=new PersonaRuntime(f.store,f.metadata,f.dispatcher,()=>true,async(task,messages)=>{
   captured=messages
   if(task==='short')return '{"items":[]}'
   if(task==='integrate')return '{"take":[]}'
   return '{"subjective":"温和回应"}'
  })
  const through=f.store.messageSequence(f.conversation)
  if(kind==='short')await f.persona.summarize(f.conversation,through,Date.now())
  else if(kind==='integrate'){seed(f);await f.persona.integrate(f.namespace,f.persona.memory.pending(f.namespace,16),Date.now())}
  else{const submission=seed(f),candidate=f.persona.memory.submission(submission).candidates[0]!
   const item=f.persona.memory.continuity.commit(f.namespace,'fixture-seed',[{revision:0,value:candidate.value}],Date.now())[0]!
   f.store.db.prepare('INSERT INTO persona_links VALUES(?,?,0,\'facts\')').run(item.id,submission)
   f.store.db.prepare("UPDATE persona_submissions SET state='consumed' WHERE id=?").run(submission)
   await f.persona.guide(f.conversation,through,Date.now())
  }
  const current=captured.slice(),schema=kind==='short'?personaShortSchema:kind==='integrate'?personaUpdateSchema:personaGuideSchema
  const legacy=current.slice(0,-1)
  if(kind==='short'){
   const records=f.store.db.prepare('SELECT seq,body FROM messages WHERE conversation=? ORDER BY seq').all(f.conversation).map(row=>{const m=JSON.parse(String(row.body));return {seq:row.seq,id:m.id,platform:f.persona.memory.identities.context(f.conversation).platform,account:m.sender,direction:m.direction}})
   legacy.push({role:'system',content:oldPrompt('persona-short',{after:0,through,records:JSON.stringify(records),schema:JSON.stringify(z.toJSONSchema(schema))})})
  }else if(kind==='integrate'){
   legacy[1]={role:'system',content:oldPrompt('persona-admin-core',{presets:JSON.stringify(settings.chatPresets)})}
   legacy.push({role:'system',content:oldPrompt('persona-integrate',{current:'[]',schema:JSON.stringify(z.toJSONSchema(schema))})})
  }else legacy.push({role:'system',content:oldPrompt('persona-guide',{facts:JSON.stringify(f.persona.memory.facts(f.conversation,Date.now())),legacy:'[]',peer:JSON.stringify({platform:'internal',account:'alice'}),schema:JSON.stringify(z.toJSONSchema(schema))})})
  await step(`pair:${scenario}:old`,async()=>{schema.parse(JSON.parse(await pure(f,legacy,kind)))},false)
  await step(`pair:${scenario}:new`,async()=>{schema.parse(JSON.parse(await pure(f,current,kind)))},false)
  await f.close()
 }
}
async function chat(f:Fixture,name:string){
 await step(name,async()=>{
  const generate=createChatGenerator(f.store,f.metadata,new AttachmentStore(f.store,join(output,'attachments')),f.dispatcher,1,()=>true)
  const result=await generate(f.conversation,new AbortController().signal,randomUUID())
  writeFileSync(join(output,`${name.replaceAll(':','-')}.private.json`),JSON.stringify(result,null,2))
  const status=f.persona.memory.status().guidance.find(g=>g.conversation===f.conversation)!
  assert.equal(status.injection?.revision,f.persona.memory.guidance(f.conversation)?.revision)
  assert.equal(status.injection?.state,'completed')
  assert.ok(f.persona.memory.currentGuidance(f.conversation,Date.now())?.subjective.trim())
 })
}
async function chain(group:boolean){
 const f=fixture(group?'chain-group':'chain-private',group)
 // Fail one retained request locally, then use new messages only; no provider call is hidden here.
 f.append('这是一条将在故障清理中跳过的旧消息。')
 await f.persona.close();f.persona=new PersonaRuntime(f.store,f.metadata,f.dispatcher,()=>true,async()=>'{invalid-json')
 await assert.rejects(f.persona.summarize(f.conversation,f.store.messageSequence(f.conversation),Date.now()))
 assert.equal(f.persona.queue.state(f.namespace).generation,1)
 await f.persona.close();f.persona=new PersonaRuntime(f.store,f.metadata,f.dispatcher,()=>true)
 f.append(group?'我改主意了，周六看演出，喜欢轻松聊音乐。你可以温柔简短地回应吗？':'我希望你聊天温柔、简短一点，今天想聊音乐。你会怎么回应我？')
 if(group)f.append('我更喜欢咖啡。','bob')
 const through=f.store.messageSequence(f.conversation),tag=group?'group':'private'
 await step(`chain:${tag}:short`,async()=>{await f.persona.summarize(f.conversation,through,Date.now());assert.ok(f.persona.memory.pending(f.namespace,16)[0]?.candidates.length)})
 await step(`chain:${tag}:integrate`,async()=>{await f.persona.integrate(f.namespace,f.persona.memory.pending(f.namespace,16),Date.now());assert.ok(f.persona.memory.facts(f.conversation,Date.now()).items.length)})
 await step(`chain:${tag}:guidance`,async()=>{await f.persona.guide(f.conversation,through,Date.now());assert.ok(f.persona.memory.guidance(f.conversation)?.subjective.trim())})
 await chat(f,`chain:${tag}:chat`)
 if(group){
  const original=Date.now,now=original(),guide=f.persona.memory.guidance(f.conversation)!
  try{Date.now=()=>now+259200001
   // Local clock advancement expires short-lived topics/episodes. A fixture-only withdrawal
   // ensures invalidation even if this model elected to retain only durable commitments.
   const item=f.persona.memory.continuity.get(String(f.persona.memory.facts(f.conversation,now).items[0]!.id))!
   f.persona.memory.continuity.commit(f.namespace,'fixture-withdrawal-after-expiry',[{id:item.id,revision:item.revision,value:{...item.value,status:'withdrawn'}}],Date.now())
   await step('refresh:expiry:guidance',async()=>{f.persona.tick(Date.now());await f.persona.settled();assert.equal(f.persona.memory.guidance(f.conversation)!.revision,guide.revision+1)})
   await chat(f,'refresh:expiry:chat')
  }finally{Date.now=original}
 }else{
  await f.persona.close();f.persona=new PersonaRuntime(f.store,f.metadata,f.dispatcher,()=>true)
  const item=f.persona.memory.continuity.get(String(f.persona.memory.facts(f.conversation,Date.now()).items[0]!.id))!
  f.persona.memory.continuity.commit(f.namespace,'fixture-withdrawal',[{id:item.id,revision:item.revision,value:{...item.value,status:'withdrawn'}}],Date.now())
  await step('refresh:restart:guidance',async()=>{f.persona.tick(Date.now());await f.persona.settled();assert.ok(f.persona.memory.guidance(f.conversation)!.revision>=2)})
  await chat(f,'refresh:restart:chat')
 }
 chains.push({scenario:tag,recovered:true,guideRevision:f.persona.memory.guidance(f.conversation)?.revision,injection:f.persona.memory.status().guidance.find(g=>g.conversation===f.conversation)?.injection})
 save();await f.close()
}
let success=false
try{
 if(!args.includes('--chains-only'))await pairs()
 await chain(true);await chain(false)
 const structured=measurements.filter(m=>!m.label.endsWith(':old')&&!m.label.endsWith(':chat'))
 assert.ok(structured.filter(m=>m.valid).length/structured.length>=.9)
 success=true
}finally{
 for(const f of active)await f.close()
 save();writeFileSync(join(output,'outcome.json'),JSON.stringify({success,used:used(),maximum,firstAttemptStructured:measurements.filter(m=>!m.label.endsWith(':old')&&!m.label.endsWith(':chat'))},null,2));budget.close()
 process.stdout.write(JSON.stringify({success,output,maximum})+'\n')
}
