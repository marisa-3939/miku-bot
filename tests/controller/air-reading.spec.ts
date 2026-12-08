/** Deterministic admission races exercise the production scheduler and acknowledgment transactions. */
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../../src/store.ts'
import { BehaviorRuntime } from '../../src/behavior.ts'
import { AirReading, quietDelay } from '../../src/air-reading.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { ConversationChat, type ChatGenerator } from '../../src/chat-engine.ts'
import { deliverChatBatch } from '../../src/chat-delivery.ts'
import { BotError } from '../../src/config.ts'
import { RoleWaiting } from '../../src/role-dispatcher.ts'
import type { ChoiceResult } from '../../src/behavior-score.ts'
import type { ConversationId, ParticipantId, AdapterId, MessageId } from '../../src/chat-platform.ts'

const cleanup:(()=>void|Promise<void>)[]=[]
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();vi.useRealTimers()})
const high:ChoiceResult={quality:{meaningless:0,junk:0,advertisement:0,chat:0,important:1},intent:{no:0,maybe:0,yes:0,important:1},quietMs:0,evidence:null}
const low:ChoiceResult={...high,quality:{meaningless:0,junk:0,advertisement:1,chat:0,important:0},intent:{no:1,maybe:0,yes:0,important:0}}
function fixture(scene:'owner_private'|'other_private'|'group'|'social'='group',judge:(current:string)=>Promise<ChoiceResult>=async()=>high) {
  vi.useFakeTimers();vi.setSystemTime(new Date(2026,10,1,12))
  const store=new Store(':memory:');cleanup.push(()=>store.close())
  const conversation=(scene==='owner_private'?'internal:companion':`test:${scene}`) as ConversationId
  store.db.prepare("INSERT INTO companion_conversations(id,adapter,state,name,created_at,body) VALUES(?,'internal','active','Air',0,'{}')").run(conversation)
  const identities=new MemoryIdentities(store)
  identities.register({conversation,namespace:'main',platform:'test',kind:scene==='group'?'group':scene==='social'?'social':'private',peer:'peer',adapter:'internal'})
  if(scene==='owner_private')identities.owner('main','test','peer')
  store.saveSettings({...store.settings(),enabled:true})
  let allowed=true,calls=0,generated=0
  const runtime=new BehaviorRuntime(store,{judge:async input=>{calls++;return judge(input.current)}},()=>allowed,()=>{},Date.now,()=>.5)
  cleanup.push(()=>runtime.close())
  const generate:ChatGenerator=async()=>{generated++;return ['received']}
  const chat=new ConversationChat(store,generate,{kind:'local',selfId:'bot',owns:()=>true,allowed:()=>allowed},{allowed:()=>allowed})
  cleanup.push(()=>chat.close())
  const input=(id:string,sender:string,directed=false)=>{
    chat.admit({adapter:'test' as AdapterId,conversation,id:id as MessageId,participant:sender as ParticipantId,role:'user',name:sender,time:Date.now(),
      segments:[{type:'text',data:{text:id}},...(directed?[{type:'at',data:{qq:'bot'}}]:[])]},'bot' as ParticipantId,{target:sender,type:scene==='group'?'group':'private',mention:directed})
  }
  const task=(id:string,trigger='timer')=>store.db.prepare("INSERT INTO tasks VALUES(?,?,'queued',1,?,NULL,NULL)").run(id,conversation,JSON.stringify({target:'peer',type:'private',mention:false,messageIds:[],behavior:{trigger,opportunity:id}}))
  return {store,conversation,runtime,chat,generate,input,task,calls:()=>calls,generated:()=>generated,disable:()=>{allowed=false}}
}
it('takes the longer quiet delay within the five-second protocol range',()=>{
  expect(quietDelay(1500,4000)).toBe(4000)
  expect(quietDelay(3000,1000)).toBe(3000)
  expect(quietDelay(5000,5000)).toBe(5000)
})
it('retains social coalescing and does not apply the judged quiet delay',async()=>{
  const f=fixture('social',async()=>({...high,quietMs:5000}))
  f.input('one','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(1499)
  expect(f.calls()).toBe(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.calls()).toBe(1);expect(f.generated()).toBe(1)
})
it('uses other-private quiet waiting without owner penalties or group attention',async()=>{
  const f=fixture('other_private');f.input('one','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(1999);expect(f.generated()).toBe(0)
  await vi.advanceTimersByTimeAsync(1);expect(f.generated()).toBe(1)
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'behavior.air.attention.%' OR key LIKE 'behavior.air.owner.%'").get()?.n).toBe(0)
})
it('counts acknowledged owner bubbles, excludes plans and preserves a reset against late acknowledgments',()=>{
  const f=fixture('owner_private'),air=f.runtime.air
  f.task('timer');air.bind(f.conversation,'timer')
  for(let i=0;i<4;i++)air.bubble(f.conversation,'timer',`timer:${i}`)
  air.bubble(f.conversation,'timer','timer:0')
  expect(air.owner(f.conversation).bubbles).toBe(4)
  f.task('plan','plan');air.bind(f.conversation,'plan');air.bubble(f.conversation,'plan','plan:0')
  expect(air.owner(f.conversation).bubbles).toBe(4)
  f.input('response','peer')
  air.bubble(f.conversation,'timer','timer:late')
  expect(air.owner(f.conversation).bubbles).toBe(0)
  expect(new AirReading(f.store).owner(f.conversation)).toEqual(air.owner(f.conversation))
})
it('applies the squared owner penalty only to automatic timers without a turn ceiling',async()=>{
  const f=fixture('owner_private')
  f.task('count');f.runtime.air.bind(f.conversation,'count')
  for(let i=0;i<4;i++)f.runtime.air.bubble(f.conversation,'count',`item:${i}`)
  f.task('next')
  expect(await f.runtime.beforeReply(f.conversation,'next',new AbortController().signal)).toBe('skipped')
  const decision=JSON.parse(String(f.store.db.prepare("SELECT body FROM behavior_decisions WHERE id='next'").get()?.body))
  expect(decision.unansweredOffset).toBe(2.4)
  f.task('plan','plan')
  expect(await f.runtime.beforeReply(f.conversation,'plan',new AbortController().signal)).toBeUndefined()
  f.input('new','peer');f.task('reset')
  expect(await f.runtime.beforeReply(f.conversation,'reset',new AbortController().signal)).toBeUndefined()
})
it('counts only the confirmed portion when a later bubble has an unknown result',async()=>{
  const f=fixture('owner_private');f.task('batch')
  const body={ids:['batch'],target:'peer',type:'private',mention:false,version:null,minimumDelayMs:0,maximumDelayMs:0,
    items:[0,1].map(()=>({text:'hello',state:'pending',nextAt:null,messageId:null}))}
  f.store.db.prepare('INSERT INTO chat_deliveries VALUES(?,?,0,?,?)').run('batch',f.conversation,'ready',JSON.stringify(body))
  let sent=0
  const work=deliverChatBatch(f.store,{kind:'external',selfId:'bot',owns:()=>true,allowed:()=>true,send:async()=>{if(++sent===2)throw new Error('lost acknowledgment');return 'sent-one'}},'batch',new AbortController().signal)
  const rejected=expect(work).rejects.toThrow('lost acknowledgment')
  await vi.advanceTimersByTimeAsync(0)
  await rejected
  expect(f.runtime.air.owner(f.conversation).bubbles).toBe(1)
  await deliverChatBatch(f.store,{kind:'local',selfId:'bot',owns:()=>true,allowed:()=>true},'batch',new AbortController().signal)
  expect(f.runtime.air.owner(f.conversation).bubbles).toBe(1)
  expect(f.store.db.prepare("SELECT state FROM chat_deliveries WHERE id='batch'").get()?.state).toBe('unknown')
})
it('settles A/B/C/D independently and credits each interaction once per completed batch',async()=>{
  const f=fixture('group',async current=>current.includes('"speaker":"B"')||current.includes('"speaker":"D"')?low:high)
  f.input('a','A',true);f.input('b','B',true);f.input('c','C');f.input('d','D')
  const prepared=f.runtime.incomingTurns.prepare(f.conversation,new AbortController().signal)
  await vi.advanceTimersByTimeAsync(3000)
  const admission=await prepared
  expect(admission?.messageIds).toEqual(['a','c'])
  expect(f.calls()).toBe(4)
  expect(f.store.db.prepare("SELECT state FROM tasks WHERE id=?").get(`${f.conversation}:b`)?.state).toBe('skipped')
  f.runtime.delivered(f.conversation,admission!.dispatch);f.runtime.delivered(f.conversation,admission!.dispatch)
  const cfg=f.store.settings().behavior.scenes.group.attention
  const states=['A','B','C','D'].map(participant=>f.runtime.air.attention(f.conversation,participant,cfg))
  expect(states.map(state=>state.heat)).toEqual([1.5,.5,1,0])
  expect(states.map(state=>state.fatigue)).toEqual([1,1,1,0])
  expect(f.runtime.instruction(f.conversation,admission!.dispatch)).toContain('"participant":"A"')
  expect(f.runtime.instruction(f.conversation,admission!.dispatch)).not.toContain('"participant":"B"')
})
it('warms, fatigues and recovers each group account without sharing attention across conversations',async()=>{
  const f=fixture(),cfg=f.store.settings().behavior.scenes.group.attention
  for(let i=0;i<4;i++)f.runtime.air.interaction(f.conversation,`warm:${i}`,'A',true,true)
  const warm=f.runtime.air.attention(f.conversation,'A',cfg)
  expect(f.runtime.air.offset(warm,cfg)).toBe(-.24)
  expect(f.runtime.air.offset(f.runtime.air.attention(f.conversation,'B',cfg),cfg)).toBe(0)
  expect(f.runtime.air.attention('different-group','A',cfg).heat).toBe(0)
  for(let i=4;i<16;i++)f.runtime.air.interaction(f.conversation,`warm:${i}`,'A',true,true)
  expect(f.runtime.air.offset(f.runtime.air.attention(f.conversation,'A',cfg),cfg)).toBeCloseTo(.96)
  await vi.advanceTimersByTimeAsync(3600000)
  expect(f.runtime.air.offset(f.runtime.air.attention(f.conversation,'A',cfg),cfg)).toBeCloseTo(-.00375)
})
it('uses a warm account threshold only for that account in the next batch',async()=>{
  const f=fixture('group',async()=>({...high,quality:{meaningless:.3,junk:0,advertisement:0,chat:.7,important:0},intent:{no:1,maybe:0,yes:0,important:0}}))
  for(let i=0;i<4;i++)f.runtime.air.interaction(f.conversation,`previous:${i}`,'A',true,true)
  f.input('one','A',true);f.input('two','B',true)
  const prepared=f.runtime.incomingTurns.prepare(f.conversation,new AbortController().signal)
  await vi.advanceTimersByTimeAsync(3000)
  expect((await prepared)?.messageIds).toEqual(['one'])
  const rows=f.store.db.prepare("SELECT body FROM behavior_decisions WHERE id LIKE 'air:%'").all().map(row=>JSON.parse(String(row.body)))
  expect(rows[0].attentionOffset).toBe(-.24);expect(rows[1].attentionOffset).toBe(0)
})
it('restores a persisted quiet deadline after runtime restart without rejudging unchanged input',async()=>{
  const f=fixture('owner_private');f.input('one','peer')
  const stop=new AbortController(),pending=f.runtime.incomingTurns.prepare(f.conversation,stop.signal)
  const rejected=expect(pending).rejects.toThrow('restart')
  await vi.advanceTimersByTimeAsync(700)
  stop.abort(new Error('restart'));await rejected;await f.runtime.close()
  let judgments=0
  const resumed=new BehaviorRuntime(f.store,{judge:async()=>{judgments++;return high}},()=>true,()=>{},Date.now,()=>.9)
  cleanup.push(()=>resumed.close())
  const next=resumed.incomingTurns.prepare(f.conversation,new AbortController().signal)
  await vi.advanceTimersByTimeAsync(800)
  expect((await next)?.messageIds).toEqual(['one'])
  expect(judgments).toBe(0)
})
it('cancels queued quiet input when its adapter stops',async()=>{
  const f=fixture();f.input('one','A');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(0)
  f.disable();f.runtime.invalidateTimers(f.conversation)
  await vi.advanceTimersByTimeAsync(5000)
  expect(f.generated()).toBe(0)
  expect(f.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(`${f.conversation}:one`)?.state).toBe('cancelled')
})
it('resumes admitted work after its first sender was rejected without rejudging or crediting twice',async()=>{
  const f=fixture('group',async current=>current.includes('"speaker":"A"')?low:high)
  f.input('one','A',true);f.input('two','B',true)
  const prepared=f.runtime.incomingTurns.prepare(f.conversation,new AbortController().signal)
  await vi.advanceTimersByTimeAsync(3000)
  expect((await prepared)?.messageIds).toEqual(['two'])
  await f.runtime.close()
  let repeated=0
  const resumed=new BehaviorRuntime(f.store,{judge:async()=>{repeated++;return high}},()=>true,()=>{},Date.now,()=>.5)
  cleanup.push(()=>resumed.close());f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(0)
  expect(repeated).toBe(0);expect(f.generated()).toBe(1)
  const cfg=f.store.settings().behavior.scenes.group.attention
  expect(resumed.air.attention(f.conversation,'B',cfg)).toMatchObject({heat:1.5,fatigue:1})
  expect(f.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(`${f.conversation}:one`)?.state).toBe('skipped')
})
it('stops failed persistent input rather than continuously retrying an invalid checkpoint',async()=>{
  const f=fixture();f.input('one','A')
  f.store.setMeta(`behavior.air.pending.${f.conversation}`,'invalid')
  f.store.setMeta('behavior.air.turn.invalid',{version:99})
  f.chat.wake(f.conversation);await vi.advanceTimersByTimeAsync(5000)
  expect(f.generated()).toBe(0);expect(f.calls()).toBe(0)
  expect(f.store.db.prepare('SELECT state,error FROM tasks WHERE id=?').get(`${f.conversation}:one`)).toMatchObject({state:'failed',error:'AIR_READING_FAILED'})
})
it('rejudges a burst during quiet waiting and calls the reply model once after the latest deadline',async()=>{
  const f=fixture('owner_private',async()=>({...high,quietMs:4000}))
  f.input('one','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.calls()).toBe(1);expect(f.generated()).toBe(0)
  await vi.advanceTimersByTimeAsync(3000)
  f.input('two','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.calls()).toBe(2)
  await vi.advanceTimersByTimeAsync(3999)
  expect(f.generated()).toBe(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.generated()).toBe(1)
  expect(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE state='sent'").get()?.n).toBe(2)
})
it('reopens an admitted batch when a second message arrives during asynchronous reply preparation',async()=>{
  const f=fixture('owner_private')
  let release!:()=>void,preparations=0
  f.generate.beforeFreeze=async()=>{if(++preparations===1)await new Promise<void>(resolve=>{release=resolve})}
  f.input('one','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(1500)
  expect(preparations).toBe(1);expect(f.generated()).toBe(0)
  await vi.advanceTimersByTimeAsync(2500)
  f.input('two','peer');f.chat.wake(f.conversation);release()
  await vi.advanceTimersByTimeAsync(1499)
  expect(f.calls()).toBe(2);expect(f.generated()).toBe(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.generated()).toBe(1);expect(preparations).toBe(2)
  expect(f.runtime.incomingTurns.read(`${f.conversation}:one`)).toMatchObject({revision:1,acceptedMessageIds:['one','two'],state:'admitted'})
  expect(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE state='sent'").get()?.n).toBe(2)
  expect(f.store.settings().behavior.scenes.owner_private.defaultQuietMs).toBe(1500)
})
it('revises a recall during reply preparation without cancelling the other queued input',async()=>{
  const f=fixture('owner_private')
  let release!:()=>void,preparations=0
  f.generate.beforeFreeze=async()=>{if(++preparations===1)await new Promise<void>(resolve=>{release=resolve})}
  f.input('one','peer');f.input('two','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(1500)
  f.store.db.prepare('INSERT INTO qq_recalls(conversation,message,operator,time,epoch) VALUES(?,?,?,?,?)').run(f.conversation,'one','peer',Date.now(),0)
  await f.chat.recall(f.conversation,'one');release()
  await vi.advanceTimersByTimeAsync(1500)
  expect(f.generated()).toBe(1)
  expect(f.runtime.incomingTurns.read(`${f.conversation}:one`)?.acceptedMessageIds).toEqual(['two'])
  expect(f.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(`${f.conversation}:one`)?.state).toBe('cancelled')
})
it.each(['admitted','quiet'] as const)('resumes %s preparation with an existing dispatch result and includes later input',async state=>{
  const f=fixture('owner_private')
  f.input('one','peer')
  const initial=f.runtime.incomingTurns.prepare(f.conversation,new AbortController().signal)
  await vi.advanceTimersByTimeAsync(1500);const admission=await initial
  const turn=f.runtime.incomingTurns.read(admission!.dispatch)!
  f.store.setMeta(`behavior.air.turn.${turn.dispatch}`,{...turn,state})
  f.input('two','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(1500)
  expect(f.generated()).toBe(1)
  expect(f.runtime.incomingTurns.read(turn.dispatch)?.acceptedMessageIds).toEqual(['one','two'])
  expect(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE state='sent'").get()?.n).toBe(2)
})
it('keeps a frozen Chat admission immutable when later input arrives',async()=>{
  const f=fixture('owner_private')
  f.input('one','peer')
  const initial=f.runtime.incomingTurns.prepare(f.conversation,new AbortController().signal)
  await vi.advanceTimersByTimeAsync(1500);const admission=await initial
  f.store.setMeta(`chat.dispatch.v2.${admission!.dispatch}`,{frozen:true})
  f.input('two','peer')
  expect(f.runtime.incomingTurns.reopen(f.conversation,admission!.dispatch)).toBe(false)
  expect(f.runtime.incomingTurns.read(admission!.dispatch)?.acceptedMessageIds).toEqual(['one'])
})
it('resumes model waiting during reply preparation with the original input judgment',async()=>{
  const f=fixture('owner_private')
  let preparations=0
  f.generate.beforeFreeze=async()=>{if(++preparations===1)throw new RoleWaiting('guidance-run','selected-model','model')}
  f.input('one','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(1500)
  expect(f.generated()).toBe(0)
  expect(f.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(`${f.conversation}:one`)?.state).toBe('waiting_model')
  f.chat.resumeWaiting(model=>model==='selected-model')
  await vi.advanceTimersByTimeAsync(0)
  expect(f.calls()).toBe(1);expect(f.generated()).toBe(1);expect(preparations).toBe(2)
})
it('discards an in-flight judgment when new input arrives and retains its random draw',async()=>{
  let release:((result:ChoiceResult)=>void)|undefined
  let first=true
  const f=fixture('group',async()=>{if(first){first=false;return new Promise(resolve=>{release=resolve})}return high})
  f.input('one','A',true);f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(0)
  f.input('two','A',true);release!(high)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.calls()).toBe(2)
  await vi.advanceTimersByTimeAsync(3000)
  expect(f.generated()).toBe(1)
  const actors=f.store.db.prepare("SELECT body FROM behavior_decisions WHERE id LIKE 'air:%'").all().map(row=>JSON.parse(String(row.body)))
  expect(actors[0].state).toBe('superseded');expect(actors.map(actor=>actor.draw)).toEqual([.5,.5])
  const state=f.runtime.air.attention(f.conversation,'A',f.store.settings().behavior.scenes.group.attention)
  expect(state.heat).toBe(1.5);expect(state.fatigue).toBe(1)
})
it('revises a recalled message during quiet without losing the other sender',async()=>{
  const f=fixture();f.input('one','A',true);f.input('two','B',true);f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(0)
  f.store.db.prepare('INSERT INTO qq_recalls(conversation,message,operator,time,epoch) VALUES(?,?,?,?,?)').run(f.conversation,'one','A',Date.now(),0)
  await f.chat.recall(f.conversation,'one')
  await vi.advanceTimersByTimeAsync(3000)
  expect(f.generated()).toBe(1)
  expect(f.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(`${f.conversation}:one`)?.state).toBe('cancelled')
  const turn=f.runtime.incomingTurns.read(`${f.conversation}:one`)
  expect(turn?.acceptedMessageIds).toEqual(['two'])
})
it('stops quiet work on context clear and never calls the model after invalidation',async()=>{
  const f=fixture();f.input('one','A',true);f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(0)
  f.store.clearContext(f.conversation)
  await vi.advanceTimersByTimeAsync(5000)
  expect(f.generated()).toBe(0)
  expect(f.runtime.incomingTurns.read(`${f.conversation}:one`)).toBeNull()
})
it('fails open with the scene delay only for owner incoming judgment outages',async()=>{
  const f=fixture('owner_private',async()=>{throw new BotError('LAYA_UNAVAILABLE','offline')})
  f.input('one','peer');f.chat.wake(f.conversation)
  await vi.advanceTimersByTimeAsync(1499);expect(f.generated()).toBe(0)
  await vi.advanceTimersByTimeAsync(1);expect(f.generated()).toBe(1)
})
