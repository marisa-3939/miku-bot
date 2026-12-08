import {prepareChatWindow} from '../../src/chat-window.ts'
import {createChatGenerator} from '../../src/chat-agent.ts'
import type {RoleDispatcher} from '../../src/role-dispatcher.ts'
import {installChatTools} from '../../src/chat-tools.ts'
import {toolsFor} from '../../src/tool-registry.ts'
import {SqliteMetadata} from '../../src/metadata.ts'
import {AttachmentStore} from '../../src/attachments.ts'
import {ToolBatchOwner} from '../../src/tool-batches.ts'
import {ToolTurn} from '../../src/tool-turn.ts'
import { choiceScore } from '../../src/behavior-score.ts'
/** Clock-driven behavior tests use private databases and injected inference rather than host timers. */
import { afterEach, expect, it } from 'vitest'
import { Store } from '../../src/store.ts'
import { BehaviorRuntime, sampleWakeMinute } from '../../src/behavior.ts'
import { defaultBehavior } from '../../src/behavior-config.ts'
import type { TimerChoice } from '../../src/timer-policy.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
function fixture(scene: 'owner_private' | 'other_private' | 'group' | 'social' = 'owner_private', failure = false, onJudge?:()=>void) {
  const store = new Store(':memory:')
  cleanup.push(() => store.close())
  store.saveSettings({ ...store.settings(), enabled: true })
  const conversation = scene === 'owner_private' ? 'internal:companion' : `test:${scene}`
  store.db
    .prepare(
      "INSERT OR IGNORE INTO companion_conversations(id,adapter,state,name,created_at,body) VALUES(?,'internal','active','Test',0,'{}')"
    )
    .run(conversation)
  if (scene !== 'owner_private')
    new MemoryIdentities(store).register({
      conversation,
      namespace: 'main',
      platform: 'test',
      kind: scene === 'other_private' ? 'private' : scene,
      peer: 'test',
      adapter: 'internal'
    })
  let allowed = true
  let now = new Date(2026, 9, 28, 1, 0, 0).getTime(),
    calls = 0
  const runtime = new BehaviorRuntime(
    store,
    {
      judge: async () => {
        calls++
        onJudge?.()
        if (failure) throw new Error('offline')
        return { quality:{meaningless:0,junk:0,advertisement:0,chat:0,important:1},intent:{no:0,maybe:0,yes:0,important:1},quietMs:0,evidence:null }
      }
    },
    () => allowed,
    () => {},
    () => now,
    () => 0.1
  )
  cleanup.push(() => runtime.close())
  const route = { target: 'test', type: scene === 'group' ? 'group' : 'private', mention: false }
  runtime.incoming(conversation, route)
  const task = (id: string, kind?: string) =>
    store.db
      .prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES(?,?,'queued',1,?)")
      .run(
        id,
        conversation,
        JSON.stringify({ ...route, messageIds: [], ...(kind ? { behavior: { trigger: kind, opportunity: id } } : {}) })
      )
  return {
    store,
    runtime,
    conversation,
    route,
    task,
    nominate:(dispatch:string,interval:TimerChoice['interval']='soon',motivation:TimerChoice['motivation']='certain')=>{
      runtime.stageTimer(conversation,dispatch,{interval,motivation},store.settings().behavior,store.settingsRevision(),store.contextEpoch(conversation))
    },
    calls: () => calls,
    allow: (value:boolean)=>{allowed=value},
    advance: (ms: number) => {
      now += ms
    },
    setTime: (time: number) => {
      now = time
    },
    now: () => now
  }
}
it('increases scores with global alpha without making intention negative',()=>{
 const result={quality:{meaningless:0,junk:0,advertisement:0,chat:0,important:1},intent:{no:0,maybe:0,yes:0,important:1},quietMs:0,evidence:null}
 const scores=defaultBehavior.alphaLevels.map(a=>choiceScore(result,defaultBehavior,a).score)
 expect(scores).toEqual([...scores].sort((a,b)=>a-b))
})
it('samples one wake instant from integrated density rather than minute-by-minute hazards', () => {
  const samples = Array.from({ length: 10000 }, (_, i) =>
    sampleWakeMinute(defaultBehavior.wakeCurve, (i + 0.5) / 10000)
  )
  expect(samples[0]).toBeGreaterThanOrEqual(390)
  expect(samples.at(-1)).toBeLessThan(720)
  expect(samples.filter((n) => n < 450).length).toBeLessThan(200)
  expect(samples.filter((n) => n >= 480 && n <= 600).length).toBeGreaterThan(5000)
})
it('persists admission and its random draw so retry does not call Laya again', async () => {
  const f = fixture()
  f.task('one')
  await f.runtime.beforeReply(f.conversation, 'one', new AbortController().signal)
  await f.runtime.beforeReply(f.conversation, 'one', new AbortController().signal)
  expect(f.calls()).toBe(1)
  const decision = JSON.parse(String(f.store.db.prepare('SELECT body FROM behavior_decisions').get()?.body))
  expect({ score: decision.score, draw: decision.draw, accepted: decision.accepted }).toMatchInlineSnapshot(`
    {
      "accepted": true,
      "draw": 0.1,
      "score": 1.755,
    }
  `)
})
it.each(['owner_private', 'other_private', 'group', 'social'] as const)(
  'only owner incoming messages fail open on service errors: %s',
  async (scene) => {
    const f = fixture(scene, true)
    f.task('failure')
    expect(await f.runtime.beforeReply(f.conversation, 'failure', new AbortController().signal)).toBe(
      scene === 'owner_private' ? undefined : 'skipped'
    )
  }
)
it('does not generate proactive replies during a judgment outage', async () => {
  const f = fixture('owner_private', true)
  f.task('planned', 'plan')
  expect(await f.runtime.beforeReply(f.conversation, 'planned', new AbortController().signal)).toBe('skipped')
})
it('retains one sampled morning across temporary awakening and restart-like ticks', async () => {
  const f = fixture()
  await f.runtime.tick()
  f.advance(31 * 60000)
  await f.runtime.tick()
  const sleeping = f.runtime.status().sleep
  expect(sleeping.state).toBe('sleeping')
  expect(sleeping.wakeAt).not.toBeNull()
  f.task('wake')
  await f.runtime.beforeReply(f.conversation, 'wake', new AbortController().signal)
  expect(f.runtime.status().sleep.state).toBe('temporary')
  f.advance(21 * 60000)
  await f.runtime.tick()
  expect(f.runtime.status().sleep.state).toBe('sleeping')
  expect(f.runtime.status().sleep.wakeAt).toBe(sleeping.wakeAt)
})
it('keeps other private wakeups local', async () => {
  const f = fixture('other_private')
  await f.runtime.tick()
  f.advance(31 * 60000)
  await f.runtime.tick()
  f.task('local')
  await f.runtime.beforeReply(f.conversation, 'local', new AbortController().signal)
  expect(f.runtime.status().sleep.state).toBe('sleeping')
})
it('creates a nominated plan only after confirmed delivery and replaces the other-private queue once', () => {
  const f = fixture('other_private')
  f.runtime.stage('first', { value: 2, unit: 'hours' })
  expect(f.store.db.prepare('SELECT count(*) n FROM behavior_opportunities').get()?.n).toBe(0)
  f.runtime.delivered(f.conversation, 'first')
  f.runtime.delivered(f.conversation, 'first')
  f.runtime.stage('second', { value: 3, unit: 'hours' })
  f.runtime.delivered(f.conversation, 'second')
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE state='pending'").get()?.n).toBe(1)
  expect(f.store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='plan:first'").get()?.state).toBe(
    'replaced'
  )
})
it('rejects social plans beyond 48 hours and group plans', () => {
  const f = fixture('social')
  f.runtime.stage('long', { value: 3, unit: 'days' })
  f.runtime.delivered(f.conversation, 'long')
  expect(f.store.db.prepare('SELECT count(*) n FROM behavior_opportunities').get()?.n).toBe(0)
})
it('creates a group opportunity only after a tagged reply and judges it even in an inactive group', async () => {
  const f = fixture('group')
  f.runtime.incoming(f.conversation, { ...f.route, mention: true })
  f.advance(16 * 60000)
  await f.runtime.tick()
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(0)
  f.nominate('reply');f.runtime.delivered(f.conversation,'reply')
  f.advance(21*60000);await f.runtime.tick()
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(1)
  const id = String(f.store.db.prepare('SELECT id FROM tasks').get()?.id)
  expect(await f.runtime.beforeReply(f.conversation, id, new AbortController().signal)).toBeUndefined()
  expect(f.runtime.deliveryAllowed(f.conversation,[id])).toBe(true)
  expect(f.calls()).toBe(1)
  await f.runtime.tick()
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(1)
})

it('stops owner timers after two confirmed proactive turns and reopens the cycle on incoming input', async () => {
  const f=fixture()
  f.task('timer-one','timer');f.runtime.delivered(f.conversation,'timer-one')
  f.task('timer-two','timer');f.runtime.delivered(f.conversation,'timer-two')
  f.advance(5*3600000);await f.runtime.tick()
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(0)
  f.runtime.incoming(f.conversation,f.route);f.nominate('new-reply');f.runtime.delivered(f.conversation,'new-reply');f.advance(21*60000);await f.runtime.tick()
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(1)
})

it('makes a global temporary wake crossing six permanent while retaining the sampled morning',async()=>{
  const f=fixture();f.setTime(new Date(2026,9,28,5,20).getTime());await f.runtime.tick()
  f.advance(31*60000);await f.runtime.tick();f.task('early')
  await f.runtime.beforeReply(f.conversation,'early',new AbortController().signal)
  expect(f.runtime.status().sleep.state).toBe('temporary')
  f.advance(10*60000);await f.runtime.tick()
  expect(f.runtime.status().sleep.state).toBe('awake')
  f.advance(30*60000);await f.runtime.tick()
  expect(f.runtime.status().sleep.state).toBe('awake')
})

it('drains approved sleeping social replies without a second judgment and paces after settled output',async()=>{
  const f=fixture('social');await f.runtime.tick();f.advance(31*60000);await f.runtime.tick()
  f.store.append({id:'social-source',conversation:f.conversation,selfId:'bot',sender:'peer',name:'Peer',time:f.now(),direction:'in',segments:[{type:'text',data:{text:'Original social question'}}]})
  f.task('source-one');f.task('source-two')
  expect(await f.runtime.beforeReply(f.conversation,'source-one',new AbortController().signal,['social-source'])).toBe('skipped')
  expect(await f.runtime.beforeReply(f.conversation,'source-two',new AbortController().signal,['social-source'])).toBe('skipped')
  expect(f.calls()).toBe(2)
  const sleep=f.runtime.status().sleep
  f.store.setMeta('behavior.sleep.main',{...sleep,state:'awake',lastExchange:f.now()})
  f.store.setMeta('behavior.drain.main',{full:true,remaining:0,next:f.now()})
  await f.runtime.tick()
  const first=String(f.store.db.prepare("SELECT id FROM tasks WHERE id LIKE 'behavior:backlog:%' ORDER BY rowid LIMIT 1").get()?.id)
  expect(await f.runtime.beforeReply(f.conversation,first,new AbortController().signal)).toBeUndefined()
  expect(f.runtime.instruction(f.conversation,first)).toContain('Original social question')
  expect(f.calls()).toBe(2)
  f.store.db.prepare("UPDATE tasks SET state='sent' WHERE id=?").run(first)
  f.runtime.delivered(f.conversation,first)
  await f.runtime.tick()
  expect(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE id LIKE 'behavior:backlog:%'").get()?.n).toBe(1)
  f.advance(26000);await f.runtime.tick()
  expect(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE id LIKE 'behavior:backlog:%'").get()?.n).toBe(2)
})

it('logs the exact request and draw before dispatching GPU inference',async()=>{
 const f=fixture('owner_private',false,()=>{
  const pending=JSON.parse(String(f.store.db.prepare("SELECT body FROM behavior_decisions WHERE id='persist-first'").get()?.body))
  expect(pending.state).toBe('judging');expect(pending.draw).toBe(.1);expect(pending.input.options).toContain('noiseQuestion')
 })
 f.task('persist-first');await f.runtime.beforeReply(f.conversation,'persist-first',new AbortController().signal)
})

it('retains the group timer on new mentions and replaces it only after confirmed output',async()=>{
 const f=fixture('group');f.nominate('first');f.runtime.delivered(f.conversation,'first');f.advance(21*60000);await f.runtime.tick()
 const old=f.store.db.prepare("SELECT id FROM behavior_opportunities WHERE kind='timer'").get()!
 f.runtime.incoming(f.conversation,{...f.route,mention:true})
 expect(f.store.db.prepare('SELECT state FROM behavior_opportunities WHERE id=?').get(String(old.id))?.state).toBe('queued')
 f.nominate('second');f.runtime.delivered(f.conversation,'second')
 expect(f.store.db.prepare('SELECT state FROM behavior_opportunities WHERE id=?').get(String(old.id))?.state).toBe('replaced')
 expect(f.store.db.prepare('SELECT state FROM tasks WHERE id=?').get('behavior:'+String(old.id))?.state).toBe('cancelled')
})
it('routes a model-selected social post only to the registered account',()=>{
 const f=fixture('social');f.runtime.registerSocial(f.conversation,'test:account','account')
 f.task('choice','plan');f.runtime.stage('choice',null,'post')
 expect(f.runtime.route(f.conversation,'choice',f.route)).toEqual({...f.route,type:'post',target:'account',mention:false})
 expect(f.runtime.instruction(f.conversation,'choice')).toContain('socialAction')
 f.task('ordinary');f.runtime.stage('ordinary',null,'post');expect(f.runtime.route(f.conversation,'ordinary',f.route)).toEqual(f.route)
})

it('wakes on the third owner message in an inclusive 40 second window without guaranteeing admission', async()=>{
  const f=fixture()
  f.store.setMeta('behavior.sleep.main',{state:'sleeping',day:'night',wakeAt:null,until:0,lastExchange:0,greeted:null})
  f.runtime.ownerMessage(f.conversation,'one',f.now())
  f.advance(20000); f.runtime.ownerMessage(f.conversation,'two',f.now())
  expect(f.store.getMeta<{state:string}>('behavior.sleep.main',{state:'unknown'}).state).toBe('sleeping')
  f.advance(20000); f.runtime.ownerMessage(f.conversation,'three',f.now())
  expect(f.store.getMeta<{state:string}>('behavior.sleep.main',{state:'unknown'}).state).toBe('temporary')
  expect(f.calls()).toBe(0)
  expect(f.store.context(f.conversation).filter(message=>message.sender==='system').flatMap(message=>message.segments).map(segment=>String(segment.data.text).replace(new Date(f.now()).toString(),'<device time>'))).toMatchSnapshot()
  expect(f.store.getMeta('behavior.force-wake.'+f.conversation,null)).toBeNull()
  const settings=f.store.settings(); Object.values(settings.behavior.scenes).forEach(scene=>{scene.threshold+=100}); f.store.saveSettings(settings)
  f.task('awake-rejected')
  expect(await f.runtime.beforeReply(f.conversation,'awake-rejected',new AbortController().signal)).toBe('skipped')
  expect(f.store.getMeta<{state:string}>('behavior.sleep.main',{state:'unknown'}).state).toBe('temporary')
})
it('deduplicates, expires and removes recalled owner messages before waking',()=>{
  const f=fixture()
  f.store.setMeta('behavior.sleep.main',{state:'sleeping',day:'night',wakeAt:null,until:0,lastExchange:0,greeted:null})
  f.runtime.ownerMessage(f.conversation,'one',f.now())
  f.runtime.ownerMessage(f.conversation,'one',f.now())
  f.runtime.ownerMessage(f.conversation,'two',f.now())
  f.runtime.recallOwnerMessage(f.conversation,'two')
  f.advance(40001)
  f.runtime.ownerMessage(f.conversation,'three',f.now())
  f.runtime.ownerMessage(f.conversation,'late',f.now()-40001)
  expect(f.store.getMeta<{state:string}>('behavior.sleep.main',{state:'unknown'}).state).toBe('sleeping')
  f.runtime.ownerMessage(f.conversation,'four',f.now())
  f.runtime.ownerMessage(f.conversation,'five',f.now())
  expect(f.store.getMeta<{state:string}>('behavior.sleep.main',{state:'unknown'}).state).toBe('temporary')
})
it.each(['other_private','group','social'] as const)('does not force wake from %s',scene=>{
  const f=fixture(scene)
  f.store.setMeta('behavior.sleep.main',{state:'sleeping',day:'night',wakeAt:null,until:0,lastExchange:0,greeted:null})
  for(let i=0;i<3;i++)f.runtime.ownerMessage(f.conversation,String(i),f.now())
  expect(f.store.getMeta<{state:string}>('behavior.sleep.main',{state:'unknown'}).state).toBe('sleeping')
})
it('makes the owner burst after six a formal wake and preserves counting across runtime reconstruction',async()=>{
  const f=fixture()
  f.setTime(new Date(2026,9,28,6,5).getTime())
  f.store.setMeta('behavior.sleep.main',{state:'sleeping',day:'night',wakeAt:null,until:0,lastExchange:0,greeted:null})
  f.runtime.ownerMessage(f.conversation,'one',f.now())
  f.runtime.ownerMessage(f.conversation,'two',f.now())
  await f.runtime.close()
  const second=new BehaviorRuntime(f.store,{judge:async()=>({quality:{meaningless:0,junk:0,advertisement:1,chat:0,important:0},intent:{no:1,maybe:0,yes:0,important:0},quietMs:0,evidence:null})},()=>true,()=>{},f.now,()=>.1)
  cleanup.push(()=>second.close())
  second.ownerMessage(f.conversation,'three',f.now())
  expect(f.store.getMeta<{state:string}>('behavior.sleep.main',{state:'unknown'}).state).toBe('awake')
})

it('freezes the whole target batch and excludes later arrivals from judgment',async()=>{
 const f=fixture()
 for(const [id,text] of [['a','first target'],['b','second target'],['c','later arrival']])f.store.append({id:id!,conversation:f.conversation,selfId:'bot',sender:'owner',name:'Owner',time:f.now(),direction:'in',segments:[{type:'text',data:{text:text!}}]})
 f.task('batch')
 await f.runtime.beforeReply(f.conversation,'batch',new AbortController().signal,['a','b'])
 const decision=JSON.parse(String(f.store.db.prepare("SELECT body FROM behavior_decisions WHERE id='batch'").get()?.body))
 expect(decision.input.current).toContain('first target')
 expect(decision.input.current).toContain('second target')
 expect(JSON.stringify(decision.input)).not.toContain('later arrival')
 expect(decision.scoringVersion).toBe(3)
 expect(decision.coefficients.quality).toEqual(defaultBehavior.qualityWeights)
})

it('commits a five minute tool plan before reply delivery and preserves its original deadline',()=>{
 const f=fixture(),plans=f.runtime.plans()
 const first=plans.create(f.conversation,'tool-dispatch','call-1',{value:5,unit:'minutes'})
 expect(first.due).toBe(f.now()+300000)
 f.advance(10000)
 expect(plans.create(f.conversation,'tool-dispatch','call-2',{value:5,unit:'minutes'})).toEqual(first)
 expect(()=>plans.create(f.conversation,'tool-dispatch','call-3',{value:6,unit:'minutes'})).toThrow('PLAN_ALREADY_CREATED')
 expect(plans.list(f.conversation).items).toHaveLength(1)
 expect(plans.list('other').items).toEqual([])
 expect(plans.cancel('other',first.id).status).toBe('unavailable')
 expect(plans.cancel(f.conversation,first.id).status).toBe('cancelled')
 expect(plans.cancel(f.conversation,first.id).status).toBe('already_cancelled')
})
it('tool plans enforce scene capacity, delay constraints and pagination',()=>{
 const f=fixture('other_private'),plans=f.runtime.plans()
 expect(()=>plans.create(f.conversation,'bad','call',{value:1,unit:'minutes'})).toThrow('PLAN_DELAY_INVALID')
 const first=plans.create(f.conversation,'first','call',{value:5,unit:'minutes'})
 const second=plans.create(f.conversation,'second','call',{value:6,unit:'minutes'})
 expect(second.replaced).toBe(1)
 expect(plans.cancel(f.conversation,first.id).status).toBe('finished')
 const owner=fixture(),op=owner.runtime.plans()
 for(let i=0;i<3;i++)op.create(owner.conversation,`page-${i}`,'call',{value:5,unit:'minutes'})
 const page=op.list(owner.conversation,0,2)
 expect(page.items).toHaveLength(2)
 expect(op.list(owner.conversation,page.nextCursor!,2).items).toHaveLength(1)
 const group=fixture('group')
 expect(()=>group.runtime.plans().create(group.conversation,'no','call',{value:5,unit:'minutes'})).toThrow('PLAN_CREATION_DISABLED')
})
it('cancels queued plans before judgment but refuses a started decision',async()=>{
 const f=fixture(),plans=f.runtime.plans()
 const first=plans.create(f.conversation,'queued-plan','call',{value:5,unit:'minutes'})
 f.advance(300001); await f.runtime.tick()
 expect(plans.cancel(f.conversation,first.id).status).toBe('cancelled')
 expect(f.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(`behavior:${first.id}`)?.state).toBe('cancelled')
 const second=plans.create(f.conversation,'started-plan','call',{value:5,unit:'minutes'})
 f.advance(300001);await f.runtime.tick()
 await f.runtime.beforeReply(f.conversation,`behavior:${second.id}`,new AbortController().signal)
 expect(plans.cancel(f.conversation,second.id).status).toBe('already_started')
})

it('executes plan native calls, restricts query continuations and removes stopped tools from catalogs',async()=>{
 const f=fixture();await installChatTools(f.store)
 const registry=toolsFor(f.store),metadata=new SqliteMetadata(f.store.db)
 const bind=(dispatchId:string)=>registry.bind({store:f.store,conversation:f.conversation,dispatchId,attachments:new AttachmentStore(f.store,'unused'),authorize:()=>{},memoryRuntime:undefined,vectors:undefined,metadata,policyKey:'test',updateRevision:()=>{}})
 const definitions=bind('native-plan'),owner=new ToolBatchOwner(metadata,8,'ordered')
 const turn=new ToolTurn(metadata,'native-plan',definitions,registry)
 expect(turn.catalog()).toContain('plan_opportunity')
 expect(registry.describe('plan_opportunity').description).toMatchSnapshot('plan tool model instructions')
 const call={id:'create-call',type:'function' as const,function:{name:'plan_opportunity',arguments:JSON.stringify({operation:'create',delay:{value:5,unit:'minutes'}})}}
 const result=await owner.execute('create-batch',[call],definitions)
 expect(JSON.parse(result[0]!.content).due).toBe(f.now()+300000)
 expect(await owner.execute('create-batch',[call],definitions)).toEqual(result)
 const query=bind('query-plan').find(t=>t.name==='plan_opportunity')!
 await query.execute({operation:'list'},{callId:'list'})
 expect(query.continuations![0]!.allowed()).toBe(true)
 expect(()=>query.authorize({operation:'create',delay:{value:5,unit:'minutes'}})).toThrow('PLAN_CONTINUATION_DENIED')
 expect(()=>query.authorize({operation:'cancel',id:'other'})).toThrow('PLAN_CONTINUATION_DENIED')
 query.authorize({operation:'cancel',id:'plan:native-plan'})
 await query.execute({operation:'cancel',id:'plan:native-plan'},{callId:'cancel'})
 expect(query.continuations![0]!.allowed()).toBe(false)
 f.runtime.plans().create(f.conversation,'survives-stop','native',{value:5,unit:'minutes'})
 const item=registry.list().find(t=>t.id==='plan_opportunity')!
 registry.change(item.id,{revision:item.revision,enabled:false})
 await registry.start()
 try {definitions.find(t=>t.name==='plan_opportunity')!.authorize({operation:'list'});throw new Error('Expected rejection')} catch(error) {expect(error).toMatchObject({code:'TOOL_STOPPED'})}
 expect(new ToolTurn(metadata,'stopped',bind('stopped'),registry).catalog()).not.toContain('plan_opportunity')
 f.advance(300001);await f.runtime.tick()
 expect(f.store.db.prepare('SELECT state FROM behavior_opportunities WHERE id=?').get('plan:survives-stop')?.state).toBe('queued')
 await registry.close()
})
it('rolls back replacement and creation when the durable receipt cannot be committed',()=>{
 const f=fixture('other_private'),plans=f.runtime.plans()
 const first=plans.create(f.conversation,'original','call',{value:5,unit:'minutes'})
 f.store.db.exec("CREATE TRIGGER reject_plan_receipt BEFORE INSERT ON meta WHEN NEW.key='behavior.plan-tool.failure' BEGIN SELECT RAISE(ABORT,'receipt rejected'); END")
 expect(()=>plans.create(f.conversation,'failure','call',{value:5,unit:'minutes'})).toThrow('receipt rejected')
 expect(plans.list(f.conversation).items.map(p=>p.id)).toEqual([first.id])
})

it('appends a distinct system notice after the previous reply only on timer-origin turns',async()=>{
 const f=fixture()
 f.store.db.prepare('UPDATE companion_conversations SET body=? WHERE id=?').run(JSON.stringify({participants:[{id:'owner',external:[]},{id:'bot',external:[]}]}),f.conversation)
 f.store.append({id:'last-reply',conversation:f.conversation,sender:'bot',selfId:'bot',name:'Miku',direction:'out',time:f.now(),segments:[{type:'text',data:{text:'PREVIOUS_ASSISTANT_REPLY'}}]})
 f.task('timer-notice','timer')
 const notice=f.runtime.timerNotice(f.conversation,'timer-notice')!
 expect(notice).toMatchSnapshot('timer turn system notice')
 expect(f.runtime.timerNotice(f.conversation,'timer-notice')).toBe(notice)
 for(const trigger of [undefined,'plan','greeting']) {
   const id=`not-timer-${trigger}`;f.task(id,trigger)
   expect(f.runtime.timerNotice(f.conversation,id)).toBeNull()
 }
 const metadata=new SqliteMetadata(f.store.db)
 let captured:{role:string;content?:unknown}[]=[]
 const runner:Pick<RoleDispatcher,'execute'>={execute:async(_run,options)=>{
   captured=(await options.prepare!({model:f.store.settings().chatInference.chat.model,messages:[]})).messages
   return JSON.stringify({is_main_text:true,reply:{brief:'继续聊天',messages:['新的话题'],behaviorActions:{nextTimer:{interval:'off',motivation:'rare'}}}})
 }}
 const generate=createChatGenerator(f.store,metadata,new AttachmentStore(f.store,'unused'),runner,8)
 await generate(f.conversation,new AbortController().signal,'timer-notice')
 const index=captured.findIndex(message=>JSON.stringify(message.content).includes(notice))
 expect(captured.findIndex(message=>JSON.stringify(message.content).includes('PREVIOUS_ASSISTANT_REPLY'))).toBeGreaterThanOrEqual(0)
 expect(index).toBeGreaterThan(captured.findIndex(message=>JSON.stringify(message.content).includes('PREVIOUS_ASSISTANT_REPLY')))
 expect(captured[index]!.role).toBe('system')
 expect(captured.filter(message=>JSON.stringify(message.content).includes(notice))).toHaveLength(1)
 const backlog='timer-backlog'
 f.store.db.prepare("INSERT INTO behavior_opportunities VALUES(?,?,?,'backlog','approved',?,0,?)").run(backlog,f.conversation,f.conversation,f.now(),JSON.stringify({originTrigger:'timer'}))
 f.task('backlog-notice','backlog')
 f.store.db.prepare('UPDATE tasks SET body=? WHERE id=?').run(JSON.stringify({...f.route,messageIds:[],behavior:{trigger:'backlog',opportunity:backlog}}),'backlog-notice')
 expect(f.runtime.timerNotice(f.conversation,'backlog-notice')).toBe(notice)
})

it('retains timer notices in an unchanged window prefix, then trims them through the normal refresh',async()=>{
 const f=fixture()
 const append=(id:string)=>f.store.append({id,conversation:f.conversation,sender:'bot',selfId:'bot',name:'Miku',direction:'out',time:f.now(),segments:[{type:'text',data:{text:id}}]})
 append('previous-reply');f.task('window-timer','timer')
 const notice=f.runtime.timerNotice(f.conversation,'window-timer')!
 const prepare=(id:string)=>prepareChatWindow(f.store,{id,conversation:f.conversation,epoch:0,cutoff:f.store.messageSequence(f.conversation),fingerprint:'fixed',config:{retainedMessages:2,refreshAtMessages:4}},async added=>added.map(m=>({role:m.sender==='system'?'system' as const:'assistant' as const,content:JSON.stringify(m)})),()=>({prefix:[{role:'system',content:'STATIC_PREFIX'}],suffix:[]}))
 const first=await prepare('window-one')
 expect(first.window.filter(m=>m.segments.some(s=>s.type==='system'&&s.data.text===notice))).toHaveLength(1)
 append('next-reply');const second=await prepare('window-two')
 expect(second.messages.slice(0,first.messages.length)).toEqual(first.messages)
 expect(second.generation).toBe(first.generation)
 append('newer-reply');const third=await prepare('window-three')
 expect(third.generation).toBeGreaterThan(first.generation)
 expect(JSON.stringify(third.messages)).not.toContain(notice)
 expect(f.store.db.prepare('SELECT count(*) n FROM messages WHERE conversation=? AND id=?').get(f.conversation,'behavior:timer-notice:window-timer')?.n).toBe(1)
 expect(f.runtime.timerNotice(f.conversation,'window-timer')).toBe(notice)
 expect(f.store.messageSequence(f.conversation)).toBe(4)
})

it.each([['soon',1200000],['later',2400000],['long',7200000],['very_long',21600000],['off',null]] as const)(
 'arms %s only after complete delivery, preserving the confirmation deadline',async(interval,delay)=>{
  const f=fixture();f.nominate('batch',interval)
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(0)
  f.advance(1500);const confirmed=f.now();f.runtime.delivered(f.conversation,'batch')
  f.advance(1500);f.runtime.delivered(f.conversation,'batch')
  const row=f.store.db.prepare("SELECT * FROM behavior_opportunities WHERE kind='timer'").get()
  if(delay===null)expect(row).toBeUndefined()
  else {expect(row?.due).toBe(confirmed+delay);expect(JSON.parse(String(row?.body)).nomination.choice.interval).toBe(interval)}
 })

it('freezes mappings before delivery and replaces only automatic opportunities',()=>{
 const f=fixture();f.nominate('one');f.runtime.delivered(f.conversation,'one')
 const plan=f.runtime.plans().create(f.conversation,'tool','call',{value:5,unit:'minutes'})
 f.nominate('two','later','likely')
 const old=f.store.settings();f.store.saveSettings({...old,behavior:{...old.behavior,timerIntervals:{soonMs:10,laterMs:20,longMs:30,veryLongMs:40},timerOffsets:{certain:-2,likely:-1,possible:0,unlikely:1,rare:2}}})
 f.advance(5000);f.runtime.delivered(f.conversation,'two')
 const row=f.store.db.prepare("SELECT * FROM behavior_opportunities WHERE id='timer:two'").get()!
 expect(row.due).toBe(f.now()+2400000)
 expect(JSON.parse(String(row.body)).nomination.offset).toBe(defaultBehavior.timerOffsets.likely)
 expect(f.store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='timer:one'").get()?.state).toBe('replaced')
 f.nominate('off','off');f.runtime.delivered(f.conversation,'off')
 expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer' AND state='pending'").get()?.n).toBe(0)
 expect(f.store.db.prepare('SELECT state FROM behavior_opportunities WHERE id=?').get(plan.id)?.state).toBe('pending')
})

it('consumes a rejected or failed timer once and never renews it without output',async()=>{
 for(const failure of [false,true]){
  const f=fixture('owner_private',failure)
  const settings=f.store.settings();settings.behavior.timerOffsets={certain:10,likely:11,possible:12,unlikely:13,rare:14};f.store.saveSettings(settings)
  f.nominate('quiet');f.runtime.delivered(f.conversation,'quiet');f.advance(1200000);await f.runtime.tick()
  const dispatch='behavior:timer:quiet'
  expect(await f.runtime.beforeReply(f.conversation,dispatch,new AbortController().signal)).toBe('skipped')
  f.store.db.prepare("UPDATE tasks SET state='skipped' WHERE id=?").run(dispatch);await f.runtime.tick()
  f.advance(86400000);await f.runtime.tick()
  expect(f.calls()).toBe(1)
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(1)
  const evidence=JSON.parse(String(f.store.db.prepare('SELECT body FROM behavior_decisions WHERE id=?').get(dispatch)?.body))
  expect(evidence.timerOffset).toBe(10);expect(evidence.threshold).toBeCloseTo(10.1)
  expect(evidence.input.instruction).not.toContain('certain')
 }
})

it('passes an exactly equal timer threshold with zero jitter',async()=>{
 const f=fixture(),settings=f.store.settings(),offset=.8+settings.behavior.alphaLevels[2]!-.1
 settings.behavior.jitter=0;settings.behavior.timerOffsets={certain:offset-2,likely:offset-1,possible:offset,unlikely:offset+1,rare:offset+2};f.store.saveSettings(settings)
 f.nominate('boundary','soon','possible');f.runtime.delivered(f.conversation,'boundary');f.advance(1200000);await f.runtime.tick()
 expect(await f.runtime.beforeReply(f.conversation,'behavior:timer:boundary',new AbortController().signal)).toBeUndefined()
})

it('restores group quota only after a confirmed reply to input, independent of mention',()=>{
 const f=fixture('group')
 for(const id of ['one','two']){f.task(id,'timer');f.runtime.delivered(f.conversation,id)}
 const cycle=()=>f.store.getMeta<{used:number;reserved:number}>(`behavior.cycle.${f.conversation}`,{used:-1,reserved:-1})
 expect(cycle().used).toBe(2)
 f.runtime.incoming(f.conversation,{...f.route,mention:true});expect(cycle().used).toBe(2)
 f.runtime.incoming(f.conversation,f.route);expect(cycle().used).toBe(2)
 f.task('response');f.nominate('response');expect(cycle().used).toBe(2)
 f.runtime.delivered(f.conversation,'response');expect(cycle().used).toBe(0)
 expect(f.store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='timer:response'").get()?.state).toBe('pending')
})

it('keeps owner timer nominations available after two proactive turns',()=>{
 const f=fixture()
 for(const id of ['one','two']){f.task(id,'timer');f.nominate(id);f.runtime.delivered(f.conversation,id)}
 expect(f.store.getMeta<{state:string}>('behavior.timer-outcome.two',{state:''}).state).toBe('scheduled')
 expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer' AND state='pending'").get()?.n).toBe(1)
})

it('supports explicitly enabled other-private timers without waking globally or locally',async()=>{
 const f=fixture('other_private'),settings=f.store.settings()
 expect(settings.behavior.scenes.other_private.timerEnabled).toBe(false)
 settings.behavior.scenes.other_private.timerEnabled=true;f.store.saveSettings(settings)
 f.nominate('other');f.runtime.delivered(f.conversation,'other');f.advance(31*60000);await f.runtime.tick()
 expect(f.runtime.status().sleep.state).toBe('sleeping')
 expect(await f.runtime.beforeReply(f.conversation,'behavior:timer:other',new AbortController().signal)).toBeUndefined()
 expect(f.runtime.status().sleep.state).toBe('sleeping')
 expect(f.store.getMeta(`behavior.local.${f.conversation}`,0)).toBe(0)
 expect(f.runtime.instruction(f.conversation,'behavior:timer:other')).toContain('继续睡觉')
})

it('cancels queued timers and releases reservations, but does not cancel started judgments',async()=>{
 const f=fixture();f.nominate('one');f.runtime.delivered(f.conversation,'one');f.advance(1200000);await f.runtime.tick()
 expect(f.runtime.cancelTimer('timer:one')).toEqual({status:'cancelled'})
 expect(f.store.getMeta<{reserved:number}>(`behavior.cycle.${f.conversation}`,{reserved:-1}).reserved).toBe(0)
 f.nominate('two');f.runtime.delivered(f.conversation,'two');f.advance(1200000);await f.runtime.tick()
 await f.runtime.beforeReply(f.conversation,'behavior:timer:two',new AbortController().signal)
 expect(f.runtime.cancelTimer('timer:two')).toEqual({status:'started'})
  const settings=f.store.settings();settings.behavior.scenes.owner_private.timerEnabled=false;f.store.saveSettings(settings)
  f.runtime.invalidateDisabledTimers()
  expect(f.runtime.deliveryAllowed(f.conversation,['behavior:timer:two'])).toBe(true)
 f.nominate('off','off');f.runtime.delivered(f.conversation,'off')
 expect(f.store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='timer:two'").get()?.state).toBe('queued')
})

it.each(['scene','adapter','context'] as const)('terminates unstarted timers on %s invalidation',async(kind)=>{
 const f=fixture();f.nominate('one');f.runtime.delivered(f.conversation,'one')
 if(kind==='scene'){const s=f.store.settings();s.behavior.scenes.owner_private.timerEnabled=false;f.store.saveSettings(s)}
 if(kind==='adapter')f.allow(false)
 if(kind==='context')f.store.clearContext(f.conversation)
 f.advance(1200000);await f.runtime.tick()
 expect(['cancelled','expired']).toContain(f.store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='timer:one'").get()?.state)
 expect(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE id='behavior:timer:one'").get()?.n).toBe(0)
})

it('expires missed deadlines beyond grace and admits one within grace without rearming',async()=>{
 const f=fixture();f.nominate('late');f.runtime.delivered(f.conversation,'late');f.advance(51*60000);await f.runtime.tick()
 expect(f.store.db.prepare("SELECT state FROM behavior_opportunities WHERE id='timer:late'").get()?.state).toBe('expired')
 f.nominate('recent');f.runtime.delivered(f.conversation,'recent');f.advance(49*60000);await f.runtime.tick();await f.runtime.tick()
 expect(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE id='behavior:timer:recent'").get()?.n).toBe(1)
})

it('shares one timer across social threads and retains the nominating thread route',()=>{
 const f=fixture('social'),other='test:social:thread-two'
 new MemoryIdentities(f.store).register({conversation:other,namespace:'main',platform:'test',kind:'social',peer:'other',adapter:'internal'})
 f.runtime.registerSocial(f.conversation,'test:shared');f.runtime.registerSocial(other,'test:shared')
 f.runtime.incoming(f.conversation,f.route);f.nominate('first');f.runtime.delivered(f.conversation,'first')
 f.runtime.incoming(other,{...f.route,target:'other-thread'})
 f.runtime.stageTimer(other,'second',{interval:'later',motivation:'likely'},f.store.settings().behavior,f.store.settingsRevision(),0)
 f.runtime.delivered(other,'second')
 expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer' AND state='pending'").get()?.n).toBe(1)
 const body=JSON.parse(String(f.store.db.prepare("SELECT body FROM behavior_opportunities WHERE id='timer:second'").get()?.body))
 expect(body.route.target).toBe('other-thread')
})
