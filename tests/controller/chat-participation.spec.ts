/** Native Chat checkpoints, delivery receipts and background inference, with a keyless transport. */
import { afterEach, expect, it, vi } from 'vitest'
import { Store, SCHEMA_VERSION } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { RoleDispatcher } from '../../src/role-dispatcher.ts'
import { PersonaRuntime } from '../../src/persona-runtime.ts'
import { PersonaMemory } from '../../src/persona-memory.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { ChatParticipation } from '../../src/chat-participation.ts'
import { deliverChatBatch, chatDeliverySchema } from '../../src/chat-delivery.ts'
import { WindowRefresh, windowRefreshFor } from '../../src/window-refresh.ts'
import { captureInference } from '../../src/inference.ts'
import { BotError, digest } from '../../src/config.ts'
import type { NativeMessage } from '../../src/conversation-context.ts'
import { renderPrompt } from '../../src/functional-prompts.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { readChatMemory } from '../../src/chat-memory.ts'
import { readChatJob, saveChatJob } from '../../src/chat-jobs.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const disposals: Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const close of disposals.splice(0).reverse())await close()})

function fixture(personaEnabled=true,filename=':memory:'){
  const store=new Store(filename)
  store.saveSettings({...store.settings(),enabled:true,eventMemory:{...store.settings().eventMemory,enabled:false},
    personaMemory:{...store.settings().personaMemory,enabled:personaEnabled,batchWaitMs:0}})
  store.setMeta('role.local-runtime','a'.repeat(64))
  const conversation='qq:100:group:200',metadata=new SqliteMetadata(store.db),memory=new PersonaMemory(store)
  memory.identities.register({conversation,namespace:'main',platform:'qq',kind:'group',peer:'200',adapter:'qq'})
  const calls:Array<{kind:string;messages:NativeMessage[];id:string}>=[]
  let failGuide=false,shortFacts='',silent=false
  const execute:ConstructorParameters<typeof RoleDispatcher>[1]['execute']=async(run,options)=>{
    const lease=run.lease(options),body=await lease.prepare({model:run.snapshot.model,messages:[],max_tokens:1024,tools:[]})
    lease.validatePrepared?.(body);lease.reserve();lease.record('request',body)
    const kind=run.snapshot.inference!.function,id=run.snapshot.activeCall!
    calls.push({kind,messages:body.messages as NativeMessage[],id})
    if(kind==='personaGuidance'&&failGuide){lease.record('failed',{code:'fixture_guidance_failed'});throw new BotError('FIXTURE_GUIDE_FAILED','Fixture guidance failure')}
    const content=kind==='personaGuidance'?JSON.stringify({subjective:'Use a warm, familiar tone with clear boundaries.'})
      :kind==='shortSummary'?JSON.stringify({facts:shortFacts,subjective:'Miku felt relaxed.'})
      :kind==='personaUpdate'?JSON.stringify({take:[]})
      :kind==='chat'?JSON.stringify(silent?{is_main_text:false}:{is_main_text:true,reply:{version:'qq-reply-v2',brief:'Fixture',replyToTrigger:false,messages:[{segments:[{type:'text',text:'A confirmed fixture reply'}]}]}})
      :kind==='eventExtraction'?JSON.stringify({create:[],update:[],withdraw:[]})
      :'Recent acknowledged experience.'
    lease.record('received',{choices:[{finish_reason:'stop',message:{content}}]})
    lease.record('response',{choices:[{finish_reason:'stop',message:{content}}]});run.complete();return content
  }
  const availability=new ModelAvailability(metadata,[captureInference(store).chat.model],{quotaCooldownMs:1000,listingRefreshMs:1000,missingRefreshMs:1000,gatewayCooldownMs:1000})
  const dispatcher=new RoleDispatcher(availability,{execute},{execute})
  const persona=new PersonaRuntime(store,metadata,dispatcher,()=>true)
  persona.bootstrap()
  const media=new AttachmentStore(store,'unused-participation-fixture')
  vi.spyOn(media,'image').mockResolvedValue('data:image/png;base64,AQID')
  const generate=createChatGenerator(store,metadata,media,dispatcher,8,()=>true)
  let sequence=0,dispatchNumber=0
  const incoming=(count=1,image=false,conv=conversation)=>{
    for(let n=0;n<count;n++)store.append({id:`in-${++sequence}`,conversation:conv,selfId:'100',sender:'300',name:'Guest',time:Date.now(),direction:'in',
      segments:image?[{type:'image',data:{attachmentId:'fixture-image'}}]:[{type:'text',data:{text:`Message ${sequence}`}}]})
    return store.messageSequence(conv)
  }
  const respond=async(delivery:'sent'|'failed'|'unknown'|'silent'|'poke'='sent', bubbles=1)=>{
    const dispatch=`participation-${++dispatchNumber}`
    silent=delivery==='silent'
    try {
      const result=await generate(conversation,new AbortController().signal,dispatch)
      if(silent) {
        expect(result).toEqual({silent:true})
        store.closeChatTurn(dispatch)
        return store.messageSequence(conversation)
      }
    } finally {silent=false}
    store.db.prepare('INSERT INTO chat_deliveries VALUES(?,?,?,?,?)').run(dispatch,conversation,store.contextEpoch(conversation),'ready',JSON.stringify(chatDeliverySchema.parse({
      dispatchId:dispatch,ids:[dispatch],target:'200',type:'group',mention:false,version:null,minimumDelayMs:0,maximumDelayMs:0,
      items:Array.from({length:bubbles},()=>({text:'A confirmed fixture reply',state:'pending',nextAt:null,messageId:null,
        ...(delivery==='poke'?{segments:[{type:'poke',data:{}}]}:{})})),
    })))
    let sent=0
    const provider={kind:'external' as const,selfId:'100',owns:()=>true,allowed:()=>true,send:async()=>{
      if(delivery==='failed')throw new BotError('ONEBOT_REJECTED','Fixture rejected')
      if(delivery==='unknown')throw new BotError('ONEBOT_OUTCOME_UNKNOWN','Fixture acknowledgement lost')
      return sent++===0?`out-${dispatch}`:`out-${dispatch}-${sent}`
    }}
    try{await deliverChatBatch(store,provider,dispatch,new AbortController().signal)}finally{store.closeChatTurn(dispatch)}
    return store.messageSequence(conversation)
  }
  const tick=async(now=Date.now())=>{persona.tick(now);await persona.settled()}
  let closed=false
  const close=async()=>{if(closed)return;closed=true;await persona.close();await windowRefreshFor(store)!.close();await dispatcher.close();store.close()}
  disposals.push(close)
  return {store,conversation,persona,memory,calls,incoming,respond,tick,metadata,dispatcher,generate,close,
    failGuide:()=>{failGuide=true},facts:(value:string)=>{shortFacts=value}}
}

it('keeps eighteen spectator pressure intervals idle, including an inbound-only 256-message window',async()=>{
  const f=fixture()
  for(let n=0;n<18;n++){f.incoming(16);await f.tick(Date.now()+86400000);windowRefreshFor(f.store)!.tick()}
  expect(f.calls).toEqual([])
  expect(f.persona.scan(f.conversation,'short',Date.now()+86400000)).toMatchObject({pending:[],due:null})
  expect(f.store.db.prepare('SELECT count(*) n FROM window_refresh_groups').get()!.n).toBe(0)
})

it('obtains cold guidance before the first Chat and summarizes the same image-bearing record prefix only after acknowledgement',async()=>{
  const f=fixture();f.incoming(1,true)
  const through=await f.respond()
  expect(f.calls.map(call=>call.kind)).toEqual(['personaGuidance','chat'])
  const chat=f.calls[1]!
  expect(JSON.stringify(chat.messages)).toContain('Use a warm, familiar tone')
  const receipt=new ChatParticipation(f.store).receipts(f.conversation).at(-1)!
  const binding=new ChatParticipation(f.store).binding(receipt)
  expect(f.persona.scan(f.conversation,'short',receipt.time)).toMatchObject({due:receipt.time+180000,body:{count:1}})
  await f.persona.summarize(f.conversation,through,receipt.time+180000)
  const summary=f.calls.find(call=>call.kind==='shortSummary')!
  expect(summary.messages.slice(0,binding.prefixLength)).toEqual(chat.messages.slice(0,binding.prefixLength))
  expect(JSON.stringify(summary.messages.slice(0,binding.prefixLength))).toContain('image_url')
  expect(f.persona.scan(f.conversation,'short',receipt.time+180001).due).toBeNull()
})

it.each(['failed','unknown'] as const)('does not arm short or middle work on a %s delivery',async state=>{
  const f=fixture();f.incoming()
  await expect(f.respond(state)).rejects.toThrow()
  expect(new ChatParticipation(f.store).receipts(f.conversation)).toEqual([])
  await f.tick(Date.now()+86400000)
  expect(f.calls.filter(call=>call.kind==='shortSummary')).toEqual([])
  expect(f.persona.scan(f.conversation,'short',Date.now()).due).toBeNull()
})

it.each(['silent','failed','unknown','poke'] as const)('does not summarize an actual window slide with a %s outcome',async outcome=>{
  const f=fixture(false),participation=new ChatParticipation(f.store)
  f.store.saveSettings({...f.store.settings(),chatContext:{retainedMessages:2,refreshAtMessages:4}})
  f.incoming();await f.respond()
  const receipts=participation.receipts(f.conversation)
  f.incoming(3)
  if(outcome==='failed'||outcome==='unknown')await expect(f.respond(outcome)).rejects.toThrow()
  else await f.respond(outcome)
  expect(f.store.db.prepare(`SELECT json_extract(body,'$.sliding') sliding FROM chat_participation_requests
    WHERE dispatch='participation-2' ORDER BY rowid DESC LIMIT 1`).get()?.sliding).toBe(1)
  windowRefreshFor(f.store)!.tick()
  await f.tick(Date.now()+6*86400000)
  expect(participation.receipts(f.conversation)).toEqual(receipts)
  expect(f.store.db.prepare('SELECT count(*) n FROM window_refresh_groups').get()?.n).toBe(0)
  expect(f.calls.filter(call=>call.kind==='recentSummary'||call.kind==='historySummary')).toEqual([])
  expect(readChatMemory(f.store,f.conversation)).toMatchObject({history:null,recent:[]})
})

it.each([false,true])('summarizes one acknowledged slide and keeps later passive arrivals idle with persona enabled=%s',async personaEnabled=>{
  const f=fixture(personaEnabled),participation=new ChatParticipation(f.store)
  f.store.saveSettings({...f.store.settings(),chatContext:{retainedMessages:4,refreshAtMessages:8}})
  f.incoming();await f.respond()
  f.incoming(6);const end=await f.respond('sent',2)
  const receipts=participation.receipts(f.conversation)
  expect(receipts).toHaveLength(3)
  const anchor=receipts.at(-1)!
  participation.delivered(f.conversation,anchor.dispatch,`out-${anchor.dispatch}-2`)
  await f.respond() // A later append in the same generation cannot hide the acknowledged slide.
  expect(participation.binding(participation.receipts(f.conversation).at(-1)!).sliding).toBe(false)
  windowRefreshFor(f.store)!.tick()
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state,cutoff FROM window_refresh_groups').all()).toEqual([{state:'ready',cutoff:end}]))
  const before=readChatMemory(f.store,f.conversation)
  expect(before.recent).toHaveLength(1)
  f.incoming(20)
  windowRefreshFor(f.store)!.tick()
  await f.tick(Date.now()+6*86400000)
  expect(f.calls.filter(call=>call.kind==='recentSummary'||call.kind==='historySummary').map(call=>call.kind)).toEqual(['recentSummary'])
  expect(readChatMemory(f.store,f.conversation)).toEqual(before)
})

it('resumes an old unprepared Chat turn without running its synchronous threshold summary',async()=>{
  const f=fixture(false)
  f.store.saveSettings({...f.store.settings(),chatContext:{retainedMessages:2,refreshAtMessages:4}})
  f.incoming();await f.respond()
  const saved=f.store.getMeta<object>('chat.dispatch.v2.participation-1',{})
  const cutoff=f.incoming(3),run=RoleRun.queuedChat(f.store,3,f.conversation,undefined,captureInference(f.store).chat,'scene-v1')
  f.metadata.write('chat.dispatch.v2.legacy-turn',{...saved,runId:run.snapshot.id,contextProtocol:2,cutoff,contextTargets:[]})
  await f.generate(f.conversation,new AbortController().signal,'legacy-turn')
  expect(f.store.db.prepare("SELECT json_extract(body,'$.reason') reason FROM chat_turns WHERE id='legacy-turn'").get())
    .toEqual({reason:'threshold'})
  expect(f.calls.map(call=>call.kind)).toEqual(['chat','chat'])
  expect(readChatMemory(f.store,f.conversation)).toMatchObject({history:null,recent:[]})
})

it('seals old synchronous and standalone summary tasks while retaining their model results',async()=>{
  const f=fixture(false),epoch=f.store.contextEpoch(f.conversation),messages:NativeMessage[]=[]
  const inference=captureInference(f.store),selection=inference.recentSummary
  const saved={inputHash:digest({messages,suffix:':recent',inference:selection}),model:selection.model,runId:null,
    firstFailure:null,retries:0,nextAt:null,error:null,result:{text:'A legacy provider result'}}
  const completed={id:'legacy-middle:0:recent',conversation:f.conversation,epoch,kind:'memory',state:'completed',body:saved} as const
  saveChatJob(f.store,completed)
  saveChatJob(f.store,{...completed,id:'legacy-turn:1:4:recent',kind:'recent',state:'waiting'})
  const taskBody=JSON.stringify({inference,model:selection.model,messages,rows:[],previous:[],
    middle:{memory:readChatMemory(f.store,f.conversation),revision:0,from:1}})
  f.store.db.prepare('INSERT INTO memory_tasks VALUES(?,?,?,?,?,?,?,?,?,NULL)')
    .run('legacy-middle','main',f.conversation,'middle','running',epoch,4,Date.now(),taskBody)
  await windowRefreshFor(f.store)!.close()
  const memory=new MemoryRuntime(f.store,f.metadata,f.dispatcher,()=>true)
  new WindowRefresh(f.store,f.metadata,f.dispatcher,()=>true,memory)
  try {
    await memory.tick()
    expect(()=>memory.retry('legacy-middle')).toThrow(expect.objectContaining({code:'PARTICIPATION_REQUIRED'}))
    expect(f.store.db.prepare("SELECT state,error,body FROM memory_tasks WHERE id='legacy-middle'").get())
      .toEqual({state:'archived',error:'PARTICIPATION_REQUIRED',body:taskBody})
    expect(readChatJob(f.store,completed.id)).toEqual(completed)
    expect(readChatJob(f.store,'legacy-turn:1:4:recent')).toMatchObject({state:'superseded',body:{result:saved.result,error:'PARTICIPATION_REQUIRED'}})
    expect(f.calls).toEqual([])
    expect(readChatMemory(f.store,f.conversation)).toMatchObject({history:null,recent:[]})
  } finally {memory.close()}
})

it('reads reasoning-bearing tool tails without including them in ordinary memory material',async()=>{
  const f=fixture(false);f.incoming();await f.respond()
  const participation=new ChatParticipation(f.store),receipt=participation.receipts(f.conversation).at(-1)!
  const row=f.store.db.prepare('SELECT body FROM calls WHERE id=?').get(receipt.call_id!)!
  const body=JSON.parse(String(row.body))
  body.request.messages.push({role:'assistant',content:'Synthetic tool selection',reasoning_content:'private-tool-reasoning'})
  f.store.db.prepare('UPDATE calls SET body=? WHERE id=?').run(JSON.stringify(body),receipt.call_id!)
  const material=await participation.material(receipt)
  expect(JSON.stringify(material.messages)).not.toContain('private-tool-reasoning')
  expect(JSON.stringify(material.messages)).not.toContain('Synthetic tool selection')
  expect(JSON.stringify(material.messages)).toContain('A confirmed fixture reply')
})

it('counts post-reply arrivals for pressure but freezes summary evidence at the last confirmed reply',async()=>{
  const f=fixture();f.incoming();const end=await f.respond()
  const first=f.persona.scan(f.conversation,'short',Date.now())
  f.incoming(15)
  const accelerated=f.persona.scan(f.conversation,'short',Date.now())
  expect(accelerated.due!).toBeLessThanOrEqual(first.due!)
  expect(accelerated.body.count).toBe(16)
  expect(accelerated.pending.at(-1)!.seq).toBe(end)
  await f.persona.summarize(f.conversation,end,Date.now())
  expect(f.persona.scan(f.conversation,'short',Date.now())).toMatchObject({due:null,pending:[]})
})

it('treats 120 covered rows as context and submits just eight new evidence records',async()=>{
  const f=fixture();f.incoming(120);const old=await f.respond()
  await f.persona.summarize(f.conversation,old,Date.now())
  f.incoming(7);const end=await f.respond()
  await f.persona.summarize(f.conversation,end,Date.now())
  const summary=f.calls.filter(call=>call.kind==='shortSummary').at(-1)!
  const scope=String(summary.messages.at(-1)!.content)
  for(const row of new ChatParticipation(f.store).rows(f.conversation,old,end))expect(scope).toContain(row.message.id)
  const source=f.store.db.prepare("SELECT body FROM persona_submissions WHERE json_extract(body,'$.kind')='short' ORDER BY seq DESC LIMIT 1").get()!
  expect(JSON.parse(String(source.body)).sources).toHaveLength(8)
})

it.each([256,257,300])('bounds a %i-message span before Chat and publishes one acknowledged middle pack',async span=>{
  const f=fixture(false);f.incoming();await f.respond()
  const before=f.store.db.prepare('SELECT min(seq) n FROM chat_projections WHERE conversation=?').get(f.conversation)!.n
  const current=new ChatParticipation(f.store).rows(f.conversation,Number(before)-1).length
  f.incoming(span-current)
  const end=await f.respond()
  const retained=JSON.parse(String(f.store.db.prepare('SELECT body FROM chat_window_entries WHERE conversation=?').get(f.conversation)!.body))
  expect(retained.filter((entry:{kind:string})=>entry.kind==='message')).toHaveLength(128)
  windowRefreshFor(f.store)!.tick()
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()?.state).toBe('ready'),{timeout:15000})
  const pack=JSON.parse(String(f.store.db.prepare('SELECT body FROM window_refresh_groups').get()!.body)).input
  expect(pack.rows).toHaveLength(128);expect(pack.through).toBe(end)
  for(let n=0;n<3;n++)windowRefreshFor(f.store)!.tick()
  expect(f.calls.filter(call=>call.kind==='recentSummary')).toHaveLength(1)
})

it('requires a new guide after one hour or after its original position leaves the next window',async()=>{
  const f=fixture();f.incoming();await f.respond()
  const position=f.store.db.prepare('SELECT * FROM persona_guidance_positions').get()!
  expect(f.persona.guidanceReason(f.conversation,f.store.messageSequence(f.conversation),Number(position.time)+3600000)).toBe('age')
  f.incoming(300)
  expect(f.persona.guidanceReason(f.conversation,f.store.messageSequence(f.conversation),Date.now())).toBe('window')
  await f.respond()
  expect(f.calls.filter(call=>call.kind==='personaGuidance')).toHaveLength(2)
  const newest=f.calls.filter(call=>call.kind==='chat').at(-1)!
  expect(JSON.stringify(newest.messages)).toContain(renderPrompt('persona-material',{material:''}))
  expect(Number(f.store.db.prepare('SELECT revision FROM persona_guidance_positions').get()!.revision)).toBe(2)
})

it('stops a cold reply when guidance fails and preserves its counted request',async()=>{
  const f=fixture();f.incoming();f.failGuide()
  await expect(f.respond()).rejects.toMatchObject({code:'FIXTURE_GUIDE_FAILED'})
  await expect(f.persona.beforeReply(f.conversation,'participation-1',f.store.messageSequence(f.conversation))).rejects.toThrow()
  expect(f.calls.map(call=>call.kind)).toEqual(['personaGuidance'])
  expect(f.store.db.prepare('SELECT count(*) n FROM calls').get()!.n).toBe(1)
  f.store.db.prepare("UPDATE persona_jobs SET state='ready' WHERE kind='guidance'").run()
  await f.tick(Date.now()+86400000)
  expect(f.calls.map(call=>call.kind)).toEqual(['personaGuidance'])
})

it('keeps a new acknowledgement in the next short-summary batch while an earlier request is in flight',async()=>{
  const f=fixture();f.incoming();const first=await f.respond()
  let release!:()=>void,started!:()=>void
  const blocked=new Promise<void>(resolve=>{release=resolve}),ready=new Promise<void>(resolve=>{started=resolve})
  const original=f.dispatcher.execute.bind(f.dispatcher)
  vi.spyOn(f.dispatcher,'execute').mockImplementation(async(...args)=>{
    if(args[0].snapshot.inference!.function==='shortSummary'){started();await blocked}
    return original(...args)
  })
  const summary=f.persona.summarize(f.conversation,first,Date.now())
  await ready
  let second:number
  try{f.incoming();second=await f.respond()}finally{release()}
  await summary
  const cursor=f.persona.scan(f.conversation,'short',Date.now())
  expect(cursor.covered).toBe(first)
  expect(cursor.anchor!.seq).toBe(second)
  expect(cursor.body.count).toBe(1)
  expect(f.calls.filter(call=>call.kind==='shortSummary')).toHaveLength(1)
})

it('reuses a settled guidance admission without republishing its revision',async()=>{
  const f=fixture();f.incoming();await f.respond()
  const position=f.store.db.prepare('SELECT * FROM persona_guidance_positions').get()!
  await f.persona.beforeReply(f.conversation,'participation-1',f.store.messageSequence(f.conversation),Number(position.time)+3600000)
  expect(f.calls.filter(call=>call.kind==='personaGuidance')).toHaveLength(1)
  expect(f.store.db.prepare('SELECT count(*) n FROM persona_guidance_revisions').get()!.n).toBe(1)
})
it('prepares cold guidance before Chat freezes and reuses it with later input in the same dispatch',async()=>{
  const f=fixture();f.incoming()
  const cutoff=f.store.messageSequence(f.conversation)
  await f.generate.beforeFreeze!(f.conversation,new AbortController().signal,'participation-1',cutoff)
  expect(f.calls.map(call=>call.kind)).toEqual(['personaGuidance'])
  expect(f.store.getMeta('chat.dispatch.v2.participation-1',null)).toBeNull()
  f.incoming()
  await f.respond()
  expect(f.calls.filter(call=>call.kind==='personaGuidance')).toHaveLength(1)
  expect(f.calls.filter(call=>call.kind==='chat')).toHaveLength(1)
  expect(JSON.stringify(f.calls.find(call=>call.kind==='chat')!.messages)).toContain('Message 2')
  expect(f.store.getMeta('chat.dispatch.v2.participation-1',{})).toMatchObject({cutoff:cutoff+1})
})

it('does not refresh the original guidance position when the same version appears in later Chat requests',async()=>{
  const f=fixture();f.incoming();await f.respond()
  const first=f.store.db.prepare('SELECT * FROM persona_guidance_positions').get()
  f.incoming();await f.respond()
  expect(f.store.db.prepare('SELECT * FROM persona_guidance_positions').get()).toEqual(first)
  expect(f.calls.filter(call=>call.kind==='personaGuidance')).toHaveLength(1)
})

it('isolates message pressure from sequence gaps in other conversations and deduplicates receipt replay',async()=>{
  const f=fixture();f.incoming();await f.respond()
  const participation=new ChatParticipation(f.store),receipt=participation.receipts(f.conversation)[0]!
  const first=f.persona.scan(f.conversation,'short',receipt.time)
  f.incoming(500,false,'other-conversation')
  participation.delivered(f.conversation,receipt.dispatch,`out-${receipt.dispatch}`)
  const second=f.persona.scan(f.conversation,'short',receipt.time+1)
  expect(second.body.count).toBe(1);expect(second.due).toBe(first.due)
  expect(participation.receipts(f.conversation)).toHaveLength(1)
})

it('extracts idle and administrator catch-up events without manufacturing Chat middle memory',async()=>{
  const f=fixture(false)
  f.store.saveSettings({...f.store.settings(),eventMemory:{...f.store.settings().eventMemory,enabled:true}})
  const memory=new MemoryRuntime(f.store,f.metadata,f.dispatcher,()=>true)
  try{
    memory.seed(f.conversation);f.incoming(256)
    await memory.tick(Date.now()+6*86400000)
    expect(f.calls.filter(call=>call.kind==='eventExtraction').length).toBeGreaterThan(0)
    const extracted=f.calls.filter(call=>call.kind==='eventExtraction').length
    await memory.catchUp(f.conversation,f.incoming(4))
    expect(f.calls.filter(call=>call.kind==='eventExtraction').length).toBeGreaterThan(extracted)
    expect(f.calls.filter(call=>['recentSummary','historySummary'].includes(call.kind))).toEqual([])
    expect(f.store.db.prepare("SELECT count(*) n FROM memory_tasks WHERE kind='middle'").get()!.n).toBe(0)
  }finally{memory.close()}
})

async function temporaryDatabase(){
  const folder=await mkdtemp(join(tmpdir(),'miku-participation-'))
  disposals.push(async()=>{
    const child=relative(resolve(tmpdir()),resolve(folder))
    expect(child.startsWith('miku-participation-')).toBe(true)
    expect(lstatSync(folder).isSymbolicLink()).toBe(false)
    await rm(folder,{recursive:true})
  })
  return join(folder,'state.sqlite')
}

it('restores the persisted acknowledgement and deadline across a file-backed restart',async()=>{
  const path=await temporaryDatabase(),f=fixture(true,path)
  f.incoming();await f.respond()
  const first=f.persona.scan(f.conversation,'short',Date.now())
  await f.close()
  const next=fixture(true,path),second=next.persona.scan(next.conversation,'short',Date.now())
  expect(second.due).toBe(first.due)
  expect(second.anchor).toEqual(first.anchor)
  await next.persona.summarize(next.conversation,second.anchor!.seq,second.due!)
  expect(next.calls.filter(call=>call.kind==='shortSummary')).toHaveLength(1)
  expect(next.persona.scan(next.conversation,'short',second.due!+1).due).toBeNull()
},15000)

it('migrates schema 34 without replaying undispatched spectator work or changing historical call bodies',async()=>{
  const path=await temporaryDatabase(),old=new Store(path)
  old.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run('old-call','chat',null,1,'completed',JSON.stringify({request:{messages:[{role:'user',content:'Preserved evidence'}]}}))
  const body=old.db.prepare("SELECT body FROM calls WHERE id='old-call'").get()!.body
  old.db.prepare('INSERT INTO persona_jobs VALUES(?,?,?,?,?,?,NULL)').run('old-short','main','group','short','ready',JSON.stringify({input:{after:0,through:20}}))
  old.db.prepare('INSERT INTO chat_jobs VALUES(?,?,?,?,?,?)').run('persona:old-short','group',0,'memory','queued',JSON.stringify({runId:null}))
  old.close()
  const legacy=new DatabaseSync(path)
  legacy.exec(`DROP TABLE chat_participation_requests; DROP TABLE chat_reply_receipts; DROP TABLE chat_summary_skips;
    DROP TABLE persona_guidance_positions; PRAGMA user_version=34`)
  legacy.close()
  const next=new Store(path,5000,false)
  try{
    expect(next.db.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    expect(next.db.prepare("SELECT state FROM persona_jobs WHERE id='old-short'").get()!.state).toBe('superseded')
    expect(next.db.prepare("SELECT body FROM calls WHERE id='old-call'").get()!.body).toBe(body)
    expect(next.db.prepare('SELECT count(*) n FROM chat_reply_receipts').get()!.n).toBe(0)
    expect(next.db.prepare('SELECT count(*) n FROM calls').get()!.n).toBe(1)
  }finally{next.close()}
})
