import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, isAbsolute } from 'node:path'
import type { AdapterId, ConversationId, ParticipantId, MessageId } from '../../src/chat-platform.ts'
/** Real counted inference and durable delivery with a synthetic, keyless model transport. */
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { ModelScheduler, GatewayFailure } from '../../src/scheduler.ts'
import { CountedInference, requestSchema } from '../../src/counted-inference.ts'
import { AgentRunner } from '../../src/agent-runner.ts'
import { StoryRuntime, failedStoryDiary, storyIdleMs } from '../../src/story-runtime.ts'
import { ConversationChat } from '../../src/chat-engine.ts'
import { currentStory } from '../../src/story-state.ts'
import { pluginsFor, commandText } from '../../src/conversation-plugins.ts'
import { localReference } from '../../src/window-augmentation.ts'
import { buildConversationContext } from '../../src/conversation-context.ts'
import { z } from 'zod'
import { ConsoleServer } from '../../src/console-server.ts'
import type { ConsoleRemote } from '../../src/console-types.ts'
import type { Application } from '../../src/application.ts'
import { chatDeliverySchema, deliverChatBatch } from '../../src/chat-delivery.ts'
import { publishMasterProfile } from '../../src/master-template.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { toolsFor } from '../../src/tool-registry.ts'
import { windowRefreshFor } from '../../src/window-refresh.ts'
import { BehaviorRuntime } from '../../src/behavior.ts'
import { ChatEmotion } from '../../src/chat-emotion.ts'
import { readWindowEntries } from '../../src/window-entries.ts'
import { renderPrompt } from '../../src/functional-prompts.ts'
import type { ChatGenerator } from '../../src/chat-engine.ts'
import { captureInference } from '../../src/inference.ts'
import { saveChatJob } from '../../src/chat-jobs.ts'
import { digest } from '../../src/config.ts'

const cleanup:Array<()=>void|Promise<void>>=[]
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close()})
const conversation='internal:companion'
type Request=z.infer<typeof requestSchema>
async function fixture(options:{path?:string;realNormal?:boolean;response?:(body:Request)=>unknown;diary?:(request:Request,attempt:number)=>string;maximumBytes?:number}={}) {
  const store=new Store(options.path??':memory:')
  store.saveSettings({...store.settings(),enabled:true,coalesceMs:0,chatRetry:{offsetsMs:[1,2,3]},chatContext:{retainedMessages:2,refreshAtMessages:4},
    chatDelivery:{minimumDelayMs:0,maximumDelayMs:0},eventMemory:{...store.settings().eventMemory,enabled:false}})
  store.setMeta('role.local-runtime','a'.repeat(64))
  store.db.prepare('INSERT OR IGNORE INTO memory_contexts VALUES(?,?,?,?,?,?)').run(conversation,'main','internal','private','internal:owner','internal')
  const metadata=new SqliteMetadata(store.db),requests:Request[]=[],availability=new ModelAvailability(metadata,[store.settings().chatInference.chat.model],{quotaCooldownMs:1,listingRefreshMs:1,missingRefreshMs:1,gatewayCooldownMs:1})
  const scheduler=new ModelScheduler(availability)
  let diaryAttempts=0
  const inference=new CountedInference(scheduler,{gatewayURL:'http://127.0.0.1:1',apiKey:'',timeoutMs:1000,maxRequestBytes:options.maximumBytes??1000000,maxResponseBytes:1000000},{complete:async raw=>{
    const body=requestSchema.parse(raw);requests.push(structuredClone(body))
    const diary=body.messages.some(message=>typeof message.content==='string'&&(message.content.includes('只输出非空自然语言日记正文')||message.content.includes('仅这一次结束任务')))
    if(options.response&&!diary)return options.response(body)
    const inStory=body.messages.some(message=>typeof message.content==='string'&&message.content.includes('程序已关闭本轮所有工具'))
    const reply={brief:'story',messages:[inStory?'一起继续这段故事。':'普通聊天回复。']}
    const content=diary?options.diary?.(body,++diaryAttempts)??JSON.stringify({diary:'我很喜欢这次共同创作的虚构故事，结束后还记得那份轻松。'}):JSON.stringify(inStory?reply:{is_main_text:true,reply})
    return {id:'synthetic',created:1,model:body.model,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content}}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}
  }})
  const runner=new AgentRunner(metadata,inference,{runtimeVersion:'a'.repeat(64),executionTimeoutMs:2000,maxExecutionEvents:100,contextLimit:65536,outputLimit:16384})
  const story=new StoryRuntime(store,metadata,{image:async()=>{throw new Error('No fixture images')}},runner,()=>true)
  const registry=pluginsFor(store)
  registry.change('story-mode',{revision:registry.configuration('story-mode').revision,enabled:true,config:{scenes:{owner_private:true,other_private:true,group:true,social:true},conversations:[conversation]}})
  await registry.start()
  const normalGenerator=createChatGenerator(store,metadata,new AttachmentStore(store,'unused-story-fixture'),runner,8,()=>true)
  const normal=Object.assign(vi.fn<ChatGenerator>(options.realNormal?normalGenerator:async()=>['普通聊天回复。']),{staticMessages:normalGenerator.staticMessages!})
  const chat=new ConversationChat(store,normal,{kind:'local',selfId:'miku',owns:()=>true,allowed:()=>true},{allowed:()=>true})
  let next=store.messageSequence(conversation)
  const send=(text:string,extra:Parameters<typeof commandText>[0]=[],conv=conversation,actor='owner')=>{
    const id=`input-${++next}`
    store.transaction(()=>{chat.admit({adapter:'internal' as AdapterId,conversation:conv as ConversationId,id:id as MessageId,participant:actor as ParticipantId,role:'user',name:'Owner',time:Date.now(),segments:[{type:'text',data:{text}},...extra]},'miku' as ParticipantId,{target:conv,type:conv.includes(':group:')?'group':'private',mention:false})})
    chat.wake(conv);return id
  }
  const idle=()=>vi.waitFor(()=>{expect(chat.busy).toBe(false)},{timeout:3000,interval:5})
  let closed=false
  const close=async()=>{if(closed)return;closed=true;await chat.close();await windowRefreshFor(store)?.close();await registry.close();await toolsFor(store).close();await scheduler.close();store.close()}
  cleanup.push(close)
  return {store,story,registry,requests,normal,send,idle,chat,metadata,close}
}
it('consumes standalone commands without model work and keeps literal and quoted uses ordinary',async()=>{
  const f=await fixture()
  const id=f.send('  /故事模式  ');await f.idle()
  expect(f.requests).toHaveLength(0);expect(f.normal).not.toHaveBeenCalled()
  expect(currentStory(f.store,conversation)?.state).toBe('active')
  expect(f.store.context(conversation)).toHaveLength(0)
  expect(f.store.db.prepare('SELECT count(*) n FROM messages').get()?.n).toBe(2)
  const last=currentStory(f.store,conversation)!.lastActivity
  f.store.transaction(()=>expect(f.chat.admit({adapter:'internal' as AdapterId,conversation:conversation as ConversationId,id:id as MessageId,participant:'owner' as ParticipantId,role:'user',name:'Owner',time:Date.now(),segments:[{type:'text',data:{text:'/故事模式'}}]} as Parameters<ConversationChat['admit']>[0],'miku' as ParticipantId,{target:conversation,type:'private',mention:false})).toBe(false))
  expect(currentStory(f.store,conversation)?.lastActivity).toBe(last)
  f.send('/故事模式');await f.idle();expect(f.requests).toHaveLength(0)
  expect(commandText([{type:'at',data:{qq:'miku'}},{type:'text',data:{text:'/故事模式'}}],'miku')).toBe('/故事模式')
  for(const segments of [[{type:'text',data:{text:'我提到了 /故事模式'}}],[{type:'text',data:{text:'/故事模式'}},{type:'reply',data:{id:'earlier'}}],[{type:'text',data:{text:'/故事模式'}},{type:'image',data:{attachmentId:'x'}}]])
    expect(f.registry.matches(segments,'miku')).toBe(false)
})
it('requires both scene and allowlist and consumes disabled commands without inference',async()=>{
  const f=await fixture()
  f.registry.change('story-mode',{revision:1,config:{conversations:[]}});await f.registry.start()
  f.send('/故事模式');await f.idle()
  expect(currentStory(f.store,conversation)).toBeNull();expect(f.requests).toHaveLength(0);expect(f.normal).not.toHaveBeenCalled()
  expect(()=>f.registry.change('story-mode',{revision:0,enabled:true})).toThrow('Reload tool settings')
})
it('freezes a long story across threshold and settings changes, then exposes one diary and retains raw history',async()=>{
  const f=await fixture()
  f.store.append({id:'before',conversation,selfId:'miku',sender:'owner',name:'Owner',time:1,direction:'in',segments:[{type:'text',data:{text:'进入前上下文标记'}}]})
  f.send('/故事模式');await f.idle()
  for(let i=0;i<6;i++){
    if(i===3) f.store.saveSettings({...f.store.settings(),chatContext:{retainedMessages:1,refreshAtMessages:2}})
    f.send(`故事原文-${i}`);await f.idle()
  }
  expect(f.requests).toHaveLength(6)
  const prefix=f.requests[0]!.messages[0]
  for(const request of f.requests){expect(request.messages[0]).toEqual(prefix);expect(JSON.stringify(request.messages)).toContain('进入前上下文标记');expect(request.tools).toEqual([]);expect(request.tool_choice).toBe('none')}
  expect(JSON.stringify(f.requests.at(-1))).toContain('故事原文-0')
  expect(f.store.db.prepare('SELECT count(*) n FROM chat_reply_receipts').get()?.n).toBe(0)
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'chat.emotion.settlement.%'").get()?.n).toBe(0)
  expect(f.store.db.prepare('SELECT count(*) n FROM window_refresh_groups').get()?.n).toBe(0)
  f.send('/结束故事模式');await f.idle()
  expect(f.requests).toHaveLength(7)
  const summary=JSON.stringify(f.requests.at(-1)!.messages)
  expect(summary).toContain('进入前上下文标记');expect(summary).toContain('故事原文-0');expect(summary).toContain('故事原文-5');expect(summary).toContain('一起继续这段故事。')
  expect(currentStory(f.store,conversation)).toBeNull()
  const visible=JSON.stringify(f.store.context(conversation,100))
  expect(visible).toContain('共同创作的虚构故事');expect(visible).not.toContain('故事原文-');expect(visible).not.toContain('/故事模式')
  expect(localReference(f.store,conversation,'input-2',Number.MAX_SAFE_INTEGER)).toBeNull()
  expect(f.store.db.prepare("SELECT count(*) n FROM messages WHERE body LIKE '%故事原文-%'").get()?.n).toBe(6)
  const rebuilt=await buildConversationContext(f.store,{image:async()=>''},conversation)
  expect(JSON.stringify(rebuilt)).not.toContain('故事原文-')
  f.send('下一条正常消息');await f.idle();expect(f.normal).toHaveBeenCalledOnce()
})
it('reinforces direct explicit story output on story replies while the diary and ordinary chat stay unchanged',async()=>{
  const f=await fixture({realNormal:true})
  f.send('/故事模式');await f.idle()
  f.send('往下写得更露骨一点');await f.idle()
  const story=JSON.stringify(f.requests.at(-1)!.messages)
  expect(story).toContain('故事模式是双方自愿的共同虚构创作')
  expect(story).toContain('直接写出来')
  expect(story).toContain('不用隐喻代称')
  f.send('/结束故事模式');await f.idle()
  expect(JSON.stringify(f.requests.at(-1)!.messages)).not.toContain('故事模式是双方自愿的共同虚构创作')
  f.send('回到平常聊天');await f.idle()
  expect(JSON.stringify(f.requests.at(-1)!.messages)).not.toContain('故事模式是双方自愿的共同虚构创作')
})
it('repairs one invalid diary output with a bounded reason and publishes only its valid replacement',async()=>{
  const f=await fixture({diary:(_body,attempt)=>attempt===1?'{}':JSON.stringify({diary:'这次虚构故事让我感到开心。',emotionDelta:{开心:0.1}})})
  f.send('/故事模式');await f.idle();f.send('故事材料');await f.idle();f.send('/结束故事模式');await f.idle()
  expect(f.requests).toHaveLength(3)
  expect(JSON.stringify(f.requests.at(-1))).toContain('$.diary')
  expect(f.store.db.prepare('SELECT count(*) n FROM context_overrides').get()?.n).toBe(1)
  expect(JSON.stringify(f.store.context(conversation,100))).toContain('这次虚构故事让我感到开心。')
  expect(new ChatEmotion(f.store).state(conversation)).toMatchObject({revision:1,values:{开心:10}})
})
it.each(['provider','output'] as const)('installs a fixed replacement after exhausted %s retries without reviving the story',async kind=>{
  const f=await fixture({diary:()=>{if(kind==='provider')throw new GatewayFailure('gateway_http_error',undefined,503);return '{}'}})
  f.send('/故事模式');await f.idle();f.send('不能重新出现在正常上下文里的故事');await f.idle();f.send('/结束故事模式');await f.idle()
  expect(f.requests).toHaveLength(kind==='provider'?5:3)
  expect(currentStory(f.store,conversation)).toBeNull()
  expect(JSON.stringify(f.store.context(conversation,100))).toContain(failedStoryDiary)
  expect(JSON.stringify(f.store.context(conversation,100))).not.toContain('不能重新出现')
  expect(new ChatEmotion(f.store).state(conversation).revision).toBe(0)
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'chat.emotion.settlement.%'").get()?.n).toBe(0)
  f.chat.resume();await f.idle();expect(f.requests).toHaveLength(kind==='provider'?5:3)
})
it('ends at the input deadline before classifying a late message and does not extend activity on replies',async()=>{
  const f=await fixture();f.send('/故事模式');await f.idle();f.send('最后一条故事消息');await f.idle()
  const session=currentStory(f.store,conversation)!
  f.store.db.prepare('UPDATE story_sessions SET last_activity=? WHERE id=?').run(Date.now()-storyIdleMs-1,session.id)
  const late=f.send('超时后的普通消息');await f.idle()
  expect(f.store.db.prepare('SELECT reason FROM story_sessions WHERE id=?').get(session.id)?.reason).toBe('idle')
  expect(f.store.db.prepare('SELECT story FROM plugin_hidden_messages WHERE conversation=? AND message=?').get(conversation,late)).toBeUndefined()
  expect(f.normal).toHaveBeenCalledOnce()
  expect(JSON.stringify(f.requests.at(-1)!.messages)).not.toContain('超时后的普通消息')
})
it('automatically ends an oversized story without trimming or dispatching an oversized request',async()=>{
  const f=await fixture({maximumBytes:16000});f.send('/故事模式');await f.idle();f.send('超大故事'.repeat(10000));await f.idle()
  expect(currentStory(f.store,conversation)).toBeNull()
  expect(f.store.db.prepare('SELECT reason FROM story_sessions').get()?.reason).toBe('limit')
  expect(f.requests).toHaveLength(0)
  expect(JSON.stringify(f.store.context(conversation,100))).toContain(failedStoryDiary)
})
it('ends a story on a definite provider context rejection even when its error code is generic',async()=>{
  const f=await fixture({response:()=>{throw new GatewayFailure('invalid_request_error',undefined,400,undefined,{error:{message:'The prompt exceeds the maximum context length.'}})}})
  f.send('/故事模式');await f.idle();f.send('provider limited story');await f.idle()
  expect(currentStory(f.store,conversation)).toBeNull()
  expect(f.store.db.prepare('SELECT reason FROM story_sessions').get()?.reason).toBe('limit')
  expect(f.requests).toHaveLength(2)
})
it('clears owned story content and replacements while retaining content-free accounting',async()=>{
  const f=await fixture();f.send('/故事模式');await f.idle();f.send('待清空故事');await f.idle()
  f.store.clearContext(conversation)
  expect(currentStory(f.store,conversation)).toBeNull()
  for(const table of ['story_sessions','plugin_hidden_messages','conversation_plugin_commands','context_overrides'])expect(f.store.db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n).toBe(0)
})

it('exposes revisioned plugin APIs with strict input, conflicts and same-origin protection',async()=>{
  const f=await fixture()
  const server=new ConsoleServer({} as ConsoleRemote,new Map(),65536,undefined,undefined,{store:f.store,story:f.story} as Application)
  cleanup.push(()=>server.close())
  const origin=`http://127.0.0.1:${await server.start(0)}`
  const request=(body:unknown,from=origin)=>fetch(origin+'/api/plugins/story-mode',{method:'PATCH',headers:{origin:from,'content-type':'application/json'},body:JSON.stringify(body)})
  expect((await fetch(origin+'/api/plugins')).status).toBe(200)
  expect(await (await fetch(origin+'/api/plugins/story-mode/config')).json()).toMatchObject({revision:1,enabled:true})
  expect((await request({revision:1,enabled:false},'http://foreign.invalid')).status).toBe(403)
  expect((await request({revision:1,config:{scenes:{group:'yes'}}})).status).toBe(403)
  expect((await request({revision:1,enabled:false})).status).toBe(200)
  expect((await request({revision:1,enabled:true})).status).toBe(409)
  expect((await request({revision:2,enabled:true,executable:'untrusted'})).status).toBe(403)
  expect(await (await fetch(origin+'/api/plugins/story-mode/sessions')).json()).toEqual([])
  expect(f.requests).toHaveLength(0)
})

it('settles an in-flight story send but stops later bubbles before freezing the diary',async()=>{
  const f=await fixture();f.send('/故事模式');await f.idle()
  const session=currentStory(f.store,conversation)!
  const body=chatDeliverySchema.parse({story:session.id,ids:['boundary-send'],target:conversation,type:'private',mention:false,version:null,
    minimumDelayMs:0,maximumDelayMs:0,items:['confirmed story bubble','unsent story bubble'].map(text=>({text,state:'pending',nextAt:null,messageId:null}))})
  f.store.db.prepare('INSERT INTO chat_deliveries VALUES(?,?,?,?,?)').run('boundary-send',conversation,0,'ready',JSON.stringify(body))
  let release!:()=>void,entered!:()=>void
  const ready=new Promise<void>(resolve=>{entered=resolve}),gate=new Promise<void>(resolve=>{release=resolve})
  let sends=0
  const delivering=deliverChatBatch(f.store,{kind:'external',selfId:'miku',owns:()=>true,allowed:()=>true,send:async()=>{sends++;entered();await gate;return 'confirmed-bubble'}},'boundary-send',new AbortController().signal)
  await ready;f.story.end(conversation,'command');release();await delivering
  expect(sends).toBe(1)
  f.chat.wake(conversation);await f.idle()
  const diary=JSON.stringify(f.requests.at(-1)!.messages)
  expect(diary).toContain('confirmed story bubble');expect(diary).not.toContain('unsent story bubble')
})

it('waits for a previously received QQ message before committing the final diary',async()=>{
  const f=await fixture();f.send('/故事模式');await f.idle()
  f.store.db.prepare("INSERT INTO qq_receipts(conversation,id,state,selected,body) VALUES(?,?,'preparing',1,'{}')").run(conversation,'queued-media')
  f.story.receipt(conversation,'queued-media',true)
  f.story.end(conversation,'command')
  expect(f.story.needsWake(conversation)).toBe(false)
  expect(await f.story.prepareMode(conversation,new AbortController().signal)).toBe(false)
  expect(f.requests).toHaveLength(0)
  f.send('after pending boundary');await f.idle();expect(f.normal).not.toHaveBeenCalled()
  f.store.append({id:'queued-media',conversation,selfId:'miku',sender:'owner',name:'Owner',time:Date.now(),direction:'in',segments:[{type:'text',data:{text:'receipt before end'}}]})
  f.store.db.prepare("UPDATE qq_receipts SET state='committed' WHERE conversation=? AND id='queued-media'").run(conversation)
  f.chat.wake(conversation);await f.idle()
  expect(JSON.stringify(f.requests.at(-1)!.messages)).toContain('receipt before end')
})

it('lets another group participant end a shared story while other conversations continue normally',async()=>{
  const f=await fixture(),group='qq:100:group:200'
  f.store.db.prepare('INSERT INTO memory_contexts VALUES(?,?,?,?,?,?)').run(group,'main','qq','group','200','qq')
  f.store.db.prepare('INSERT INTO adapter_plugins VALUES(?,?,?)').run('qq',1,JSON.stringify({ownerAccount:'300'}))
  publishMasterProfile(f.store,'qq',{account:'300',nickname:'Fixture owner',platform:'QQ'})
  f.registry.change('story-mode',{revision:1,config:{conversations:[conversation,group]}});await f.registry.start()
  f.send('/故事模式',[],group,'400');await f.idle()
  expect(currentStory(f.store,group)?.state).toBe('active')
  f.send('普通会话仍可回复');await f.idle();expect(f.normal).toHaveBeenCalledOnce()
  f.send('群故事来讯',[],group,'500');await f.idle()
  f.send('/结束故事模式',[],group,'600');await f.idle()
  expect(currentStory(f.store,group)).toBeNull()
  expect(f.requests).toHaveLength(2)
})

it('rejects unsolicited native tool calls before effects even though descriptions remain in the prefix',async()=>{
  const f=await fixture({response:body=>({id:'synthetic-tool',created:1,model:body.model,choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,
    tool_calls:[{id:'forbidden',type:'function',function:{name:'read_files',arguments:'{}'}}]}}]})})
  f.send('/故事模式');await f.idle();f.send('不能调用工具');await f.idle()
  expect(f.requests).toHaveLength(2)
  expect(f.requests[0]!.tools).toEqual([])
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'role.run-tools.%'").get()?.n).toBe(0)
  expect(f.store.db.prepare('SELECT count(*) n FROM chat_reply_receipts').get()?.n).toBe(0)
})

it('allows a second application command plugin without changing Chat dispatch and rejects command conflicts',async()=>{
  const f=await fixture()
  const plugin={id:'fixture-command',version:1,name:'Fixture',summary:'Fixture',description:'Fixture',configuration:z.object({}).strict(),defaults:{},fields:[],commands:['/fixture'],intercept:()=>({notice:'Fixed fixture notice'})}
  f.registry.register(plugin);await f.registry.start()
  expect(()=>f.registry.register({...plugin,id:'conflict'})).toThrow('/fixture')
  f.send('/fixture');await f.idle()
  expect(f.requests).toHaveLength(0);expect(f.normal).not.toHaveBeenCalled()
  expect(f.store.context(conversation)).toHaveLength(0)
  expect(f.store.db.prepare("SELECT count(*) n FROM messages WHERE body LIKE '%Fixed fixture notice%'").get()?.n).toBe(1)
})

it('restores the frozen story after reopening SQLite and replaces it once on completion',async()=>{
  const root=await mkdtemp(join(tmpdir(),'miku-story-'))
  cleanup.push(async()=>{
    const child=relative(resolve(tmpdir()),resolve(root))
    if(isAbsolute(child)||child.includes('..')||!child.startsWith('miku-story-'))throw new Error('Unexpected story fixture path')
    await rm(root,{recursive:true,force:true})
  })
  const path=join(root,'controller.sqlite'),first=await fixture({path})
  first.send('/故事模式');await first.idle();first.send('重启前的故事内容');await first.idle()
  const original=currentStory(first.store,conversation)!
  await first.close()
  const second=await fixture({path,diary:()=>JSON.stringify({diary:'RESTART-DIARY',emotionDelta:{开心:0.2}})});second.chat.resume();await second.idle()
  expect(currentStory(second.store,conversation)?.id).toBe(original.id)
  expect(currentStory(second.store,conversation)?.body.base).toEqual(original.body.base)
  expect(second.requests).toHaveLength(0)
  second.send('重启后的故事内容');await second.idle()
  expect(JSON.stringify(second.requests[0]!.messages)).toContain('重启前的故事内容')
  second.send('/结束故事模式');await second.idle()
  expect(second.store.db.prepare('SELECT count(*) n FROM context_overrides').get()?.n).toBe(1)
  expect(JSON.stringify(second.store.context(conversation,100))).not.toContain('重启前的故事内容')
  expect(new ChatEmotion(second.store).state(conversation).values.开心).toBe(20)
  await second.close()
  const third=await fixture({path});third.chat.resume();await third.idle()
  expect(third.requests).toHaveLength(0)
  expect(new ChatEmotion(third.store).state(conversation)).toMatchObject({revision:1,values:{开心:20}})
})

it('preserves the actual normal static tool prefix and prevents normal generation from advancing a story window',async()=>{
  const f=await fixture({response:body=>{
    const story=body.messages.some(message=>typeof message.content==='string'&&message.content.includes('程序已关闭本轮所有工具'))
    const reply={brief:'fixture',messages:['Synthetic reply']}
    return {id:'synthetic',created:1,model:body.model,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(story?reply:{is_main_text:true,reply})}}]}
  }})
  const generate=createChatGenerator(f.store,f.metadata,new AttachmentStore(f.store,'unused-story-prefix-fixture'),{
    execute:async(run,options,input,signal)=>{
      // Use the same counted runner owned by the fixture through its real story runtime only for stories;
      // a normal prefix is captured here with the authoritative lease and a persisted synthetic response.
      const lease=run.lease(options),body=await lease.prepare({model:run.snapshot.model,messages:[]})
      lease.reserve();lease.record('request',body)
      const content=JSON.stringify({is_main_text:true,reply:{brief:'fixture',messages:['ordinary']}})
      lease.record('received',{choices:[{finish_reason:'stop',message:{content}}]})
      lease.record('response',{choices:[{finish_reason:'stop',message:{content}}]});run.complete()
      void input;void signal;return content
    },
  },8,()=>true)
  cleanup.push(async()=>{await windowRefreshFor(f.store)?.close();await toolsFor(f.store).close()})
  f.store.append({id:'prefix-input',conversation,selfId:'miku',sender:'owner',name:'Owner',time:1,direction:'in',segments:[{type:'text',data:{text:'normal prefix input'}}]})
  await generate(conversation,new AbortController().signal,'ordinary-framing');f.store.closeChatTurn('ordinary-framing')
  const frame=JSON.parse(String(f.store.db.prepare('SELECT body FROM chat_window_frames WHERE conversation=?').get(conversation)!.body)) as {prefix:unknown[]}
  expect(JSON.stringify(frame.prefix)).toContain('read_files')
  f.send('/故事模式');await f.idle();f.send('frozen story');await f.idle()
  expect(f.requests.at(-1)!.messages.slice(0,frame.prefix.length)).toEqual(frame.prefix)
  const before=f.store.db.prepare('SELECT * FROM chat_windows WHERE conversation=?').get(conversation)
  await expect(generate(conversation,new AbortController().signal,'forbidden-normal')).rejects.toMatchObject({code:'STORY_MODE_CHANGED'})
  expect(f.store.db.prepare('SELECT * FROM chat_windows WHERE conversation=?').get(conversation)).toEqual(before)
})

it('assembles all five phases without the ordinary active tail and retains historical mood and guidance',async()=>{
  const f=await fixture({realNormal:true,diary:()=>JSON.stringify({diary:'DIARY-EXPERIENCE',emotionDelta:{开心:0.25}})})
  const settings=f.store.settings()
  f.store.saveSettings({...settings,chatContext:{retainedMessages:128,refreshAtMessages:256},chatPresets:{...settings.chatPresets,
    presets:settings.chatPresets.presets.map(preset=>'scenes' in preset?{...preset,scenes:Object.fromEntries(Object.entries(preset.scenes).map(([scene,value])=>[scene,{...value,
      activeBlocks:[{id:value.blocks[0]!.id,kind:'message',enabled:true,role:'system',name:'Active fixture',content:'ACTIVE-ONLY-NORMAL'}]}]))}:preset)}})
  f.store.db.prepare('INSERT INTO chat_memory VALUES(?,?,?,?)').run(conversation,0,1,JSON.stringify({history:'PRE-SEDIMENT',recent:[],gaps:[]}))
  for(const marker of ['PRE-A','PRE-B','PRE-C'])f.send(marker)
  await f.idle()
  expect(f.requests).toHaveLength(1)
  expect(JSON.stringify(f.requests[0])).toContain('ACTIVE-ONLY-NORMAL')
  const entries=readWindowEntries(f.store,conversation)!
  const historicMood=entries.find(entry=>entry.kind==='emotion')!
  expect(historicMood).toBeTruthy()
  entries.push({kind:'persona',id:'existing-guidance',projection:{role:'system',content:'HISTORICAL-GUIDANCE'}})
  f.store.db.prepare('UPDATE chat_window_entries SET body=? WHERE conversation=?').run(JSON.stringify(entries),conversation)
  const frame=JSON.parse(String(f.store.db.prepare('SELECT body FROM chat_window_frames WHERE conversation=?').get(conversation)!.body)) as {prefix:Request['messages'];suffix:Request['messages']}
  const emotionBefore=f.store.db.prepare("SELECT key,value FROM meta WHERE key LIKE 'chat.emotion.%' ORDER BY key").all()
  f.send('/故事模式');await f.idle()
  const session=currentStory(f.store,conversation)!
  expect(session.body.version).toBe(2)
  expect(session.body.base!.slice(0,frame.prefix.length)).toEqual(frame.prefix)
  expect(JSON.stringify(session.body.base)).not.toContain('ACTIVE-ONLY-NORMAL')
  expect(session.body.base).toContainEqual(historicMood.projection)
  expect(JSON.stringify(session.body.base)).toContain('HISTORICAL-GUIDANCE')
  // The ordinary confirmed reply was newer than the last projected cutoff and must be included once.
  expect(JSON.stringify(session.body.base).split('普通聊天回复。')).toHaveLength(2)
  const storyIds:string[]=[]
  for(const marker of ['STORY-D','STORY-E','STORY-F']){storyIds.push(f.send(marker));await f.idle()}
  for(const request of f.requests.slice(1)){
    expect(request.messages.slice(0,session.body.base!.length)).toEqual(session.body.base)
    expect(request.messages[session.body.base!.length]!.content).toContain('程序已关闭本轮所有工具')
    expect(JSON.stringify(request)).not.toContain('ACTIVE-ONLY-NORMAL')
    expect(JSON.parse(String(request.messages.at(-1)!.content))).toHaveProperty('body')
  }
  expect(f.store.db.prepare("SELECT key,value FROM meta WHERE key LIKE 'chat.emotion.%' ORDER BY key").all()).toEqual(emotionBefore)
  f.send('/结束故事模式');await f.idle()
  const diary=f.requests.at(-1)!
  expect(diary.messages.slice(0,session.body.base!.length)).toEqual(session.body.base)
  const requirement=String(diary.messages.at(-1)!.content)
  expect(requirement).toContain('故事补充提示词之前的静态层、沉淀层和历史仅用于理解')
  for(const id of storyIds)expect(requirement).toContain(id)
  expect(requirement).not.toContain('input-1"')
  expect(JSON.stringify(diary)).not.toContain('ACTIVE-ONLY-NORMAL')
  expect(new ChatEmotion(f.store).state(conversation).values.开心).toBe(25)
  expect(f.store.db.prepare("SELECT key,value FROM meta WHERE key LIKE 'chat.emotion.capture.%' OR key LIKE 'chat.emotion.cursor.%' ORDER BY key").all())
    .toEqual(emotionBefore.filter(row=>String(row.key).startsWith('chat.emotion.capture.')||String(row.key).startsWith('chat.emotion.cursor.')))
  f.send('NORMAL-X');await f.idle()
  const normal=JSON.stringify(f.requests.at(-1)!.messages)
  expect(normal).toContain('PRE-SEDIMENT');expect(normal).toContain('PRE-A');expect(normal).toContain('HISTORICAL-GUIDANCE')
  expect(normal.indexOf('PRE-C')).toBeLessThan(normal.indexOf('DIARY-EXPERIENCE'))
  expect(normal.indexOf('DIARY-EXPERIENCE')).toBeLessThan(normal.indexOf('NORMAL-X'))
  expect(normal.indexOf('NORMAL-X')).toBeLessThan(normal.indexOf('ACTIVE-ONLY-NORMAL'))
  for(const marker of ['STORY-D','STORY-E','STORY-F','程序已关闭本轮所有工具','仅这一次结束任务'])expect(normal).not.toContain(marker)
})

it('uses the normal cold static builder while admitting no executable tools or mood captures',async()=>{
  const f=await fixture()
  const expected=await f.normal.staticMessages(conversation,new AbortController().signal,f.store.settings(),false)
  f.send('/故事模式');await f.idle()
  const session=currentStory(f.store,conversation)!
  for(const block of expected)expect(session.body.base).toContainEqual(block)
  expect(JSON.stringify(session.body.base)).toContain('read_files')
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'chat.emotion.%'").get()?.n).toBe(0)
  f.send('COLD-STORY');await f.idle()
  expect(f.requests[0]!.tools).toEqual([])
  expect(f.requests[0]!.tool_choice).toBe('none')
})

it('settles only the diary delta against the latest shared mood and keeps its numeric metadata out of context',async()=>{
  const f=await fixture({diary:()=>JSON.stringify({diary:'DIARY-ONE-SETTLEMENT',emotionDelta:{开心:0.2,兴趣:-0.1}})})
  f.send('/故事模式');await f.idle();f.send('A fictional experience');await f.idle()
  const id=currentStory(f.store,conversation)!.id,mood=new ChatEmotion(f.store)
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'chat.emotion.%'").get()?.n).toBe(0)
  mood.stage('other-conversation','other-turn',0,'silent',{开心:0.4});mood.settle('other-conversation','other-turn','silent')
  f.send('/结束故事模式');await f.idle()
  expect(mood.state(conversation).values).toMatchObject({开心:60,兴趣:-10})
  const before=mood.state(conversation)
  f.story.end(conversation,'command');await f.story.prepareMode(conversation,new AbortController().signal)
  expect(mood.state(conversation)).toEqual(before)
  expect(f.store.db.prepare('SELECT count(*) n FROM meta WHERE key=?').get(`chat.emotion.settlement.story:${id}:diary`)?.n).toBe(1)
  expect(JSON.stringify(f.store.context(conversation,100))).toContain('DIARY-ONE-SETTLEMENT')
  expect(JSON.stringify(f.store.context(conversation,100))).not.toContain('emotionDelta')
  expect(f.store.db.prepare('SELECT count(*) n FROM messages WHERE body LIKE ?').get('%DIARY-ONE-SETTLEMENT%')?.n).toBe(0)
})

it.each([undefined,{}, {开心:'bad'}, {开心:0.001}])('keeps the diary without retrying optional or invalid mood metadata %j',async emotionDelta=>{
  const f=await fixture({diary:()=>JSON.stringify({diary:'DIARY-VALID-PROSE',...(emotionDelta===undefined?{}:{emotionDelta})})})
  f.send('/故事模式');await f.idle();f.send('/结束故事模式');await f.idle()
  expect(f.requests).toHaveLength(1)
  expect(new ChatEmotion(f.store).state(conversation).revision).toBe(0)
  expect(JSON.stringify(f.store.context(conversation,100))).toContain('DIARY-VALID-PROSE')
  const rejected=f.store.db.prepare("SELECT count(*) n FROM audit WHERE kind='chat_emotion_delta_rejected'").get()
  expect(rejected?.n).toBe(emotionDelta&&Object.keys(emotionDelta).length?1:0)
})

it('rolls back the diary and mood together, then recovers the saved result without another request',async()=>{
  const f=await fixture({diary:()=>JSON.stringify({diary:'DIARY-ATOMIC',emotionDelta:{开心:0.3}})})
  f.send('/故事模式');await f.idle();f.send('atomic story');await f.idle()
  f.story.end(conversation,'command')
  f.store.db.exec("CREATE TRIGGER story_commit_failure BEFORE UPDATE OF state ON story_sessions WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT,'fixture_commit_failure'); END")
  await expect(f.story.prepareMode(conversation,new AbortController().signal)).rejects.toThrow('fixture_commit_failure')
  expect(currentStory(f.store,conversation)?.state).toBe('closing')
  expect(f.store.db.prepare('SELECT count(*) n FROM context_overrides').get()?.n).toBe(0)
  expect(new ChatEmotion(f.store).state(conversation).revision).toBe(0)
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'chat.emotion.settlement.%'").get()?.n).toBe(0)
  const requests=f.requests.length
  f.store.db.exec('DROP TRIGGER story_commit_failure')
  await f.story.prepareMode(conversation,new AbortController().signal)
  expect(f.requests).toHaveLength(requests)
  expect(new ChatEmotion(f.store).state(conversation).values.开心).toBe(30)
  expect(f.store.db.prepare('SELECT count(*) n FROM context_overrides').get()?.n).toBe(1)
})

it('counts an entire story as one diary toward the original 32-message mood interval',async()=>{
  const f=await fixture({realNormal:true,diary:()=>JSON.stringify({diary:'DIARY-ONE-SLOT',emotionDelta:{开心:0.2}})})
  f.store.saveSettings({...f.store.settings(),chatContext:{retainedMessages:128,refreshAtMessages:256}})
  const mood=new ChatEmotion(f.store)
  const append=(id:string)=>f.store.append({id,conversation,selfId:'miku',sender:'owner',name:'Owner',time:Date.now(),direction:'in',segments:[{type:'text',data:{text:id}}]})
  append('mood-origin');mood.capture(conversation,'mood-origin',0,f.store.messageSequence(conversation));mood.publish('mood-origin')
  for(let index=0;index<30;index++)append(`ordinary-${index}`)
  f.send('/故事模式');await f.idle()
  for(let index=0;index<40;index++)f.send(`fictional-${index}`)
  await f.idle()
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'chat.emotion.capture.%'").get()?.n).toBe(1)
  f.send('/结束故事模式');await f.idle()
  expect(mood.capture(conversation,'before-normal-x',0,f.store.messageSequence(conversation)).append).toBe(false)
  f.send('NORMAL-X');await f.idle()
  const emotion=readWindowEntries(f.store,conversation)!.filter(entry=>entry.kind==='emotion').at(-1)!
  expect(emotion.values.开心).toBe(20)
  expect(f.store.getMeta<{append:boolean}|null>(`chat.emotion.capture.${emotion.id}`,null)?.append).toBe(true)
})

it('lets the diary roll out with the ordinary window without restoring the raw story through quotes or rebuilds',async()=>{
  const f=await fixture({realNormal:true,diary:()=>JSON.stringify({diary:'DIARY-SCROLLABLE'})})
  f.store.saveSettings({...f.store.settings(),chatContext:{retainedMessages:3,refreshAtMessages:8},quoteContext:{...f.store.settings().quoteContext,enabled:true}})
  f.send('PRE-C');await f.idle();f.send('/故事模式');await f.idle()
  const source=f.send('RAW-STORY-SHOULD-STAY-HIDDEN');await f.idle();f.send('/结束故事模式');await f.idle()
  f.send('NORMAL-X');await f.idle()
  expect(JSON.stringify(readWindowEntries(f.store,conversation))).toContain('DIARY-SCROLLABLE')
  for(let index=0;index<5;index++){f.send(`NORMAL-${index}`);await f.idle()}
  f.send('Quote an old fictional line',[{type:'reply',data:{id:source}}]);await f.idle()
  expect(JSON.stringify(readWindowEntries(f.store,conversation))).not.toContain('DIARY-SCROLLABLE')
  expect(JSON.stringify(f.requests.at(-1)!.messages)).not.toContain('RAW-STORY-SHOULD-STAY-HIDDEN')
  const rebuilt=await buildConversationContext(f.store,{image:async()=>''},conversation)
  expect(JSON.stringify(rebuilt)).not.toContain('RAW-STORY-SHOULD-STAY-HIDDEN')
})

it('restores a legacy frozen diary as plain prose without reformatting its request or applying mood',async()=>{
  const f=await fixture({diary:()=> 'LEGACY-DIARY-PROSE'})
  f.send('/故事模式');await f.idle()
  const session=currentStory(f.store,conversation)!,base=[...session.body.base!,{role:'system',content:'LEGACY-FROZEN-ACTIVE'}]
  const {version:_,...body}=session.body
  const summary={messages:[...base,{role:'system',content:renderPrompt('story-diary-task',{tokens:512},body.settings.functionalPrompts)}],inference:captureInference(f.store).recentSummary}
  saveChatJob(f.store,{id:`story:${session.id}:diary`,conversation,epoch:0,kind:'storyDiary',state:'ready',body:{
    inputHash:digest(summary),model:summary.inference.model,runId:null,firstFailure:null,retries:0,nextAt:null,error:null}})
  f.store.db.prepare("UPDATE story_sessions SET state='closing',body=? WHERE id=?").run(JSON.stringify({...body,base,summary}),session.id)
  await f.story.prepareMode(conversation,new AbortController().signal)
  expect(f.requests).toHaveLength(1)
  expect(f.requests[0]!.messages).toEqual(summary.messages)
  expect(JSON.stringify(f.store.context(conversation,100))).toContain('LEGACY-DIARY-PROSE')
  expect(f.store.db.prepare("SELECT count(*) n FROM meta WHERE key LIKE 'chat.emotion.%'").get()?.n).toBe(0)
})

it('does not postpone the coalescing deadline when maintenance wakes an already queued conversation',async()=>{
  vi.useFakeTimers()
  try {
    const f=await fixture()
    f.store.saveSettings({...f.store.settings(),coalesceMs:100})
    f.send('ordinary queued input')
    await vi.advanceTimersByTimeAsync(50)
    f.chat.wakePending(conversation)
    await vi.advanceTimersByTimeAsync(50)
    expect(f.normal).toHaveBeenCalledOnce()
  } finally {vi.useRealTimers()}
})

it('releases queued proactive reservations and never catches up opportunities due during even a short story',async()=>{
  const f=await fixture(),judge=vi.fn(async()=>{throw new Error('Unexpected story judgment')})
  const behavior=new BehaviorRuntime(f.store,{judge},()=>true,()=>{})
  cleanup.push(()=>behavior.close())
  const route={target:conversation,type:'private',mention:false}
  behavior.incoming(conversation,route)
  const key=`behavior.cycle.${conversation}`,cycle=f.store.getMeta<Record<string,unknown>>(key,{})
  f.store.setMeta(key,{...cycle,reserved:1})
  f.store.db.prepare("INSERT INTO behavior_opportunities VALUES(?,?,?,'plan','queued',?,0,?)").run('old-queued',conversation,conversation,Date.now(),JSON.stringify({route}))
  f.store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES(?,?,'queued',1,?)").run('behavior:old-queued',conversation,JSON.stringify({...route,behavior:{opportunity:'old-queued',trigger:'plan'}}))
  f.send('/故事模式');await f.idle();f.story.tick();await behavior.tick()
  expect(f.store.getMeta<{reserved:number}>(key,{reserved:-1}).reserved).toBe(0)
  for(const [id,due] of [['due-in-story',Date.now()],['future-after-story',Date.now()+100000]] as const)
    f.store.db.prepare("INSERT INTO behavior_opportunities VALUES(?,?,?,'plan','pending',?,0,?)").run(id,conversation,conversation,due,JSON.stringify({route}))
  f.send('/结束故事模式');await f.idle();await behavior.tick()
  expect(f.store.db.prepare('SELECT state FROM behavior_opportunities WHERE id=?').get('due-in-story')?.state).toBe('expired')
  expect(f.store.db.prepare('SELECT state FROM behavior_opportunities WHERE id=?').get('future-after-story')?.state).toBe('pending')
  expect(judge).not.toHaveBeenCalled()
})
