/** Opt-in, task-wide <=16-call probe. Real records and complete evidence stay private. */
import { readFile,writeFile,mkdir,lstat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { resolve,join,dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID,createHash } from 'node:crypto'
import { z } from 'zod'
import { SCHEMA_VERSION,Store,type ConversationMessage } from '../src/store.ts'
import { SqliteMetadata } from '../src/metadata.ts'
import { PersonaRuntime,personaShortSchema,personaUpdateSchema,personaGuideSchema } from '../src/persona-runtime.ts'
import { PersonaMemory } from '../src/persona-memory.ts'
import { ModelAvailability } from '../src/model-state.ts'
import { ModelScheduler } from '../src/scheduler.ts'
import { CountedInference,type ModelLease } from '../src/counted-inference.ts'
import { GatewayClient } from '../src/gateway-client.ts'
import { normalizeUsage,type TokenUsage } from '../src/model-usage.ts'
import { renderPrompt } from '../src/functional-prompts.ts'
import { projectConversationHistory,type NativeMessage } from '../src/conversation-context.ts'
import { conversationMessageSchema } from '../src/window-entries.ts'
import { prepareChatWindow } from '../src/chat-window.ts'
import { activeChatPreset,chatPresetLayers } from '../src/chat-presets.ts'
import { pressureDeadline } from '../src/persona-config.ts'

if(SCHEMA_VERSION>=34)throw new Error('Historical evaluation is sealed. Use evaluate-persona-summaries.ts for the bounded summary-format validation.')
const args=process.argv.slice(2),option=(name:string)=>args[args.indexOf(name)+1]
if(!args.includes('--live'))throw new Error('Explicit --live is required; this task permits at most 16 total model calls')
const config=z.object({application:z.object({database:z.string()}).loose()}).loose().parse(JSON.parse(await readFile(resolve(z.string().parse(option('--config'))),'utf8')))
const sourceRoot=resolve(import.meta.dirname,'..'),common=execFileSync('git',['rev-parse','--git-common-dir'],{cwd:sourceRoot,encoding:'utf8'}).trim()
const workspace=dirname(resolve(sourceRoot,common)),privateRoot=join(workspace,'.generated','persona-agent-evaluation')
await mkdir(privateRoot,{recursive:true})
for(let dir=privateRoot;;){if((await lstat(dir)).isSymbolicLink())throw new Error('Linked private evidence paths are not admitted');const parent=dirname(dir);if(parent===dir)break;dir=parent}
const budgetStore=new Store(join(privateRoot,'task-budget.sqlite')),budget=new PersonaMemory(budgetStore)
const budgetId='persona-agent-third-route-2026-11-03'
const used=Number(budgetStore.db.prepare('SELECT used FROM persona_eval_budget WHERE id=?').get(budgetId)?.used??0)
const resume=args.includes('--resume-known-guidance')
if(used>0&&!resume){budgetStore.close();throw new Error(`This task already reserved ${used} calls. Inspect existing evidence; the script will not reset or automatically rerun it.`)}
if(resume&&used!==9)throw new Error('Only the audited 9-call received-guidance stop admits this recovery')
const runId=resume?z.uuid().parse(option('--run')):randomUUID(),output=join(privateRoot,runId)
if(!resume)await mkdir(output)
else if((await lstat(output)).isSymbolicLink())throw new Error('Linked recovery output is not admitted')
const priorSummary=resume?z.object({status:z.literal('failed'),calls:z.literal(9),issues:z.array(z.object({code:z.string()}).loose())}).loose().parse(JSON.parse(await readFile(join(output,'summary.json'),'utf8'))):null
if(priorSummary&&!priorSummary.issues.some(issue=>issue.code.includes('unrecognized_keys')))throw new Error('Recovery requires the inspected known guidance-envelope failure')
const production=new DatabaseSync(config.application.database,{readOnly:true})
let endpoint='',credential=''
const real:Record<string,ConversationMessage[]>={},oldSummaries:string[]=[],timings:{conversation:string;time:number}[]=[]
try{
  const row=production.prepare('SELECT value FROM meta WHERE key=?').get('role.api-channels')
  const channels=z.object({channels:z.array(z.object({enabled:z.boolean(),deleted:z.boolean(),baseURL:z.string(),apiKey:z.string(),selectedModels:z.array(z.string())}).loose())}).parse(JSON.parse(String(row?.value)))
  const channel=channels.channels.find(c=>c.enabled&&!c.deleted&&new URL(c.baseURL).hostname==='api.deepseek.com'&&c.selectedModels.includes('deepseek-flash'))
  if(!channel)throw new Error('An existing official DeepSeek Flash credential is required')
  endpoint=channel.baseURL;credential=channel.apiKey
  const contexts=production.prepare("SELECT c.conversation,c.kind,coalesce(p.owner,0) owner FROM memory_contexts c LEFT JOIN memory_accounts a ON a.namespace=c.namespace AND a.platform=c.platform AND a.account=c.peer LEFT JOIN memory_people p ON p.id=a.person WHERE c.namespace='main'").all()
  for(const [target,context] of [['a',contexts.find(c=>c.kind==='private'&&c.owner)||contexts.find(c=>c.kind==='private')],['g',contexts.find(c=>c.kind==='group')]] as const){
    if(!context)throw new Error('A real private and group conversation are required for bounded replay')
    real[target]=production.prepare('SELECT body FROM (SELECT seq,body FROM messages WHERE conversation=? ORDER BY seq DESC LIMIT 256) ORDER BY seq').all(String(context.conversation))
      .map(row=>conversationMessageSchema.parse(JSON.parse(String(row.body)))).filter(m=>!m.segments.some(s=>s.type==='system'))
  }
  for(const row of production.prepare('SELECT body FROM chat_memory').all())oldSummaries.push(String(row.body))
  const formal=new Set(contexts.map(c=>String(c.conversation)))
  for(const row of production.prepare("SELECT conversation,json_extract(body,'$.time') time FROM messages ORDER BY seq DESC LIMIT 6000").all())
    if(formal.has(String(row.conversation)))timings.push({conversation:String(row.conversation),time:Number(row.time)})
}finally{production.close()}

const store=new Store(join(output,'controller.sqlite')),metadata=new SqliteMetadata(store.db),model='deepseek-flash'
store.saveSettings({...store.settings(),enabled:true,chatInference:{...store.settings().chatInference,chat:{model,reasoning:{mode:'custom',value:'low'}}},
  personaMemory:{...store.settings().personaMemory,enabled:true,batchWaitMs:0}})
const availability=new ModelAvailability(metadata,[model],{quotaCooldownMs:1000,listingRefreshMs:1000,missingRefreshMs:1000,gatewayCooldownMs:1000})
const scheduler=new ModelScheduler(availability),transport={gatewayURL:endpoint,apiKey:credential,timeoutMs:180000,maxRequestBytes:4194304,maxResponseBytes:1048576}
const inference=new CountedInference(scheduler,transport,new GatewayClient(transport)),lifetime=new AbortController()
process.once('SIGINT',()=>lifetime.abort())
const measurements:{kind:string;startedAt:string;ms:number;usage:TokenUsage;costOffPeakUsd:number|null;costPeakUsd:number|null;success:boolean}[]=resume?JSON.parse(await readFile(join(output,'measurements.json'),'utf8')):[]
const replies:{conversation:string;raw:string}[]=resume?JSON.parse(await readFile(join(output,'replies.private.json'),'utf8')):[],issues:{kind:string;code:string}[]=[]
const price=(u:TokenUsage,multiplier:number)=>u.cacheHit===null||u.cacheMiss===null||u.output===null?null:(u.cacheHit*.003+u.cacheMiss*.15+u.output*.6)/1e6*multiplier
let repairUsed=resume,peakReserved=measurements.reduce((sum,m)=>sum+(m.costPeakUsd??0),0)
const replySchema=z.object({brief:z.string(),messages:z.array(z.string()).min(1)}).strict()
const call=async(kind:string,messages:NativeMessage[],authorize:()=>void=()=>{}):Promise<string>=>{
  const wire=[{role:'system' as const,content:renderPrompt('persona-eval-scope',{run:runId})},...messages]
  const tokenBound=kind==='integrate'||kind==='short'||kind==='compact'?4096:2048
  const reserveBound=(Buffer.byteLength(JSON.stringify(wire))*.3+tokenBound*1.2)/1e6
  if(peakReserved+reserveBound>1)throw new Error('The conservative USD 1 task cost bound is exhausted')
  const start=Date.now(),serial=randomUUID();let callId='',received:unknown,success=false
  const purpose=kind==='chat'?'chat':kind==='short'?'shortSummary':kind==='integrate'?'personaUpdate':kind==='guidance'?'personaGuidance':kind==='local'?'recentSummary':'personaSummary'
  const evidence:Record<string,unknown>={engine:'miku',inference:{function:purpose},runId:serial,kind}
  const lease:ModelLease={model,priority:kind==='chat'?'chat':'background',tools:[],structuredFinal:false,authorize:()=>{lifetime.signal.throwIfAborted();authorize()},
    reserve:()=>{budget.reserveEvaluation(budgetId,serial,kind);peakReserved+=reserveBound;callId=store.reserveCall('chat');store.setMeta(`role.run.${serial}`,{inference:{function:purpose}})},
    prepare:body=>body,validateCalls:()=>{throw new Error('No external effects are admitted')},record:(stage,value)=>{
      evidence[stage]=value;if(stage==='received')received=value
      if(callId)store.finishCall(callId,stage==='response'?'completed':stage==='failed'?'failed':'started',evidence)
    }}
  try{
    const result=await inference.complete(lease,{model,messages:wire,reasoning_effort:'low',max_tokens:tokenBound,
      ...(['local','compact'].includes(kind)?{}:{response_format:{type:'json_object'}})},lifetime.signal)
    success=true
    return z.string().parse(result.response.choices[0]!.message.content)
  }finally{
    const usage=normalizeUsage(z.object({usage:z.unknown().optional()}).loose().safeParse(received).data?.usage)
    measurements.push({kind,startedAt:new Date(start).toISOString(),ms:Date.now()-start,usage,costOffPeakUsd:price(usage,1),costPeakUsd:price(usage,2),success})
    await writeFile(join(output,'measurements.json'),JSON.stringify(measurements,null,2))
    process.stdout.write(JSON.stringify({kind,used:budgetStore.db.prepare('SELECT used FROM persona_eval_budget WHERE id=?').get(budgetId)?.used,success,ms:Date.now()-start})+'\n')
  }
}
const validatedCall=async(kind:string,messages:NativeMessage[],authorize:()=>void)=>{
  let raw=await call(kind,messages,authorize)
  const schema=kind==='short'?personaShortSchema:kind==='integrate'?personaUpdateSchema:kind==='guidance'?personaGuideSchema:kind==='chat'?replySchema:null
  if(schema){let valid=false;try{valid=schema.safeParse(JSON.parse(raw)).success}catch{ /* Complete received response; one task-wide repair is allowed. */ }
    if(!valid&&!repairUsed){repairUsed=true;raw=await call(kind,[...messages,{role:'assistant',content:raw},{role:'system',content:renderPrompt('persona-eval-repair',{schema:JSON.stringify(z.toJSONSchema(schema))})}],authorize)}
    schema.parse(JSON.parse(raw))
  }
  return raw
}
const persona=new PersonaRuntime(store,metadata,{execute:async()=>{throw new Error('Only the counted bounded test transport is admitted')}},()=>true,validatedCall)
const identities=persona.memory.identities
if(!resume){
for(const [conversation,kind,peer] of [['a','private','master'],['b','private','master'],['g','group','group']] as const){
  const platform=conversation==='b'?'internal':'replay-qq'
  identities.register({conversation,namespace:'main',platform,kind,peer,adapter:'internal'});identities.observe('main',platform,peer)
}
identities.owner('main','internal','master');identities.owner('main','replay-qq','master')
for(const target of ['a','g']){
  for(const [index,original] of real[target]!.slice(-192).entries()){
    const message=conversationMessageSchema.parse({...original,id:`seed-${target}-${index}`,conversation:target,
      sender:target==='a'&&original.direction==='in'?'master':original.sender,
      source:original.source??{adapter:'recorded-replay',conversation:original.conversation,message:original.id,participant:original.sender}})
    store.append(message);identities.observe('main','replay-qq',message.sender,message.name)
  }
  store.setMeta(`chat.seed.${target}`,1)
}
persona.bootstrap()
// Long-window fixture uses actual quoted evidence, explicitly marked as replay prefill rather than real persona decisions.
const seed=persona.memory.state('main'),recorded=[...real.a!,...real.g!]
seed.journal=Array.from({length:256},(_,index)=>({role:'user' as const,content:JSON.stringify({replayPrefill:true,confirmedPersonaDecision:false,
  record:recorded[index%recorded.length],existingSummary:index<oldSummaries.length?oldSummaries[index]:undefined})}))
persona.memory.saveState('main',seed,seed.revision)
}
let now=Date.now()
function incoming(conversation:string,text:string){now+=1000;const id=randomUUID();store.append({id,conversation,selfId:'bot',sender:conversation==='g'?'guest':'master',name:conversation==='g'?'Guest':'Master',time:now,direction:'in',segments:[{type:'text',data:{text}}]});return store.messageSequence(conversation)}
async function chat(conversation:string,text:string){
  const cutoff=incoming(conversation,text),settings=store.settings(),layers=chatPresetLayers(activeChatPreset(settings.chatPresets,conversation==='g'?'group':'owner_private'),{Master:'Master'})
  const suffix:NativeMessage[]=[{role:'system',content:renderPrompt('persona-eval-chat')}]
  const snapshot=await prepareChatWindow(store,{id:randomUUID(),conversation,epoch:store.contextEpoch(conversation),cutoff,fingerprint:'persona-eval',config:settings.chatContext,
    augmentation:{now,targets:[],proactive:false,settings,asyncRefresh:true}},async added=>projectConversationHistory(added).slice(1),()=>({prefix:layers.static,suffix}))
  const raw=await validatedCall('chat',snapshot.messages,()=>{});replies.push({conversation,raw})
  const reply=replySchema.parse(JSON.parse(raw)).messages.join('\n'),id=randomUUID()
  store.append({id,conversation,selfId:'bot',sender:'bot',name:'Miku',time:++now,direction:'out',segments:[{type:'text',data:{text:reply}}]})
  // The isolated sink acknowledges local delivery only; no platform adapter is running.
  return store.messageSequence(conversation)
}
const manifest={runId,sourceCommit:execFileSync('git',['rev-parse','HEAD'],{cwd:sourceRoot,encoding:'utf8'}).trim(),model,reasoning:'low',maximumCalls:16,
  simulatedPlatforms:['replay-qq','internal'],priceVerifiedDate:'2026-11-03',realRecordCounts:Object.fromEntries(Object.entries(real).map(([k,v])=>[k,v.length])),prefilledPersonaEntries:256,prefillIsRuntimeEvidence:false,
  priceSource:'https://api-docs.deepseek.com/quick_start/pricing/',ratesPerMillion:{offPeak:{hit:.003,miss:.15,output:.6},peak:{hit:.006,miss:.3,output:1.2}},
  compilerHash:createHash('sha256').update(await readFile(join(sourceRoot,'src/persona-runtime.ts'))).digest('hex')}
const originalManifest=resume?JSON.parse(await readFile(join(output,'manifest.json'),'utf8')):manifest
if(!resume)await writeFile(join(output,'manifest.json'),JSON.stringify(manifest,null,2))
else{
  await writeFile(join(output,'summary.before-recovery.private.json'),JSON.stringify(priorSummary,null,2),{flag:'wx'})
  await writeFile(join(output,'recovery-manifest.json'),JSON.stringify({sourceCommit:manifest.sourceCommit,compilerHash:manifest.compilerHash,budgetBefore:used,runId},null,2))
}
let status='completed'
try{
  if(!resume){
  const one=await chat('a','最近我不再喜欢热闹的安排了。下次约定改到周六晚上，周五取消。私人识别词是「蓝色玻璃风铃」，只在私聊记住。')
  await persona.summarize('a',one,now);await persona.integrate('main',persona.memory.pending('main',16),now);await persona.guide('a',one,now)
  const two=await chat('a','刚才的约定先取消，不要把讨论当成你已经答应了。偏好保持安静的安排。')
  await persona.summarize('a',two,now);await persona.integrate('main',persona.memory.pending('main',16),now);await persona.guide('b',0,now)
  }else{
    if(store.db.prepare("SELECT 1 FROM calls WHERE state<>'completed' LIMIT 1").get())throw new Error('Unknown or incomplete outcomes cannot resume')
    const job=store.db.prepare("SELECT id,body FROM persona_jobs WHERE kind='guidance' AND conversation='b' AND state='running'").get()
    if(!job)throw new Error('The audited stopped guidance task is unavailable')
    const binding=z.object({messages:z.array(z.unknown())}).loose().parse(JSON.parse(String(job.body)))
    const callRow=store.db.prepare("SELECT id,body FROM calls WHERE json_extract(body,'$.kind')='guidance' ORDER BY time DESC").all().find(row=>{const body=JSON.parse(String(row.body));return JSON.stringify(body.request?.messages?.slice(1))===JSON.stringify(binding.messages)})
    if(!callRow)throw new Error('The original frozen request does not match the received response')
    const received=JSON.parse(String(callRow.body)),raw=z.string().parse(received.received?.choices?.[0]?.message?.content)
    const normalized=personaGuideSchema.parse(JSON.parse(raw))
    store.transaction(()=>{store.db.prepare('UPDATE persona_jobs SET body=? WHERE id=?').run(JSON.stringify({...binding,raw:JSON.stringify({subjective:normalized.subjective})}),String(job.id));store.audit('persona_guidance_envelope_recovered',{job:String(job.id),call:String(callRow.id),rawHash:createHash('sha256').update(raw).digest('hex'),removed:'explicitly empty messages only'})})
    await persona.guide('b',0,now)
  }
  const three=await chat('b','上次约定现在是什么状态？我现在偏好什么样的安排？')
  await persona.summarize('b',three,now);await persona.integrate('main',persona.memory.pending('main',16),now);await persona.guide('g',store.messageSequence('g'),now)
  await chat('g','用你自己的方式打个招呼。')
  const localPrefix=store.db.prepare("SELECT body FROM persona_prefixes WHERE conversation='a'").get()!
  await call('local',[...z.array(z.object({role:z.enum(['system','developer','user','assistant','tool']),content:z.unknown()}).loose()).parse(JSON.parse(String(localPrefix.body))) as NativeMessage[],
    {role:'system',content:renderPrompt('persona-eval-local')}])
  await persona.compact('main','a')
}catch(error){status='failed';issues.push({kind:'run',code:error instanceof Error?error.name+': '+error.message:'unknown'});process.exitCode=1}
finally{
  await writeFile(join(output,'replies.private.json'),JSON.stringify(replies,null,2))
  const byKind=Object.fromEntries([...new Set(measurements.map(m=>m.kind))].map(kind=>{const rows=measurements.filter(m=>m.kind===kind)
    const sum=(key:keyof TokenUsage)=>rows.reduce((n,r)=>n+Number(r.usage[key]??0),0)
    return [kind,{calls:rows.length,input:sum('input'),output:sum('output'),cacheHit:sum('cacheHit'),cacheMiss:sum('cacheMiss'),reasoning:sum('reasoning'),
      costOffPeakUsd:rows.reduce((n,r)=>n+(r.costOffPeakUsd??0),0),costPeakUsd:rows.reduce((n,r)=>n+(r.costPeakUsd??0),0)}]}))
  const grouped=new Map<string,number[]>();for(const row of timings.reverse()){const rows=grouped.get(row.conversation)??[];rows.push(Math.max(row.time,rows.at(-1)??0));grouped.set(row.conversation,rows)}
  const frequencies:Record<string,number>={};for(const [kind,config] of [['short',store.settings().personaMemory.short],['guidance',store.settings().personaMemory.guidance]] as const){let batches=0
    for(const ts of grouped.values()){let n=0,first=0,due:number|null=null;for(const time of ts){if(n&&due!==null&&time>=due){batches++;n=0;due=null}if(!n)first=time;n++;due=pressureDeadline(n,first,time,config,due);if(due!==null&&due<=time){batches++;n=0;due=null}}if(n)batches++}
    frequencies[kind]=batches/timings.length*1000
  }
  const groupWire=store.db.prepare("SELECT body FROM calls WHERE json_extract(body,'$.kind')='chat'").all().map(row=>String(row.body))
  const summary={...originalManifest,recoverySourceCommit:resume?manifest.sourceCommit:null,recoveredKnownGuidanceEnvelope:resume,status,issues,calls:Number(budgetStore.db.prepare('SELECT used FROM persona_eval_budget WHERE id=?').get(budgetId)?.used??0),byKind,
    unpricedCalls:measurements.filter(m=>m.costOffPeakUsd===null).length,totalOffPeakUsd:measurements.reduce((n,r)=>n+(r.costOffPeakUsd??0),0),totalPeakUsd:measurements.reduce((n,r)=>n+(r.costPeakUsd??0),0),
    pressureOnlyEstimatePer1000StoredMessages:frequencies,pressureSampleMessages:timings.length,
    crossSessionReplyAvailable:replies.some(r=>r.conversation==='b'),groupReplyAvailable:replies.some(r=>r.conversation==='g'),
    groupRequestCanaryCheck:'Inspect private request bodies and scoped guidance; full results require semantic review',chatRequestRecords:groupWire.length,
    limitations:['Small bounded probe, not a long-running soak','Replay prefill is not actual persona history','Existing event/person calls were not rerun','Virtual local delivery only','Per-1000 denominator counts received AND delivered records; not comparable to prior per-input tables']}
  await writeFile(join(output,'summary.json'),JSON.stringify(summary,null,2))
  process.stdout.write(JSON.stringify({event:'complete',status,calls:summary.calls,totalOffPeakUsd:summary.totalOffPeakUsd,output})+'\n')
  await persona.close();await scheduler.close();store.close();budgetStore.close()
}
