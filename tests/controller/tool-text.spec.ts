/** Real counted Chat and durable delivery, with deterministic provider responses and no platform traffic. */
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { ModelScheduler, GatewayFailure } from '../../src/scheduler.ts'
import { CountedInference, requestSchema } from '../../src/counted-inference.ts'
import { AgentRunner } from '../../src/agent-runner.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { ConversationChat } from '../../src/chat-engine.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { toolsFor } from '../../src/tool-registry.ts'
import { BotError } from '../../src/config.ts'
import { chatRequestLimits, type ChatScene } from '../../src/chat-presets.ts'
import type { MemoryVectorSearch } from '../../src/event-memory.ts'
import type { ReplyDelivery } from '../../src/speech.ts'
import { BehaviorRuntime } from '../../src/behavior.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
const call = (id: string, name = 'lookup', args: unknown = {key:'fact'}) =>
  ({id,type:'function' as const,function:{name,arguments:JSON.stringify(args)}})
type Step = {content: string | null; calls?: ReturnType<typeof call>[]; reasoning_content?: string | null}

function fixture(scene: ChatScene, respond: (index: number, body: z.infer<typeof requestSchema>) => Step,
  memoryEnabled = false, vectors?: MemoryVectorSearch) {
  const store = new Store(':memory:'); cleanups.push(() => store.close())
  const version = 'a'.repeat(64), metadata = new SqliteMetadata(store.db)
  store.setMeta('role.local-runtime',version)
  store.saveSettings({...store.settings(),enabled:true,coalesceMs:0,chatRequestBudget:10,
    chatRetry:{offsetsMs:[1,2,3]},chatDelivery:{minimumDelayMs:0,maximumDelayMs:0},
    eventMemory:{...store.settings().eventMemory,enabled:memoryEnabled}})
  const conversation = scene === 'group' ? 'qq:11:group:44' : 'fixture:chat'
  const identities = new MemoryIdentities(store)
  identities.register({conversation,namespace:'main',platform:'fixture',kind:scene === 'owner_private' || scene === 'other_private' ? 'private' : scene,
    peer:'owner',adapter:'fixture'})
  if (scene === 'owner_private') identities.owner('main','fixture','owner')
  store.append({id:'input',conversation,selfId:'bot',sender:'owner',name:'User',time:1,direction:'in',
    segments:[{type:'text',data:{text:'京都旅行后来怎么样了？'}}]})
  const requests: z.infer<typeof requestSchema>[] = [], events: string[] = []
  const model = store.settings().chatInference.chat.model
  const availability = new ModelAvailability(metadata,[model],{quotaCooldownMs:1000,listingRefreshMs:1000,missingRefreshMs:1000,gatewayCooldownMs:1000})
  const scheduler = new ModelScheduler(availability); cleanups.push(() => scheduler.close())
  const inference = new CountedInference(scheduler,{gatewayURL:'http://127.0.0.1:1/v1',apiKey:'',timeoutMs:1000,maxRequestBytes:4194304,maxResponseBytes:1048576},
    {complete:async raw => {
      const body = requestSchema.parse(raw), index = requests.push(body) - 1
      const step = respond(index,body)
      return {id:`response-${index}`,created:1,model,choices:[{index:0,finish_reason:step.calls ? 'tool_calls' : 'stop',
        message:{role:'assistant',content:step.content,reasoning_content:step.reasoning_content ?? `private-reasoning-${index}`,...(step.calls ? {tool_calls:step.calls} : {})}}],
        usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}
    }})
  const runner = new AgentRunner(metadata,inference,{runtimeVersion:version,executionTimeoutMs:10000,maxExecutionEvents:100,contextLimit:65536,outputLimit:4096})
  const runtime = {execute:runner.execute.bind(runner)}
  const memory = memoryEnabled ? new MemoryRuntime(store,metadata,runtime,()=>true) : undefined
  if (memory) cleanups.push(() => memory.close())
  const execute = vi.fn(async () => {
    expect(store.calls().at(-1)).toMatchObject({state:'completed'})
    events.push('tool'); return 'ORCHID-47'
  })
  const registry = toolsFor(store); cleanups.push(() => registry.close())
  registry.register({id:'lookup',name:'Lookup',version:1,summary:'Look up a fact',description:'DETAILED-LOOKUP-USAGE',
    defaults:{},fields:[],configuration:z.object({}).strict(),bind:context => ({name:'lookup',effect:'read',
      parameters:z.object({key:z.string().min(1)}).strict(),authorize:context.authorize,execute})})
  const generate = createChatGenerator(store,metadata,new AttachmentStore(store,'unused-tool-text'),runtime,8,()=>true,memory,vectors)
  const body = (text: string) => scene === 'group'
    ? {version:'qq-reply-v2',brief:'Reply',replyToTrigger:true,messages:[{segments:[{type:'text',text}]}]}
    : {brief:'Reply',messages:[text]}
  const text = (message: string, tools?: string[]) => JSON.stringify({is_main_text:true,
    reply:memoryEnabled ? {version:'miku-memory-v1',reply:body(message),memoryActions:{thaw:[]}} : body(message),
    ...(tools ? {tools} : {})})
  const run = (delivery?: ReplyDelivery) => generate(conversation,new AbortController().signal,'dispatch',delivery)
  const chat = (send?: (text: string) => void) => {
    const engine = new ConversationChat(store,generate,{kind:'external',selfId:'bot',owns:()=>true,allowed:()=>true,
      send:async (_route,message,identity) => {events.push(message); send?.(message); return identity}}, {allowed:()=>true})
    cleanups.push(() => engine.close())
    store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES('dispatch',?,'queued',1,?)")
      .run(conversation,JSON.stringify({target:'target',type:scene === 'group' ? 'group' : 'private',mention:false,messageIds:['input']}))
    engine.wake(conversation)
    return engine
  }
  return {store,metadata,requests,events,execute,generate,conversation,memory,body,text,run,chat}
}

it('survives a provider wait after selection and replays both reasoning messages without repeating text or tools',async()=>{
  const f = fixture('owner_private',(index,body)=>{
    if (index === 0) return {content:f.text('Checking',['lookup'])}
    if (body.messages.find(message=>message.content===f.text('Checking',['lookup']))?.reasoning_content !== 'private-reasoning-0')
      throw new GatewayFailure('invalid_request_error',undefined,400)
    if (index === 1) throw new GatewayFailure('gateway_http_error',undefined,503)
    if (index === 2) return {content:f.text('Reading'),calls:[call('only-call')]}
    expect(body.messages.filter(message=>message.reasoning_content !== undefined).map(message=>message.reasoning_content))
      .toEqual(['private-reasoning-0','private-reasoning-2'])
    return {content:f.text('Done')}
  })
  const engine = f.chat()
  await expect.poll(()=>engine.busy).toBe(false)
  expect(f.requests).toHaveLength(4)
  expect(f.events).toEqual(['Checking','Reading','tool','Done'])
  expect(f.execute).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(f.store.visibleContext(f.conversation))).not.toContain('private-reasoning')
})

it.each([false,true])('ends a direct first response successfully with text=%s',async visible => {
  const f = fixture('other_private',() => ({content:visible ? f.text('Hello') : '{"is_main_text":false}'}))
  const engine = f.chat()
  await expect.poll(() => engine.busy).toBe(false)
  expect(f.requests).toHaveLength(1)
  expect(f.events).toEqual(visible ? ['Hello'] : [])
  expect(f.store.db.prepare("SELECT state FROM tasks WHERE id='dispatch'").get()?.state).toBe(visible ? 'sent' : 'skipped')
  expect(f.store.db.prepare('SELECT state FROM chat_jobs').get()?.state).toBe('completed')
})

it.each([false,true])('delivers both selection and parameter text in order, selection text=%s',async visible => {
  const f = fixture('other_private',(index,body) => {
    if (index === 0) {
      expect(body.tools).toEqual([])
      expect(JSON.stringify(body.messages)).not.toContain('DETAILED-LOOKUP-USAGE')
      return {content:visible ? f.text('Checking',['lookup']) : '{"is_main_text":false,"tools":["lookup"]}'}
    }
    if (index === 1) {
      if (body.messages.find(message=>message.reasoning_content === 'private-reasoning-0') === undefined)
        throw new GatewayFailure('invalid_request_error',undefined,400)
      expect(JSON.stringify(body.messages)).toContain('DETAILED-LOOKUP-USAGE')
      expect(f.events).toEqual(visible ? ['Checking'] : [])
      return {content:f.text('Reading'),calls:[call('lookup-1')]}
    }
    expect(body.tools).toEqual([])
    expect(body.messages.filter(message=>message.reasoning_content !== undefined).map(message=>message.reasoning_content))
      .toEqual(['private-reasoning-0','private-reasoning-1'])
    expect(JSON.stringify(body.messages)).toContain('Reading')
    expect(JSON.stringify(body.messages)).toContain('ORCHID-47')
    expect(f.events).toEqual([...(visible ? ['Checking'] : []),'Reading','tool'])
    return {content:f.text('Result')}
  })
  const engine = f.chat(message => {
    if (message !== 'Result') expect(f.store.db.prepare('SELECT state FROM chat_jobs').get()?.state).toBe('running')
  })
  await expect.poll(() => engine.busy).toBe(false)
  expect(f.events).toEqual([...(visible ? ['Checking'] : []),'Reading','tool','Result'])
  expect(f.execute).toHaveBeenCalledTimes(1)
  expect(f.requests).toHaveLength(3)
  expect(f.store.visibleContext(f.conversation).filter(message => message.direction === 'out')).toHaveLength(visible ? 3 : 2)
})

it('rejects an entire invalid mixed batch before its text or tools have effects',async () => {
  const f = fixture('other_private',index => index === 0
    ? {content:'{"is_main_text":false,"tools":["lookup"]}'}
    : index === 1 ? {content:f.text('Must not send'),calls:[call('good'),call('bad','lookup',{})]}
      : {content:f.text('Fallback')})
  const engine = f.chat()
  await expect.poll(() => engine.busy).toBe(false)
  expect(f.events).toEqual(['Fallback'])
  expect(f.execute).not.toHaveBeenCalled()
  expect(f.requests).toHaveLength(3)
})

it('corrects calls embedded in content with a native-call hint before any tool effects',async()=>{
  const f=fixture('owner_private',(index,body)=>{
    if(index===0)return {content:'{"is_main_text":false,"tools":["lookup"]}'}
    if(index===1)return {content:JSON.stringify({is_main_text:false,tool_calls:[call('wrong-location')]})}
    if(index===2) {
      expect(JSON.stringify(body.messages)).toContain('Use native message.tool_calls')
      expect(f.execute).not.toHaveBeenCalled()
      return {content:null,calls:[call('correct-location')]}
    }
    return {content:f.text('Done')}
  })
  await expect(f.run()).resolves.toEqual(['Done'])
  expect(f.execute).toHaveBeenCalledTimes(1)
  expect(f.requests).toHaveLength(4)
})

it.each(['owner_private','other_private','group','social'] as const)('counts failed dispatched requests against the fixed %s limit',async scene => {
  const f = fixture(scene,() => {throw new GatewayFailure('invalid_gateway_response')})
  await expect(f.run()).rejects.toMatchObject({code:'invalid_gateway_response'})
  expect(f.requests).toHaveLength(chatRequestLimits[scene])
  expect(f.store.db.prepare('SELECT state FROM chat_jobs').get()?.state).toBe('failed')
  const run = f.store.db.prepare("SELECT value FROM meta WHERE key LIKE 'role.run.%'").get()
  expect(JSON.parse(String(run?.value))).toMatchObject({attempts:chatRequestLimits[scene],maxRequests:chatRequestLimits[scene],requestPolicy:'scene-v1'})
})

it('refuses silence on the last request without requesting a fourth response in other-private chat',async () => {
  const f = fixture('other_private',index => {
    if (index < 2) throw new GatewayFailure('invalid_gateway_response')
    return {content:'{"is_main_text":false}'}
  })
  await expect(f.run()).rejects.toMatchObject({code:'CHAT_FINAL_REQUIRED'})
  expect(f.requests).toHaveLength(3)
})

it('resumes a confirmed intermediate receipt after a checkpoint failure without sending twice',async () => {
  const f = fixture('owner_private',index => index === 0 ? {content:f.text('Checking',['lookup'])}
    : index === 1 ? {content:null,calls:[call('one')]} : {content:f.text('Done')})
  let first = true
  const write = f.metadata.write.bind(f.metadata)
  vi.spyOn(f.metadata,'write').mockImplementation((key,value) => {
    if (first && key === 'chat.tool-turn.dispatch' && z.object({output:z.object({delivered:z.literal(true)})}).safeParse(value).success) {
      first = false; throw new Error('Known receipt checkpoint failure')
    }
    write(key,value)
  })
  const engine = f.chat()
  await expect.poll(() => engine.busy).toBe(false)
  expect(f.events).toEqual(['Checking','tool','Done'])
  expect(f.requests).toHaveLength(3)
})

it('stops an unknown intermediate send before tools and further inference',async () => {
  const f = fixture('other_private',() => ({content:f.text('Checking',['lookup'])}))
  const engine = f.chat(() => {throw new BotError('ONEBOT_OUTCOME_UNKNOWN','No receipt')})
  await expect.poll(() => engine.busy).toBe(false)
  expect(f.requests).toHaveLength(1)
  expect(f.execute).not.toHaveBeenCalled()
  expect(f.store.db.prepare('SELECT state FROM chat_deliveries').get()?.state).toBe('unknown')
})

it('can abandon a selected tool silently after acknowledged text without completing another request',async () => {
  const f = fixture('other_private',index => ({content:index === 0 ? f.text('Checking',['lookup']) : '{"is_main_text":false}'}))
  const engine = f.chat()
  await expect.poll(() => engine.busy).toBe(false)
  expect(f.requests).toHaveLength(2)
  expect(f.events).toEqual(['Checking'])
  expect(f.execute).not.toHaveBeenCalled()
  expect(f.store.db.prepare("SELECT state FROM tasks WHERE id='dispatch'").get()?.state).toBe('sent')
})

it('validates accompanying text before admitting a native batch',async () => {
  const f = fixture('other_private',index => index === 0 ? {content:'{"is_main_text":false,"tools":["lookup"]}'}
    : index === 1 ? {content:'{"is_main_text":true,"reply":{"brief":"invalid","messages":[]}}',calls:[call('unadmitted')]}
      : {content:f.text('Safe answer')})
  const engine = f.chat()
  await expect.poll(() => engine.busy).toBe(false)
  expect(f.events).toEqual(['Safe answer'])
  expect(f.execute).not.toHaveBeenCalled()
  expect(f.metadata.read(`role.run-tools.${String(f.store.db.prepare('SELECT run_id FROM conversation_runs').get()?.run_id)}`)).toBeNull()
})

it('stages final timer and thaw actions once after intermediate text',async () => {
  const f = fixture('owner_private',index => {
    if (index === 0) return {content:f.text('Checking',['lookup'])}
    if (index === 1) return {content:null,calls:[call('read')]}
    const result = JSON.parse(f.text('Done'))
    result.reply.behaviorActions = {nextTimer:{interval:'off',motivation:'rare'}}
    return {content:JSON.stringify(result)}
  },true)
  const behavior = new BehaviorRuntime(f.store,{judge:async () => {throw new Error('No external judgments')}},()=>true,()=>{})
  cleanups.push(() => behavior.close())
  const timer = vi.spyOn(behavior,'stageTimer'), thaw = vi.spyOn(f.memory!.events,'stageThaws')
  await expect(f.run({audioOutput:false,checkAudio:async () => {},deliver:async () => {throw new Error('No voice')},
    intermediate:async () => {
      expect(timer).not.toHaveBeenCalled()
      expect(thaw).not.toHaveBeenCalled()
      expect(f.store.getMeta('behavior.delivered.dispatch',false)).toBe(false)
      return {delivered:true,deliveryId:'intermediate'}
    }})).resolves.toEqual(['Done'])
  expect(timer).toHaveBeenCalledTimes(1)
  expect(thaw).toHaveBeenCalledTimes(1)
})

it('finishes fuzzy then vector retrieval within four owner-private requests',async () => {
  const vector = vi.fn(async (_query: string,candidates: {id:string;revision:number}[],exclude: string[]) => {
    expect(exclude).toEqual(['fuzzy'])
    return candidates.filter(item => item.id === 'vector')
  })
  const f = fixture('owner_private',(index,body) => {
    if (index === 0) return {content:'{"is_main_text":false,"tools":["search_memory"]}'}
    if (index === 1) return {content:null,calls:[call('fuzzy-call','search_memory',{query:'京都'})]}
    if (index === 2) {
      expect(body.messages.filter(message=>message.reasoning_content !== undefined).map(message=>message.reasoning_content))
        .toEqual(['private-reasoning-0','private-reasoning-1'])
      expect(body.tools?.map(tool => tool.function.name)).toEqual(['search_memory'])
      expect(JSON.stringify(body.messages)).toContain('Fuzzy fact')
      return {content:null,calls:[call('vector-call','search_memory',{query:'旅の思い出'})]}
    }
    expect(body.tools).toEqual([])
    expect(JSON.stringify(body.messages)).toContain('Vector fact')
    expect(body.messages.filter(message=>message.reasoning_content !== undefined).map(message=>message.reasoning_content))
      .toEqual(['private-reasoning-0','private-reasoning-1','private-reasoning-2'])
    return {content:f.text('Both facts')}
  },true,{search:vector})
  for (const [id,title,facts] of [['fuzzy','京都','Fuzzy fact'],['vector','旅行','Vector fact']]) f.memory!.events.save({
    id:id!,namespace:'main',conversation:f.conversation,title:title!,facts:facts!,tags:[title!],actualFeelings:'',reflectionFeelings:'',
    occurredAt:'2026-11-05',heat:1,status:'active',revision:1,sources:[{message:'input',seq:1,platform:'fixture',account:'owner',time:1}],
    createdAt:1,updatedAt:1,task:'fixture',mergedInto:null},'fixture')
  await expect(f.run()).resolves.toEqual(['Both facts'])
  expect(f.requests).toHaveLength(4)
  expect(vector).toHaveBeenCalledTimes(1)
  expect(f.store.db.prepare('SELECT step FROM memory_searches ORDER BY step').all()).toEqual([{step:1},{step:2}])
})

it.each(['other_private','group','social'] as const)('opens only fuzzy retrieval in %s',async scene => {
  const vector = vi.fn(async () => [])
  const f = fixture(scene,(index,body) => {
    if (index === 0) return {content:'{"is_main_text":false,"tools":["search_memory"]}'}
    if (index === 1) return {content:null,calls:[call('fuzzy','search_memory',{query:'京都'})]}
    expect(body.tools).toEqual([])
    return {content:f.text('Available facts')}
  },true,{search:vector})
  await f.run()
  expect(f.requests).toHaveLength(3)
  expect(vector).not.toHaveBeenCalled()
  expect(f.store.db.prepare('SELECT step FROM memory_searches').all()).toEqual([{step:1}])
})
