/** Persona integration exercises real Store/ACL/window code without provider credentials. */
import { afterEach,expect,it,vi } from 'vitest'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { PersonaMemory,submitPersonaSummary,submitPersonaText } from '../../src/persona-memory.ts'
import { PersonaRuntime,personaGuideSchema } from '../../src/persona-runtime.ts'
import { pressureDeadline } from '../../src/persona-config.ts'
import { prepareChatWindow } from '../../src/chat-window.ts'
import { windowEntryCount } from '../../src/window-entries.ts'
import { BotError,digest,settingsSchema } from '../../src/config.ts'
import type { NativeMessage } from '../../src/conversation-context.ts'
import { windowAccess } from '../../src/window-augmentation.ts'
import { captureInference } from '../../src/inference.ts'
import { ChatParticipation } from '../../src/chat-participation.ts'
import { projectConversationHistory } from '../../src/conversation-context.ts'
import { randomUUID } from 'node:crypto'

const dispose:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const close of dispose.splice(0).reverse())await close()})
function fixture(custom?:(kind:string,messages:NativeMessage[])=>string|Promise<string>){
  const store=new Store(':memory:');store.saveSettings({...store.settings(),enabled:true,chatRetry:{offsetsMs:[1,2,3]},personaMemory:{...store.settings().personaMemory,enabled:true,batchWaitMs:0}})
  const memory=new PersonaMemory(store),calls:{kind:string;messages:NativeMessage[]}[]=[]
  for(const [conversation,kind,peer,namespace] of [['a','private','alice','main'],['b','private','bob','main'],['g','group','group','main'],['owner','private','master','main'],['debug:x','private','alice','debug:x']] as const){
    memory.identities.register({conversation,namespace,platform:'qq',kind,peer,adapter:'qq'});memory.identities.observe(namespace,'qq',peer)
  }
  memory.identities.owner('main','qq','master')
  const runtime=new PersonaRuntime(store,new SqliteMetadata(store.db),{execute:async()=>{throw new Error('Unexpected real execution')}},()=>true,async(kind,messages,authorize)=>{
    authorize();calls.push({kind,messages})
    if(custom)return custom(kind,messages)
    if(kind==='short')return JSON.stringify({items:[]})
    if(kind==='guidance')return JSON.stringify({subjective:'Respect the current relationship and its boundaries.'})
    if(kind==='compact')return 'Earlier processed experience; current commitments remain separately versioned.'
    const blocks=messages.flatMap(message=>{const id=/^\[(b[0-9a-z]+)/.exec(String(message.content))?.[1];return id?[memory.blocks().get(id)]:[]})
    const submissions=blocks.flatMap(block=>block.submission?[memory.submission(block.submission)]:[])
    // Select only the new batch named in the test, never unrelated old evidence.
    return JSON.stringify({take:submissions.filter(s=>store.db.prepare("SELECT 1 FROM persona_submissions WHERE id=? AND state='pending'").get(s.id)).flatMap(s=>s.ownerOnly?[]:s.candidates.map((candidate,index)=>({submission:s.id,candidate:index,revision:0,status:candidate.value.status})))})
  })
  runtime.bootstrap(1000)
  dispose.push(async()=>{await runtime.close();store.close()})
  const capture=(conversation:string,through:number,prefix:NativeMessage[])=>{
    const dispatch=randomUUID(),call=randomUUID()
    store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run(call,'chat',null,1000,'completed',JSON.stringify({request:{messages:prefix}}))
    store.db.prepare('INSERT INTO conversation_calls VALUES(?,?,0)').run(call,conversation)
    store.db.prepare('INSERT INTO chat_turns VALUES(?,?,?,?,?)').run(dispatch,conversation,store.contextEpoch(conversation),0,JSON.stringify({prefix,entries:[],reason:'append'}))
    new ChatParticipation(store).capture(dispatch,call,store.settings(),captureInference(store),store.settingsRevision())
    store.db.prepare('UPDATE chat_reply_receipts SET dispatch=?,call_id=? WHERE conversation=? AND seq=?').run(dispatch,call,conversation,through)
    store.closeChatTurn(dispatch)
    return {dispatch,call}
  }
  const append=(conversation='a',id='m1',sender=conversation==='b'?'bob':'alice',time=1001,direction:'in'|'out'='in')=>{
    memory.identities.observe(memory.identities.context(conversation).namespace,'qq',sender)
    store.append({id,conversation,selfId:'bot',sender:direction==='out'?'bot':sender,name:sender,time,direction,segments:[{type:'text',data:{text:id}}]})
    const reply=direction==='out'?id:`reply-${id}`
    if(direction==='in')store.append({id:reply,conversation,selfId:'bot',sender:'bot',name:'Miku',time,direction:'out',segments:[{type:'text',data:{text:'Fixture confirmed response'}}]})
    const {dispatch}=capture(conversation,store.messageSequence(conversation),projectConversationHistory(store.context(conversation)))
    new ChatParticipation(store).delivered(conversation,dispatch,reply)
    return store.messageSequence(conversation)
  }
  const submit=(content='Friday',conversation='a',id='m1',kind:'fact'|'commitment'='fact')=>{
    const through=store.messageSequence(conversation)
    const candidate={channel:'facts' as const,value:{subject:{kind:'account' as const,platform:'qq',account:conversation==='b'?'bob':'alice'},
      kind,content,epistemic:'asserted' as const,status:'active' as const,occurredAt:1001,sources:[{conversation,message:id}],sharing:'source' as const}}
    return submitPersonaSummary(store,{conversation,kind:'short',origin:`${conversation}:${id}`,revision:1,from:through,through,text:content,
      sources:[{conversation,message:id}],ownerOnly:false,candidates:[candidate]},1002)!
  }
  const fillWindow=(count:number)=>{
    const state=memory.state('main'),ids=state.window??[]
    store.transaction(()=>{
      while(ids.length<count){const id=`fixture-${store.messageSequence('a')+1}`;append('a',id);const source=submit(`Experience ${ids.length}`,'a',id)
        const block=memory.blocks().fromSubmission(memory.submission(source),1001)!
        ids.push(block.id);store.db.prepare("UPDATE persona_submissions SET state='consumed' WHERE id=?").run(source)}
      state.window=ids;memory.saveState('main',state,state.revision)
    })
  }
  return {store,memory,runtime,calls,append,submit,fillWindow,capture}
}

it('defaults disabled and rejects invalid pressure or retention settings',()=>{
  const settings=settingsSchema.parse({});expect(settings.personaMemory.enabled).toBe(false)
  expect(()=>settingsSchema.parse({personaMemory:{short:{messages:1}}})).toThrow()
  expect(()=>settingsSchema.parse({personaMemory:{retainedMessages:256,refreshAtMessages:128}})).toThrow()
})
it('never postpones a saved deadline, reaches zero, and has no timer without evidence',()=>{
  const config={messages:16,waitMs:180000}
  expect(pressureDeadline(0,0,0,config)).toBeNull()
  const first=pressureDeadline(1,1000,1000,config)!
  expect(pressureDeadline(2,1000,150000,config,first)).toBeLessThanOrEqual(first)
  expect(pressureDeadline(16,1000,2000,config,first)).toBe(2000)
  expect(pressureDeadline(1,1000,1000,{messages:16,waitMs:0})).toBe(1000)
})
it('counts only records in the selected conversation and preserves deadlines across runtime replacement',()=>{
  const f=fixture();f.append();const first=f.runtime.scan('a','short',1001)
  for(let n=0;n<25;n++)f.append('b',`b${n}`,'bob',1002+n)
  f.append('a','m2','alice',150000)
  const second=f.runtime.scan('a','short',150000)
  expect(second.pending).toHaveLength(4);expect(second.due).toBeLessThanOrEqual(first.due!)
  expect(Number(f.store.db.prepare("SELECT due_at FROM persona_pressure WHERE conversation='a' AND kind='short'").get()!.due_at)).toBe(second.due)
})
it('rolls back the summary and outbox together and makes repeated submission identities idempotent',()=>{
  const f=fixture();f.append()
  expect(()=>f.store.transaction(()=>{f.submit();throw new Error('abort')})).toThrow()
  expect(f.memory.pending('main',16)).toHaveLength(0)
  expect(f.submit()).toBe(f.submit());expect(f.memory.pending('main',16)).toHaveLength(1)
  expect(()=>submitPersonaText(f.store,'a','recent','missing',1,0,1,'x',[{conversation:'a',message:'missing'}])).toThrow()
})
it('consumes all sources fairly and keeps unrelated-person and private material out of group projections',async()=>{
  const f=fixture();f.append();f.append('b','b1','bob');const a=f.submit('PRIVATE_A'),b=f.submit('PRIVATE_B','b','b1')
  expect(f.memory.pending('main',2).map(s=>s.id)).toEqual([a,b])
  await f.runtime.integrate('main',f.memory.pending('main',16),1100)
  expect(f.memory.facts('a',1100).items.map(x=>x.content)).toEqual(['PRIVATE_A'])
  expect(f.memory.facts('b',1100).items.map(x=>x.content)).toEqual(['PRIVATE_B'])
  expect(f.memory.facts('g',1100).items).toEqual([])
  await f.runtime.guide('g',0,1100)
  const prompt=JSON.stringify(f.calls.at(-1)!.messages)
  expect(prompt).not.toContain('PRIVATE_A');expect(prompt).not.toContain('PRIVATE_B')
  expect(f.memory.state('main').consumed).toBe(2)
})
it('keeps legacy person material owner-only and separates debug namespaces',async()=>{
  const f=fixture();f.append('debug:x','dm1','alice');const id=f.submit('DEBUG_SECRET','debug:x','dm1')
  expect(f.memory.pending('main',16)).toEqual([])
  expect(f.memory.visible('owner',f.memory.submission(id))).toBe(false)
  const legacy=submitPersonaText(f.store,'a','person','legacy',1,0,0,'LEGACY_PRIVATE',[],true)!
  expect(f.memory.visible('g',f.memory.submission(legacy))).toBe(false)
  expect(f.memory.visible('owner',f.memory.submission(legacy))).toBe(true)
})
it('short summary reuses the exact record prefix and ignores arrivals after its frozen range',async()=>{
  let f:ReturnType<typeof fixture>
  f=fixture(async kind=>{if(kind==='short'){f.append('a','late','alice',1003);return JSON.stringify({items:[{channel:'facts',subject:{kind:'account',platform:'qq',account:'alice'},kind:'fact',content:'Friday',epistemic:'asserted',status:'active',sources:['m1']}]})}return '{}'})
  const seq=f.append(),prefix:NativeMessage[]=[{role:'system',content:'frozen-static'},{role:'user',content:'m1'}]
  f.capture('a',seq,prefix);await f.runtime.summarize('a',seq,1002)
  expect(f.calls[0]!.messages.slice(0,prefix.length)).toEqual(prefix)
  expect(f.runtime.scan('a','short',1004).pending.map(r=>r.message.id)).toEqual(['late','reply-late'])
  expect(f.memory.pending('main',16)[0]!.sources).toEqual([{conversation:'a',message:'m1'},{conversation:'a',message:'reply-m1'}])
  expect(f.store.db.prepare('SELECT count(*) n FROM messages').get()!.n).toBe(4)
})
it('rejects sources outside the newly covered range and records a skipped boundary without claiming successful coverage on malformed output',async()=>{
  const f=fixture(kind=>kind==='short'?JSON.stringify({items:[{channel:'facts',subject:{kind:'self'},kind:'commitment',content:'I already promised',epistemic:'confirmed',status:'active',sources:['draft']}] }):'{}')
  const seq=f.append();await expect(f.runtime.summarize('a',seq,1002)).rejects.toMatchObject({code:'PERSONA_SHORT_SOURCE'})
  expect(f.runtime.scan('a','short',1003).covered).toBe(0);expect(f.memory.pending('main',16)).toEqual([])
})
it('preserves individual subjects in interleaved group messages',async()=>{
  const f=fixture(kind=>kind==='short'?JSON.stringify({items:[{channel:'facts',subject:{kind:'account',platform:'qq',account:'alice'},kind:'fact',content:'Alice likes tea',epistemic:'asserted',status:'active',sources:['ga']},{channel:'facts',subject:{kind:'account',platform:'qq',account:'bob'},kind:'fact',content:'Bob likes coffee',epistemic:'asserted',status:'active',sources:['gb']}] }):'{}')
  f.append('g','ga','alice');const through=f.append('g','gb','bob')
  await f.runtime.summarize('g',through,1100)
  const candidates=f.memory.pending('main',16)[0]!.candidates
  expect(candidates.map(c=>c.value.subject)).toEqual([{kind:'account',platform:'qq',account:'alice'},{kind:'account',platform:'qq',account:'bob'}])
})
it('compaction preserves versioned commitments and leaves pending submissions intact',async()=>{
  const f=fixture();f.append();f.submit('Unfinished commitment','a','m1','commitment');await f.runtime.integrate('main',f.memory.pending('main',16),1100)
  f.fillWindow(129);f.append('a','m2');const pending=f.submit('Pending new evidence','a','m2')
  await f.runtime.compact('main','a')
  expect(f.memory.state('main').window).toHaveLength(64);expect(f.memory.state('main').middle).toHaveLength(1);expect(f.memory.state('main').generation).toBe(1)
  expect(f.memory.facts('a',1200).items.some(i=>i.content==='Unfinished commitment')).toBe(true)
  expect(f.memory.pending('main',16).map(s=>s.id)).toContain(pending)
},15000)
it('appends guidance without rewriting an earlier frozen turn and uses zero message slots',async()=>{
  const f=fixture();const cutoff=f.append();f.submit();await f.runtime.integrate('main',f.memory.pending('main',16),1100)
  const prepare=(id:string)=>prepareChatWindow(f.store,{id,conversation:'a',epoch:0,cutoff,fingerprint:'persona-test',config:f.store.settings().chatContext,
    augmentation:{now:1200,targets:[],proactive:false,settings:f.store.settings(),asyncRefresh:true}},async rows=>rows.map(row=>({role:'user' as const,content:row.id})),()=>({prefix:[{role:'system',content:'static'}],suffix:[]}))
  const first=await prepare('turn1');expect(windowEntryCount(first.entries!)).toBe(2)
  await f.runtime.guide('a',cutoff,1200);const second=await prepare('turn2')
  expect(second.entries!.filter(e=>e.kind==='persona').length).toBeGreaterThan(first.entries!.filter(e=>e.kind==='persona').length)
  expect((await prepare('turn1')).messages).toEqual(first.messages)
})
it('withdraws subjective guidance after a supporting fact changes',async()=>{
  const f=fixture();f.append();f.submit();await f.runtime.integrate('main',f.memory.pending('main',16),1100);await f.runtime.guide('a',1,1100)
  expect(f.memory.currentGuidance('a',1100)).not.toBeNull()
  const item=f.memory.continuity.get(String(f.memory.facts('a',1100).items[0]!.id))!
  f.memory.continuity.commit('main','cancel',[{id:item.id,revision:item.revision,value:{...item.value,status:'cancelled'}}],1200)
  expect(f.memory.currentGuidance('a',1200)).toBeNull()
  expect(JSON.stringify(f.memory.projection('a',1200))).not.toContain('Respect the current relationship')
})
it('retains source work on a state conflict and commits no partial decision',async()=>{
  let f:ReturnType<typeof fixture>;f=fixture(kind=>{if(kind==='integrate'){const state=f.memory.state('main');f.memory.saveState('main',state,state.revision);return JSON.stringify({take:[]})}return '{}'})
  f.append();f.submit();await expect(f.runtime.integrate('main',f.memory.pending('main',16),1100)).rejects.toThrow('changed')
  expect(f.memory.pending('main',16)).toHaveLength(1);expect(f.memory.continuity.watermark('main')).toBe(0)
})
it('fences late outputs after permissions are revoked',async()=>{
  let f:ReturnType<typeof fixture>;f=fixture(kind=>{if(kind==='short'){f.store.setMeta('memory.access.main',f.store.getMeta<number>('memory.access.main',0)+1);return JSON.stringify({items:[]})}return '{}'})
  const seq=f.append();await expect(f.runtime.summarize('a',seq,1100)).rejects.toThrow('mapping')
  expect(f.memory.pending('main',16)).toHaveLength(0);expect(f.runtime.scan('a','short',1100).covered).toBe(0)
})
it('shares a persistent 16-call limit across uses and rejects a reset or seventeenth reservation',()=>{
  const f=fixture();for(let n=0;n<16;n++)f.memory.reserveEvaluation('third-route',`call-${n}`,n%2?'chat':'background')
  expect(()=>new PersonaMemory(f.store).reserveEvaluation('third-route','seventeen','warmup')).toThrow('16-call')
  expect(()=>f.memory.reserveEvaluation('third-route','changed','chat',32)).toThrow('16-call')
  expect(f.store.db.prepare('SELECT used FROM persona_eval_budget').get()!.used).toBe(16)
})
it('retires an unknown outcome and stays idle until new work arrives',async()=>{
  const f=fixture(()=>{throw new BotError('MODEL_OUTCOME_UNKNOWN','unknown')})
  f.store.saveSettings({...f.store.settings(),personaMemory:{...f.store.settings().personaMemory,short:{messages:16,waitMs:0}}})
  f.append();f.runtime.tick(1100);await f.runtime.settled()
  expect(f.calls).toHaveLength(1)
  expect(f.store.db.prepare("SELECT state FROM persona_jobs WHERE namespace='main'").get()!.state).toBe('failed_unknown')
  f.runtime.tick(1200);await f.runtime.settled();expect(f.calls).toHaveLength(1)
  expect(f.runtime.scan('a','short',1200).covered).toBe(0)
})
it('rotates oldest conversations fairly instead of allowing a deep backlog to monopolize batches',async()=>{
  const f=fixture();f.append();f.submit();f.append('a','m2');f.submit('Second A','a','m2');f.append('b','b1','bob');const b=f.submit('Only B','b','b1')
  await f.runtime.integrate('main',f.memory.pending('main',1),1100)
  expect(f.memory.pending('main',1)[0]!.id).toBe(b)
})
it('debug deletion removes its cognitive evidence without changing formal state or accounting',async()=>{
  const f=fixture();f.append();f.submit();await f.runtime.integrate('main',f.memory.pending('main',16),1100)
  f.append('debug:x','debug-message','alice');f.submit('Debug content','debug:x','debug-message')
  await f.runtime.integrate('debug:x',f.memory.pending('debug:x',16),1100)
  const formal=f.memory.state('main')
  f.memory.reserveEvaluation('test','content-free','debug')
  f.store.clearContext('debug:x')
  expect(f.memory.state('main')).toEqual(formal)
  expect(f.memory.state('debug:x').revision).toBe(0)
  expect(f.store.db.prepare("SELECT count(*) n FROM persona_submissions WHERE namespace='debug:x'").get()!.n).toBe(0)
  expect(f.store.db.prepare('SELECT used FROM persona_eval_budget').get()!.used).toBe(1)
})

it('admits only an explicitly empty legacy chat envelope and rejects schema echoes or unsent messages',()=>{
  expect(personaGuideSchema.parse({subjective:'Calm',messages:[]})).toMatchObject({subjective:'Calm'})
  expect(()=>personaGuideSchema.parse({subjective:'Calm',messages:['An unsent promise']})).toThrow()
  expect(()=>personaGuideSchema.parse({subjective:'Calm',$schema:'schema',type:'object'})).toThrow()
})

it('records a skipped boundary when the original Chat view is revoked and waits for a new participating reply',async()=>{
  const f=fixture(),through=f.append()
  f.capture('a',through,[{role:'system',content:'OLD_INJECTED_PRIVATE_VIEW'},{role:'user',content:'m1'}])
  f.store.setMeta('memory.access.main',f.store.getMeta<number>('memory.access.main',0)+1)
  await f.runtime.summarize('a',through,1100)
  expect(f.calls).toEqual([])
  expect(f.runtime.scan('a','short',1100)).toMatchObject({through,covered:0,pending:[],due:null})
})
it('a restart retires an unknown request and discards the queue through its restart boundary',async()=>{
  const f=fixture();const through=f.append()
  const binding={messages:[{role:'user',content:'m1'}],selection:captureInference(f.store).shortSummary,settings:f.store.settings(),
    epoch:0,access:windowAccess(f.store,'a'),input:{after:0,through}}
  f.store.db.prepare("INSERT INTO persona_jobs VALUES('interrupted','main','a','short','running',?,NULL)").run(JSON.stringify(binding))
  f.store.db.prepare("INSERT INTO chat_jobs VALUES('persona:interrupted','a',0,'memory','running',?)").run(JSON.stringify({runId:'old-persona-run',inputHash:digest(binding),model:binding.selection.model}))
  f.store.setMeta('role.run.old-persona-run',{state:'running',attempts:1,activeCall:'unsettled-call'})
  f.append('a','new-arrival','alice',1002)
  let dispatched=0
  const restored=new PersonaRuntime(f.store,new SqliteMetadata(f.store.db),{execute:async()=>{dispatched++;return ''}},()=>true)
  dispose.push(()=>restored.close());restored.tick(200000);await restored.settled()
  expect(dispatched).toBe(0)
  expect(f.store.db.prepare("SELECT state,error FROM persona_jobs WHERE id='interrupted'").get()).toMatchObject({state:'failed_unknown',error:'PERSONA_RECOVERY_UNKNOWN'})
  expect(f.memory.pending('main',16)).toHaveLength(0)
})
it('a restart commits a received short summary through its frozen cutoff without dispatching or absorbing newer input',async()=>{
  const f=fixture();f.store.saveSettings({...f.store.settings(),personaMemory:{...f.store.settings().personaMemory,batchWaitMs:30000}})
  const through=f.append(),after=0
  const id=`short:${digest({conversation:'a',epoch:0,after,end:through})}`
  const binding={messages:[{role:'user',content:'m1'}],selection:captureInference(f.store).shortSummary,settings:f.store.settings(),
    epoch:0,access:windowAccess(f.store,'a'),input:{after,through},raw:JSON.stringify({items:[]})}
  f.store.db.prepare("INSERT INTO persona_jobs VALUES(?,'main','a','short','running',?,NULL)").run(id,JSON.stringify(binding))
  f.append('a','new-arrival','alice',1002)
  let dispatched=0
  const restored=new PersonaRuntime(f.store,new SqliteMetadata(f.store.db),{execute:async()=>{dispatched++;return ''}},()=>true)
  dispose.push(()=>restored.close());restored.tick(1003);await restored.settled()
  expect(dispatched).toBe(0)
  expect(f.store.db.prepare('SELECT state FROM persona_jobs WHERE id=?').get(id)!.state).toBe('completed')
  expect(restored.scan('a','short',1004).pending.map(row=>row.message.id)).toEqual(['new-arrival','reply-new-arrival'])
  expect(f.memory.pending('main',16)[0]!.through).toBe(through)
})

it('recovers a completed counted response before the persona-specific checkpoint was written',async()=>{
  const f=fixture();f.store.saveSettings({...f.store.settings(),personaMemory:{...f.store.settings().personaMemory,batchWaitMs:30000}})
  const through=f.append(),after=0,id=`short:${digest({conversation:'a',epoch:0,after,end:through})}`
  const binding={messages:[{role:'user',content:'m1'}],selection:captureInference(f.store).shortSummary,settings:f.store.settings(),
    epoch:0,access:windowAccess(f.store,'a'),input:{after,through}}
  f.store.db.prepare("INSERT INTO persona_jobs VALUES(?,'main','a','short','running',?,NULL)").run(id,JSON.stringify(binding))
  f.store.db.prepare("INSERT INTO chat_jobs VALUES(?,'a',0,'memory','completed',?)").run(`persona:${id}`,JSON.stringify({runId:'completed-run',inputHash:digest(binding),model:binding.selection.model,result:JSON.stringify({items:[]})}))
  let dispatched=0
  const restored=new PersonaRuntime(f.store,new SqliteMetadata(f.store.db),{execute:async()=>{dispatched++;return ''}},()=>true)
  dispose.push(()=>restored.close());restored.tick(1003);await restored.settled()
  expect(dispatched).toBe(0)
  expect(f.store.db.prepare('SELECT state FROM persona_jobs WHERE id=?').get(id)!.state).toBe('completed')
  expect(f.memory.pending('main',16)[0]!.through).toBe(through)
})
it('shows each group fact with its actual account instead of an opaque person ID alone',async()=>{
  const f=fixture();f.append('g','ga','alice');const a=f.submit('Alice prefers tea','g','ga')
  const through=f.append('g','gb','bob'),first=f.memory.submission(a)
  submitPersonaSummary(f.store,{conversation:'g',kind:'short',origin:'bob-group',revision:1,from:through,through,text:'Bob prefers coffee',ownerOnly:false,
    sources:[{conversation:'g',message:'gb'}],candidates:[{channel:'facts',value:{...first.candidates[0]!.value,subject:{kind:'account',platform:'qq',account:'bob'},content:'Bob prefers coffee',sources:[{conversation:'g',message:'gb'}]}}]},1100)
  await f.runtime.integrate('main',f.memory.pending('main',16),1100)
  const items=f.memory.facts('g',1200).items
  expect(items.find(item=>item.content==='Alice prefers tea')).toMatchObject({subject:{kind:'account',platform:'qq',account:'alice'},currentAccounts:[{platform:'qq',account:'alice'}]})
  expect(items.find(item=>item.content==='Bob prefers coffee')).toMatchObject({subject:{kind:'account',platform:'qq',account:'bob'},currentAccounts:[{platform:'qq',account:'bob'}]})
})
it('freezes shared memory before asynchronous history projection and adopts updates only on the next turn',async()=>{
  const f=fixture(),cutoff=f.append();f.submit('Friday');await f.runtime.integrate('main',f.memory.pending('main',16),1100)
  let release!:()=>void,started!:()=>void
  const wait=new Promise<void>(resolve=>{release=resolve}),entered=new Promise<void>(resolve=>{started=resolve})
  const input={conversation:'a',epoch:0,cutoff,fingerprint:'async-persona-test',config:f.store.settings().chatContext,
    augmentation:{now:1200,targets:[],proactive:false,settings:f.store.settings(),asyncRefresh:true}}
  const first=prepareChatWindow(f.store,{...input,id:'async-first'},async rows=>{started();await wait;return rows.map(row=>({role:'user' as const,content:row.id}))},()=>({prefix:[],suffix:[]}))
  await entered
  const item=f.memory.continuity.get(String(f.memory.facts('a',1200).items[0]!.id))!
  f.memory.continuity.commit('main','async-correction',[{id:item.id,revision:item.revision,value:{...item.value,content:'Saturday'}}],1201)
  release()
  const frozen=await first
  expect(JSON.stringify(frozen.messages)).toContain('Friday');expect(JSON.stringify(frozen.messages)).not.toContain('Saturday')
  const next=await prepareChatWindow(f.store,{...input,id:'async-next'},async rows=>rows.map(row=>({role:'user' as const,content:row.id})),()=>({prefix:[],suffix:[]}))
  expect(JSON.stringify(next.messages)).toContain('Saturday')
})
it('new turns discard previously authorized injected prose after unlink while old continuations stop',async()=>{
  const f=fixture();f.append();const bCutoff=f.append('b','b1','bob')
  const binding=await f.memory.identities.request('a','qq','bob',async()=> 'binding-receipt')
  f.memory.identities.decide('b',binding,'accept')
  f.submit('PRIVATE_INJECTED_BEFORE_UNLINK');await f.runtime.integrate('main',f.memory.pending('main',16),1100)
  const prepare=(id:string)=>prepareChatWindow(f.store,{id,conversation:'b',epoch:0,cutoff:bCutoff,fingerprint:'unlink-projection',config:f.store.settings().chatContext,
    augmentation:{now:1200,targets:[],proactive:false,settings:f.store.settings(),asyncRefresh:true}},async rows=>rows.map(row=>({role:'user' as const,content:row.id})),()=>({prefix:[],suffix:[]}))
  const first=await prepare('before-unlink');expect(JSON.stringify(first.messages)).toContain('PRIVATE_INJECTED_BEFORE_UNLINK')
  const oldAccess=windowAccess(f.store,'b'),oldView=f.memory.projection('b',1200,bCutoff)
  f.memory.identities.unlink('main','qq','alice')
  await expect(prepareChatWindow(f.store,{id:'stale-admission',conversation:'b',epoch:0,cutoff:bCutoff,fingerprint:'unlink-projection',config:f.store.settings().chatContext,
    augmentation:{access:oldAccess,personaSnapshot:oldView,now:1200,targets:[],proactive:false,settings:f.store.settings(),asyncRefresh:true}},async rows=>rows.map(row=>({role:'user' as const,content:row.id})),()=>({prefix:[],suffix:[]}))).rejects.toThrow('mapping')
  const next=await prepare('after-unlink');expect(JSON.stringify(next.messages)).not.toContain('PRIVATE_INJECTED_BEFORE_UNLINK')
  await expect(prepare('before-unlink')).rejects.toThrow('mapping')
})


it('abandons all pending work only in the failing namespace, preserves evidence and accepts a fresh request',async()=>{
  let fail=true
  const f=fixture(kind=>{
    if(kind==='short'){if(fail)return '{"type":"object","properties":{}}';return '{"items":[]}'}
    if(kind==='integrate')return '{"take":[]}'
    if(kind==='guidance')return '{"subjective":"Fresh guidance"}'
    return 'compact'
  })
  const through=f.append();const first=f.submit();f.append('b','b1','bob');const second=f.submit('B','b','b1')
  f.append('debug:x','debug1');const debug=f.submit('Debug','debug:x','debug1')
  const retained=f.store.db.prepare('SELECT body FROM persona_submissions WHERE id=?').get(first)!.body
  await expect(f.runtime.summarize('a',through,1100)).rejects.toThrow()
  expect(f.runtime.queue.state('main').generation).toBe(1)
  for(const id of [first,second])expect(f.store.db.prepare('SELECT state FROM persona_submissions WHERE id=?').get(id)!.state).toBe('discarded')
  expect(f.store.db.prepare('SELECT body FROM persona_submissions WHERE id=?').get(first)!.body).toBe(retained)
  expect(f.memory.pending('debug:x',16).map(x=>x.id)).toEqual([debug])
  expect(f.store.db.prepare('SELECT count(*) n FROM messages').get()!.n).toBe(6)
  expect(f.submit()).toBe(first);expect(f.memory.pending('main',16)).toHaveLength(0)
  expect(f.runtime.scan('a','short',1200)).toMatchObject({covered:0,discardedThrough:through,pending:[]})
  fail=false;const fresh=f.append('a','fresh','alice',1201)
  await f.runtime.summarize('a',fresh,1202)
  await f.runtime.integrate('main',f.memory.pending('main',16),1203)
  await f.runtime.guide('a',fresh,1204)
  expect(f.memory.currentGuidance('a',1204)?.subjective).toBe('Fresh guidance')
  expect(f.runtime.queue.state('main').generation).toBe(1)
  const q=f.runtime.queue.state('main');expect(f.runtime.queue.reset('main',0,null,'LATE_FAILURE',1300)).toBe(false)
  expect(f.runtime.queue.state('main')).toEqual(q)
})

it.each(['not-json','{"items":[],"messages":[]}','{"$schema":"echo","items":[]}'])('retires invalid output %s once and does not poll it again',async raw=>{
  const f=fixture(()=>raw);const through=f.append();await expect(f.runtime.summarize('a',through,1100)).rejects.toThrow()
  const count=f.calls.length;expect(count).toBe(2)
  for(let n=0;n<4;n++){f.runtime.tick(1200+n);await f.runtime.settled()}
  expect(f.calls).toHaveLength(count)
  expect(f.runtime.queue.state('main').generation).toBe(1)
  expect(JSON.parse(String(f.store.db.prepare('SELECT body FROM persona_jobs').get()!.body)).raw).toBeUndefined()
})

it('normalizes only the controller-confirmed self account and rejects a foreign account',async()=>{
  let account='bot',source='out'
  const f=fixture(()=>JSON.stringify({items:[{channel:'subjective',subject:{kind:'account',platform:'qq',account},kind:'mood',content:'calm',epistemic:'confirmed',status:'active',sources:[source]}]}))
  let through=f.append('a','out','unused',1001,'out');await f.runtime.summarize('a',through,1100)
  expect(f.memory.pending('main',16)[0]!.candidates[0]!.value.subject).toEqual({kind:'self'})
  account='foreign';source='out2';through=f.append('a',source,'unused',1101,'out')
  await expect(f.runtime.summarize('a',through,1200)).rejects.toThrow()
  expect(f.runtime.queue.state('main').generation).toBe(1)
})

it('keeps late successful and failed results out of a replacement queue',async()=>{
  let release!:(text:string)=>void
  const f=fixture(()=>new Promise<string>(resolve=>{release=resolve}))
  const through=f.append(),pending=f.runtime.summarize('a',through,1100)
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT id FROM persona_jobs').get()).toBeDefined())
  const id=String(f.store.db.prepare('SELECT id FROM persona_jobs').get()!.id)
  expect(f.runtime.queue.reset('main',0,id,'MODEL_OUTCOME_UNKNOWN',1101)).toBe(true)
  f.append('a','fresh','alice',1102);const fresh=f.submit('Fresh','a','fresh')
  release('{"items":[]}');await expect(pending).rejects.toThrow('abandoned')
  expect(f.runtime.queue.state('main').generation).toBe(1)
  expect(f.memory.pending('main',16).map(x=>x.id)).toEqual([fresh])
  const job=f.store.db.prepare('SELECT state,body FROM persona_jobs WHERE id=?').get(id)!
  expect(job.state).toBe('failed_unknown');expect(String(job.body)).toContain('raw')
})

it('defers expired guidance until an admitted reply and preserves the earlier frozen projection',async()=>{
  const f=fixture();const through=f.append();f.submit();await f.runtime.summarize('a',through,1050)
  await f.runtime.integrate('main',f.memory.pending('main',16),1100)
  const item=f.memory.continuity.get(String(f.memory.facts('a',1100).items[0]!.id))!
  f.memory.continuity.commit('main','mood',[{id:item.id,revision:item.revision,value:{...item.value,kind:'mood',content:'calm'}}],1100)
  await f.runtime.guide('a',through,1100)
  const frozen=f.memory.projection('a',1100)
  expect(f.memory.guidanceValidity('a',7201101)).toBe('expired')
  f.runtime.tick(7201101);await f.runtime.settled()
  expect(f.memory.guidance('a')?.revision).toBe(1)
  await f.runtime.beforeReply('a','after-mood-expiry',through,7201101)
  expect(f.memory.guidance('a')?.revision).toBe(2)
  expect(f.memory.currentGuidance('a',7201101)).not.toBeNull()
  expect(f.memory.projection('a',7201101)?.id).not.toBe(frozen?.id)
  const count=f.calls.length;f.runtime.tick(7201102);await f.runtime.settled();expect(f.calls).toHaveLength(count)
})

it('keeps a failed compaction quiet until a newer successful persona revision',async()=>{
  const f=fixture(kind=>{if(kind==='compact')throw new Error('unavailable');if(kind==='short')return '{"items":[]}';if(kind==='integrate')return '{"take":[]}';return '{"subjective":"calm"}'})
  f.store.saveSettings({...f.store.settings(),personaMemory:{...f.store.settings().personaMemory,retainedMessages:2,refreshAtMessages:4}})
  f.fillWindow(5)
  await expect(f.runtime.compact('main','a')).rejects.toThrow('unavailable')
  f.runtime.tick(1100);await f.runtime.settled();expect(f.calls.filter(c=>c.kind==='compact')).toHaveLength(1)
  const seq=f.append('a','next','alice',1200);await f.runtime.summarize('a',seq,1201)
  f.submit('Newer evidence','a','next');await f.runtime.integrate('main',f.memory.pending('main',16),1202)
  await expect(f.runtime.compact('main','a')).rejects.toThrow('unavailable')
  expect(f.calls.filter(c=>c.kind==='compact')).toHaveLength(2)
})

it('keeps a normally cancelled in-flight task for response recovery without abandoning the queue',async()=>{
  let release!:(text:string)=>void
  const f=fixture(()=>new Promise<string>(resolve=>{release=resolve}));const through=f.append();const work=f.runtime.summarize('a',through,1100).catch(()=>undefined)
  await vi.waitFor(()=>expect(release).toBeTypeOf('function'));const closing=f.runtime.close();release('{"items":[]}');await closing;await work
  expect(f.runtime.queue.state('main').generation).toBe(0)
  expect(f.runtime.queue.discarded('a')).toBe(0)
  expect(f.store.db.prepare('SELECT state FROM persona_jobs').get()!.state).toBe('running')
})

it('records the version actually included in a retained Chat request independently of generation',async()=>{
  const f=fixture();f.append();f.submit();await f.runtime.integrate('main',f.memory.pending('main',16),1100);await f.runtime.guide('a',1,1100)
  const call=f.store.reserveCall('chat'),projection=f.memory.projection('a',1101)!
  f.store.finishCall(call,'started',{request:{messages:[projection.projection]}});f.memory.recordInjection('a',call)
  f.store.finishCall(call,'completed',{request:{messages:[projection.projection]}})
  const status=f.memory.status().guidance.find(x=>x.conversation==='a')!
  expect(status.validity).toBe('valid');expect(status.injection).toMatchObject({revision:1,state:'completed'})
  expect(JSON.stringify(f.memory.status())).not.toContain('Respect the current relationship')
})

it('stops production persona work on an unclassified host failure',async()=>{
  const f=fixture();let count=0
  const restored=new PersonaRuntime(f.store,new SqliteMetadata(f.store.db),{execute:async()=>{count++;throw new BotError('MODEL_TEST_FAILURE','failed')}},()=>true)
  dispose.push(()=>restored.close());const through=f.append()
  await expect(restored.summarize('a',through,1100)).rejects.toThrow('failed')
  expect(count).toBe(1);expect(restored.queue.state('main').generation).toBe(1)
  restored.tick(1200);await restored.settled();expect(count).toBe(1)
})


it('refreshes withdrawn support at the next admitted reply even when the newest row is a system notice',async()=>{
  const f=fixture(),through=f.append();f.submit();await f.runtime.summarize('a',through,1050)
  await f.runtime.integrate('main',f.memory.pending('main',16),1100);await f.runtime.guide('a',through,1100)
  f.store.append({id:'system-notice',conversation:'a',selfId:'bot',sender:'bot',name:'Miku',time:1200,direction:'out',segments:[{type:'system',data:{text:'not a new interaction'}}]})
  const item=f.memory.continuity.get(String(f.memory.facts('a',1200).items[0]!.id))!
  f.memory.continuity.commit('main','withdraw-with-notice',[{id:item.id,revision:item.revision,value:{...item.value,status:'withdrawn'}}],1200)
  f.runtime.tick(1201);await f.runtime.settled()
  expect(f.memory.guidance('a')!.revision).toBe(1)
  await f.runtime.beforeReply('a','withdrawn-support-reply',f.store.messageSequence('a'),1201)
  expect(f.memory.guidance('a')!.revision).toBe(2)
  expect(f.runtime.scan('a','short',1202).pending).toHaveLength(0)
  const count=f.calls.length;f.runtime.tick(1203);await f.runtime.settled();expect(f.calls).toHaveLength(count)
})


it('repairs a persona output once before retiring any namespace work',async()=>{
  let attempts=0
  const f=fixture((_kind,messages)=>{
    attempts++
    if(attempts===1)return 'not-json'
    expect(f.runtime.queue.state('main').generation).toBe(0)
    expect(f.memory.pending('main',16)).toHaveLength(1)
    expect(String(messages.at(-1)!.content)).toContain('valid complete JSON')
    expect(String(messages.at(-1)!.content)).not.toContain('is_main_text')
    return '{"items":[]}'
  })
  const through=f.append();f.submit()
  await f.runtime.summarize('a',through,1100)
  expect(attempts).toBe(2);expect(f.runtime.queue.state('main').generation).toBe(0)
  expect(f.store.db.prepare("SELECT state FROM persona_jobs WHERE kind='short'").get()!.state).toBe('completed')
})
