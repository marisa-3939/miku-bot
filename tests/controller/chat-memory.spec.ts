import { GatewayFailure } from '../../src/scheduler.ts'
/** Acknowledged slides use real request checkpoints while foreground Chat continues. */
import {afterEach,expect,it,vi} from 'vitest'
import {Store} from '../../src/store.ts'
import {SqliteMetadata} from '../../src/metadata.ts'
import {AttachmentStore} from '../../src/attachments.ts'
import {createChatGenerator} from '../../src/chat-agent.ts'
import {createMikuChatPreset} from '../../src/miku-chat-preset.ts'
import {readChatMemory} from '../../src/chat-memory.ts'
import {WindowRefresh,windowRefreshFor} from '../../src/window-refresh.ts'
import type {NativeMessage} from '../../src/conversation-context.ts'
import type {RoleDispatcher} from '../../src/role-dispatcher.ts'
import {chatDeliverySchema,deliverChatBatch} from '../../src/chat-delivery.ts'

const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const close of cleanup.splice(0))await close();vi.useRealTimers();vi.unstubAllEnvs()})
function fixture(context={retainedMessages:2,refreshAtMessages:4},maximumRequestBytes?:number) {
  vi.stubEnv('TZ','UTC');vi.useFakeTimers();vi.setSystemTime(100000)
  const store=new Store(':memory:'),conversation='internal:companion',preset=createMikuChatPreset()
  store.db.prepare('INSERT INTO memory_contexts VALUES(?,?,?,?,?,?)').run(conversation,'fixture','fixture','private','200','fixture')
  store.saveSettings({...store.settings(),enabled:true,chatContext:context,chatRequestBudget:1,chatPresets:{activeId:preset.id,presets:[preset]}})
  let index=0,dispatch=0,failures=0,blocked=false
  const releases:(()=>void)[]=[], requests:{kind:string;messages:NativeMessage[]}[]=[]
  const execute:Pick<RoleDispatcher,'execute'>['execute']=async(run,options,_input,signal)=>{
    const lease=run.lease(options);lease.beforeInference?.()
    const request=await lease.prepare({model:run.snapshot.model,messages:[]})
    const fn=run.snapshot.inference?.function,kind=fn==='historySummary'?'history':fn==='recentSummary'?'recent':'reply'
    requests.push({kind,messages:structuredClone(request.messages.map(message=>({...message,content:message.content??null})))})
    lease.reserve();lease.record('request',request)
    if(kind!=='reply'&&blocked)await new Promise<void>((resolve,reject)=>{
      const done=()=>{signal.removeEventListener('abort',cancel);resolve()}
      const cancel=()=>reject(signal.reason)
      releases.push(done);signal.addEventListener('abort',cancel,{once:true})
    })
    if(kind==='recent'&&failures-->0){lease.record('failed',{code:'fixture_invalid_json'});throw new GatewayFailure('gateway_http_error',undefined,503)}
    const text=kind==='reply'?JSON.stringify({is_main_text:true,reply:{brief:'fixture',messages:['hello']}}):`${kind}-${requests.length}`
    lease.record('response',{choices:[{finish_reason:'stop',message:{content:text}}]});run.complete();return text
  }
  const metadata=new SqliteMetadata(store.db)
  if(maximumRequestBytes!==undefined)new WindowRefresh(store,metadata,{execute},()=>true,undefined,maximumRequestBytes)
  const generate=createChatGenerator(store,metadata,new AttachmentStore(store,'unused-fixture-media'),{execute},8)
  cleanup.push(async()=>{blocked=false;for(const release of releases.splice(0))release();await windowRefreshFor(store)?.close();store.close()})
  const append=(count=1)=>{for(let n=0;n<count;n++){index++;store.append({id:String(index),conversation,selfId:'100',sender:'200',name:'Fixture',time:index,direction:'in',segments:[{type:'text',data:{text:`message-${index}`}}]})}}
  const reply=async()=>{
    const id=`dispatch-${++dispatch}`,signal=new AbortController().signal
    const output=await generate(conversation,signal,id)
    store.db.prepare('INSERT INTO chat_deliveries VALUES(?,?,?,?,?)').run(id,conversation,0,'ready',JSON.stringify(chatDeliverySchema.parse({
      dispatchId:id,ids:[id],target:'200',type:'private',mention:false,version:null,minimumDelayMs:0,maximumDelayMs:0,
      items:[{text:'hello',state:'pending',nextAt:null,messageId:null}],
    })))
    await deliverChatBatch(store,{kind:'local',selfId:'100',owns:()=>true,allowed:()=>true},id,signal)
    windowRefreshFor(store)!.tick()
    return output
  }
  return {store,conversation,requests,append,reply,
    flush:()=>vi.advanceTimersByTimeAsync(0),block:()=>{blocked=true},release:()=>{blocked=false;for(const release of releases.splice(0))release()},fail:(n:number)=>{failures=n}}
}

it('publishes only an acknowledged slide and lets foreground Chat continue while analysis waits',async()=>{
  const f=fixture();f.append(2);await f.reply();await f.flush()
  expect(f.store.db.prepare('SELECT count(*) n FROM window_refresh_groups').get()?.n).toBe(0)
  f.block();f.append(2);expect(await f.reply()).toEqual(['hello']);await f.flush()
  expect(f.requests.map(r=>r.kind)).toEqual(['reply','reply','recent'])
  const group=f.store.db.prepare('SELECT state,cutoff,body FROM window_refresh_groups').get()!
  expect(group.state).toBe('running')
  const rows=JSON.parse(String(group.body)).input.rows
  expect(rows).toHaveLength(2);expect(rows.at(-1).message.direction).toBe('out')
  f.append(1);await f.reply()
  expect(f.store.visibleContext(f.conversation)).toHaveLength(3)
  f.release();await f.flush()
  expect(readChatMemory(f.store,f.conversation).recent.length).toBeGreaterThan(0)
})

it('shares the actual record prefix and installs committed summaries at a subsequent slide',async()=>{
  const f=fixture();f.append(2);await f.reply();f.append(3);await f.reply();await f.flush()
  const reply=f.requests.findLast(r=>r.kind==='reply')!,summary=f.requests.find(r=>r.kind==='recent')!
  const captured=f.store.db.prepare("SELECT body FROM chat_participation_requests WHERE dispatch='dispatch-2'").get()!
  const length=JSON.parse(String(captured.body)).prefixLength
  expect(summary.messages.slice(0,length)).toEqual(reply.messages.slice(0,length))
  expect(readChatMemory(f.store,f.conversation).recent).toHaveLength(1)
  const old=JSON.parse(String(f.store.db.prepare('SELECT body FROM chat_window_memories ORDER BY generation LIMIT 1').get()?.body))
  expect(old.recent).toEqual([])
  const generation=f.store.db.prepare('SELECT generation FROM chat_windows').get()!.generation
  await f.reply()
  expect(f.store.db.prepare('SELECT generation FROM chat_windows').get()!.generation).toBe(generation)
  f.append(1);await f.reply()
  const current=f.requests.findLast(r=>r.kind==='reply')!.messages
  expect(current.some(m=>String(m.content).includes('recent-'))).toBe(true)
  expect(f.store.visibleContext(f.conversation)).toHaveLength(3)
})

it('keeps seven acknowledged packs and honors the history-to-recent dependency',async()=>{
  const f=fixture();f.append(2);await f.reply()
  for(let n=1;n<=7;n++){f.append(3);await f.reply();await f.flush();expect(readChatMemory(f.store,f.conversation).recent).toHaveLength(n)}
  f.append(3);await f.reply();await f.flush()
  expect(f.requests.slice(-3).map(r=>r.kind)).toEqual(['reply','history','recent'])
  const memory=readChatMemory(f.store,f.conversation)
  expect(memory.history).toMatch(/^history-/);expect(memory.recent).toHaveLength(1)
  const [history,recent]=f.requests.slice(-2)
  expect(recent!.messages.slice(0,-2)).toEqual(history!.messages)
},15000)

it('retries background work finitely and recovers a frozen pack without rewriting Chat',async()=>{
  const f=fixture();f.append(2);await f.reply();f.fail(4);f.append(3)
  expect(await f.reply()).toEqual(['hello']);await f.flush()
  await vi.advanceTimersByTimeAsync(60000)
  const group=f.store.db.prepare('SELECT id,state FROM window_refresh_groups').get()!
  expect(group.state).toBe('frozen')
  expect(f.requests.filter(r=>r.kind==='recent')).toHaveLength(4)
  await f.reply();const frozen=f.store.chatTurnContext('dispatch-3')
  windowRefreshFor(f.store)!.retry(String(group.id));await f.flush()
  expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()?.state).toBe('ready')
  expect(readChatMemory(f.store,f.conversation).recent).toHaveLength(1)
  expect(f.store.chatTurnContext('dispatch-3')).toEqual(frozen)
})

it('invalidates pending analysis on clear and rejects its late response',async()=>{
  const f=fixture();f.append(2);await f.reply();f.block();f.append(3);await f.reply();await f.flush()
  f.store.clearContext(f.conversation);f.release();await f.flush()
  expect(readChatMemory(f.store,f.conversation)).toEqual({history:null,recent:[],gaps:[]})
  expect(f.store.db.prepare('SELECT count(*) n FROM window_refresh_groups').get()?.n).toBe(0)
})

it.each(['cutoff','generation'] as const)('blocks recovery and manual retry with a mismatched frozen %s',async mismatch=>{
  const f=fixture();f.append(2);await f.reply();f.append(3);await f.reply();await f.flush()
  const group=f.store.db.prepare('SELECT id,generation,cutoff FROM window_refresh_groups').get()!
  const before=f.store.db.prepare('SELECT revision,body FROM chat_memory').get()
  const calls=f.store.db.prepare('SELECT id,body FROM calls ORDER BY rowid').all()
  const jobs=f.store.db.prepare("SELECT id,body FROM chat_jobs WHERE kind='recent'").all()
  const id=String(group.id)
  if(mismatch==='cutoff') {
    // The preceding inbound record has no receipt, even though the correct reply still exists.
    const cutoff=Number(group.cutoff)-1
    f.store.db.prepare("UPDATE window_refresh_groups SET cutoff=?,body=json_set(body,'$.input.through',?),state='queued' WHERE id=?")
      .run(cutoff,cutoff,id)
  } else {
    f.store.db.prepare("UPDATE window_refresh_groups SET generation=generation+1,state='queued' WHERE id=?").run(id)
  }
  f.store.db.prepare("UPDATE window_refresh_tasks SET state='running' WHERE group_id=? AND kind='recent'").run(id)
  const owner=windowRefreshFor(f.store)!
  owner.tick();await f.flush()
  expect(f.store.db.prepare('SELECT state,error FROM window_refresh_groups WHERE id=?').get(id))
    .toEqual({state:'frozen',error:'PARTICIPATION_REQUIRED'})
  expect(()=>owner.retry(id)).toThrow(expect.objectContaining({code:'PARTICIPATION_REQUIRED'}))
  expect(f.store.db.prepare('SELECT revision,body FROM chat_memory').get()).toEqual(before)
  expect(f.store.db.prepare('SELECT id,body FROM calls ORDER BY rowid').all()).toEqual(calls)
  expect(f.store.db.prepare("SELECT id,body FROM chat_jobs WHERE kind='recent'").all()).toEqual(jobs)
})

it('retains a received response without committing memory when the exact receipt disappears in flight',async()=>{
  const f=fixture();f.append(2);await f.reply();f.block();f.append(3);await f.reply();await f.flush()
  const group=f.store.db.prepare('SELECT cutoff,state FROM window_refresh_groups').get()!
  expect(group.state).toBe('running')
  f.store.db.prepare('DELETE FROM chat_reply_receipts WHERE seq=?').run(Number(group.cutoff))
  f.release();await f.flush()
  expect(f.store.db.prepare('SELECT state,error FROM window_refresh_groups').get())
    .toEqual({state:'frozen',error:'PARTICIPATION_REQUIRED'})
  expect(f.requests.filter(request=>request.kind==='recent')).toHaveLength(1)
  expect(f.store.db.prepare("SELECT body FROM calls WHERE json_extract(body,'$.inference.function')='recentSummary'").get()?.body)
    .toEqual(expect.stringContaining('recent-'))
  expect(readChatMemory(f.store,f.conversation)).toMatchObject({history:null,recent:[]})
})

it('bounds a 257-record span before Chat and writes one recent-128 pack after delivery',async()=>{
  const f=fixture({retainedMessages:128,refreshAtMessages:256})
  f.append(128);await f.reply();f.block();f.append(128);await f.reply();await f.flush()
  const entries=JSON.parse(String(f.store.db.prepare('SELECT body FROM chat_window_entries').get()!.body))
  expect(entries.filter((entry:{kind:string})=>entry.kind==='message')).toHaveLength(128)
  expect(f.store.visibleContext(f.conversation)).toHaveLength(129)
  const input=JSON.parse(String(f.store.db.prepare('SELECT body FROM window_refresh_groups').get()!.body)).input
  expect(input.rows).toHaveLength(128)
  expect(input.rows.at(-1).message.direction).toBe('out')
  f.release();await f.flush()
  expect(f.requests.filter(r=>r.kind==='recent')).toHaveLength(1)
  expect(f.store.db.prepare('SELECT count(*) n FROM messages').get()!.n).toBe(258)
})

it('bounds later Chat while earlier acknowledged analysis settles against its frozen snapshot',async()=>{
  const f=fixture(undefined,5000);f.append(2);await f.reply();f.block();f.append(3);await f.reply();await f.flush()
  const group=f.store.db.prepare('SELECT id,state FROM window_refresh_groups').get()!
  expect(group.state).toBe('running')
  f.append(100);expect(await f.reply()).toEqual(['hello'])
  expect(f.store.visibleContext(f.conversation)).toHaveLength(3)
  expect(readChatMemory(f.store,f.conversation).gaps.some(gap=>gap.reason==='PARTICIPATION_WINDOW_JUMP')).toBe(true)
  const request=f.store.chatTurnContext('dispatch-3')
  f.release();await f.flush()
  expect(f.store.chatTurnContext('dispatch-3')).toEqual(request)
  expect(f.store.db.prepare('SELECT count(*) n FROM messages WHERE conversation=?').get(f.conversation)?.n).toBe(108)
})

it('cancels disabled conversation analysis and rejects already-dispatched late results',async()=>{
  const f=fixture();f.append(2);await f.reply();f.block();f.append(3);await f.reply();await f.flush()
  const before=readChatMemory(f.store,f.conversation)
  f.store.saveSettings({...f.store.settings(),enabled:false});windowRefreshFor(f.store)!.tick()
  expect(f.store.db.prepare('SELECT state FROM window_refresh_groups').get()?.state).toBe('cancelled')
  f.release();await f.flush()
  expect(readChatMemory(f.store,f.conversation)).toEqual(before)
  expect(before.recent).toEqual([])
})
