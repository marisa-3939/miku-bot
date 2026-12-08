/** Full grouped person/event/summary work uses durable leases beside a foreground reply. */
import {afterEach,expect,it,vi} from 'vitest'
import {Store} from '../../src/store.ts'
import {SqliteMetadata} from '../../src/metadata.ts'
import {ModelAvailability} from '../../src/model-state.ts'
import {RoleDispatcher} from '../../src/role-dispatcher.ts'
import {MemoryRuntime} from '../../src/memory-runtime.ts'
import {createChatGenerator} from '../../src/chat-agent.ts'
import {AttachmentStore} from '../../src/attachments.ts'
import {WindowRefresh,windowRefreshFor} from '../../src/window-refresh.ts'
import type {AgentRunner} from '../../src/agent-runner.ts'
import {chatDeliverySchema,deliverChatBatch} from '../../src/chat-delivery.ts'

const cleanups:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const cleanup of cleanups.splice(0))await cleanup()})

function fixture() {
  const store=new Store(':memory:'),metadata=new SqliteMetadata(store.db),conversation='qq:100:group:1'
  store.saveSettings({...store.settings(),enabled:true,chatContext:{retainedMessages:6,refreshAtMessages:8},
    personMemory:{...store.settings().personMemory,batchPeople:1},chatRetry:{offsetsMs:[1,2,3]}})
  store.db.prepare('INSERT INTO memory_contexts VALUES(?,?,?,?,?,?)').run(conversation,'fixture','qq','group','1','fixture')
  const availability=new ModelAvailability(metadata,[store.settings().chatInference.chat.model],{quotaCooldownMs:1,listingRefreshMs:1,missingRefreshMs:1,gatewayCooldownMs:1})
  let release!:()=>void,blocked=true,failOne=false,failedPerson:string|undefined,active=0,maximum=0,index=0,dispatch=0,pauseNext=false
  const gate=new Promise<void>(resolve=>{release=resolve})
  const seen:string[]=[]
  const execute:AgentRunner['execute']=async(run,options,_input,signal)=>{
    const lease=run.lease(options);lease.beforeInference?.()
    const request=await lease.prepare({model:run.snapshot.model,messages:[]})
    lease.reserve();lease.record('request',request)
    if(pauseNext&&run.snapshot.inference!.function==='chat'){pauseNext=false;await windowRefreshFor(store)!.close()}
    const fn=run.snapshot.inference!.function
    if(fn!=='chat'){
      active++;maximum=Math.max(maximum,active)
      if(blocked)await Promise.race([gate,new Promise<never>((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))])
      active--
    }
    let text=''
    if(fn==='personSummary') {
      const candidates=store.db.prepare("SELECT body FROM memory_tasks WHERE kind='person'").all().map(row=>JSON.parse(String(row.body)))
        .find(body=>body.messages.at(-1).content===request.messages.at(-1)!.content).candidates as {person:string}[]
      failedPerson??=candidates[0]!.person
      if(failOne&&candidates[0]!.person===failedPerson){lease.record('failed',{code:'fixture_invalid_json'});throw new Error('fixture_invalid_json')}
      seen.push(candidates[0]!.person)
      text=JSON.stringify({people:candidates.map(value=>({person:value.person,description:'Fixture description',impression:'Fixture impression',recentChange:'Fixture change'}))})
    } else if(fn==='eventExtraction')text=JSON.stringify({create:[],update:[],withdraw:[]})
    else if(fn==='chat')text=JSON.stringify({is_main_text:true,reply:{version:'miku-memory-v1',reply:{version:'qq-reply-v2',brief:'Fixture',replyToTrigger:false,messages:[{segments:[{type:'text',text:'hello'}]}]},memoryActions:{thaw:[]}}})
    else text='Fixture summary'
    lease.record('response',{choices:[{finish_reason:'stop',message:{content:text}}]});run.complete();return text
  }
  const dispatcher=new RoleDispatcher(availability,{execute},Array.from({length:5},()=>({execute})))
  const memory=new MemoryRuntime(store,metadata,dispatcher,()=>true)
  let generate=createChatGenerator(store,metadata,new AttachmentStore(store,'unused-fixture-media'),dispatcher,8,()=>true,memory)
  const append=(count:number)=>{for(let n=0;n<count;n++){index++;store.append({id:String(index),conversation,selfId:'100',sender:String(200+index),name:`Fixture ${index}`,time:index,direction:'in',segments:[{type:'text',data:{text:'A meaningful fixture message. '.repeat(5)}}]})}}
  const reply=async()=>{
    const id=`group-dispatch-${++dispatch}`,signal=new AbortController().signal
    const output=await generate(conversation,signal,id)
    store.db.prepare('INSERT INTO chat_deliveries VALUES(?,?,?,?,?)').run(id,conversation,0,'ready',JSON.stringify(chatDeliverySchema.parse({
      dispatchId:id,ids:[id],target:'1',type:'group',mention:false,version:null,minimumDelayMs:0,maximumDelayMs:0,
      items:[{text:'hello',state:'pending',nextAt:null,messageId:null}],
    })))
    await deliverChatBatch(store,{kind:'local',selfId:'100',owns:()=>true,allowed:()=>true},id,signal)
    store.closeChatTurn(id);windowRefreshFor(store)!.tick()
    return output
  }
  cleanups.push(async()=>{blocked=false;release();memory.close();await windowRefreshFor(store)!.close();await dispatcher.close();store.close()})
  return {store,conversation,append,reply,seen,pause:()=>{pauseNext=true},restart:()=>{new WindowRefresh(store,metadata,dispatcher,()=>true,memory);generate=createChatGenerator(store,metadata,new AttachmentStore(store,'unused-fixture-media'),dispatcher,8,()=>true,memory);windowRefreshFor(store)!.tick()},max:()=>maximum,active:()=>active,unblock:()=>{blocked=false;release()},fail:(value:boolean)=>{failOne=value}}
}

it('runs five real person batches beside foreground Chat and commits all child kinds',async()=>{
  const f=fixture();f.append(2);await f.reply();f.append(7);await f.reply()
  await vi.waitFor(()=>expect(f.active()).toBe(5))
  expect(f.store.db.prepare('SELECT count(*) n FROM window_refresh_tasks').get()?.n).toBe(7)
  expect(f.store.visibleContext(f.conversation)).toHaveLength(7)
  f.append(1);await expect(f.reply()).resolves.toHaveProperty('messages')
  f.unblock()
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()?.state).toBe('ready'))
  expect(f.max()).toBe(5);expect(f.store.db.prepare('SELECT count(*) n FROM person_memories').get()?.n).toBe(5)
  expect(f.store.db.prepare("SELECT count(*) n FROM memory_tasks WHERE kind='extract' AND state='completed'").get()?.n).toBe(1)
  const states=f.store.db.prepare('SELECT kind,state FROM window_refresh_tasks').all()
  expect(states.every(row=>row.state==='completed')).toBe(true)
  f.append(1);await f.reply();expect(f.store.visibleContext(f.conversation)).toHaveLength(7)
},15000)

it('freezes unfinished siblings, retains successful people, and manual recovery skips completed tasks',async()=>{
  const f=fixture();f.append(2);await f.reply();f.fail(true);f.append(7);await f.reply();f.unblock()
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()?.state).toBe('frozen'),{timeout:10000})
  await vi.waitFor(()=>expect(f.active()).toBe(0))
  const completed=[...f.seen],group=String(f.store.db.prepare('SELECT id FROM window_refresh_groups').get()!.id)
  expect(completed.length).toBeGreaterThan(0)
  expect(f.store.db.prepare('SELECT count(*) n FROM person_memories').get()?.n).toBe(completed.length)
  await f.reply()
  const generation=f.store.db.prepare('SELECT generation FROM chat_windows').get()?.generation
  f.fail(false);windowRefreshFor(f.store)!.retry(group)
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()?.state).toBe('ready'))
  for(const person of completed)expect(f.seen.filter(value=>value===person)).toHaveLength(1)
  expect(f.store.db.prepare('SELECT generation FROM chat_windows').get()?.generation).toBe(generation)
},15000)

it('rolls nested identity writes back with the outer request checkpoint',()=>{
  const store=new Store(':memory:')
  try{
    expect(()=>store.transaction(()=>{store.setMeta('outer','retained only on commit');store.transaction(()=>store.setMeta('inner','same checkpoint'));throw new Error('fixture rollback')})).toThrow('fixture rollback')
    expect(store.getMeta('outer',null)).toBeNull();expect(store.getMeta('inner',null)).toBeNull()
    store.transaction(()=>{store.setMeta('outer','committed');try{store.transaction(()=>{store.setMeta('inner','rolled back');throw new Error('inner failure')})}catch{ /* Keep the outer checkpoint. */ }})
    expect(store.getMeta('outer',null)).toBe('committed');expect(store.getMeta('inner',null)).toBeNull()
  }finally{store.close()}
})

it('a new owner publishes the acknowledged sliding window without replaying its triggering Chat call',async()=>{
  const f=fixture();f.append(2);await f.reply();f.pause();f.append(7);await f.reply()
  const call=f.store.db.prepare('SELECT id,body FROM calls ORDER BY rowid DESC LIMIT 1').get()!
  expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()).toBeUndefined()
  expect(f.store.db.prepare('SELECT count(*) n FROM chat_reply_receipts').get()?.n).toBe(2)
  f.restart();f.unblock()
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()?.state).toBe('ready'))
  expect(f.store.db.prepare('SELECT body FROM calls WHERE id=?').get(String(call.id))?.body).toBe(call.body)
  expect(f.store.db.prepare("SELECT count(*) n FROM calls WHERE json_extract(body,'$.inference.function')='chat'").get()?.n).toBe(2)
})

it('shutdown settles owned analysis and restart freezes unknown calls without replay',async()=>{
  const f=fixture();f.append(2);await f.reply();f.append(7);await f.reply()
  await vi.waitFor(()=>expect(f.active()).toBe(5))
  const calls=f.store.db.prepare('SELECT count(*) n FROM calls').get()?.n
  await windowRefreshFor(f.store)!.close()
  f.restart()
  await vi.waitFor(()=>expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()?.state).toBe('frozen'))
  expect(f.store.db.prepare('SELECT count(*) n FROM calls').get()?.n).toBe(calls)
  expect(String(f.store.db.prepare('SELECT error FROM window_refresh_groups').get()?.error)).toContain('UNKNOWN')
})
