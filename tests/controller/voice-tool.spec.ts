/** Real controller scheduling exercises final-tool replies with a deterministic model and speech provider. */
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { Companion, companionConfigSchema } from '../../src/companion.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { BehaviorRuntime } from '../../src/behavior.ts'
import { toolPromptDescription } from '../../src/functional-prompts.ts'
import { BotError } from '../../src/config.ts'
import { toolsFor } from '../../src/tool-registry.ts'
import { messageText } from '../../src/conversation-context.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function fixture(mixed = false, failure?: string, timer=false) {
  const root = await mkdtemp(join(tmpdir(),'miku-voice-test-'))
  cleanups.push(() => rm(root,{recursive:true,force:true}))
  const store = new Store(':memory:'), metadata = new SqliteMetadata(store.db)
  cleanups.push(() => store.close())
  store.saveSettings({...store.settings(),enabled:true,coalesceMs:0,chatRequestBudget:5,chatDelivery:{minimumDelayMs:0,maximumDelayMs:0},eventMemory:{...store.settings().eventMemory,enabled:false}})
  const behavior = timer ? new BehaviorRuntime(store,{judge:async()=>{throw new Error('No external judgment in protocol test')}},()=>true,()=>{}) : undefined
  if (behavior) { behavior.beforeReply=async()=>undefined; cleanups.push(()=>behavior.close()) }
  const attachments = new AttachmentStore(store,root), requests: unknown[] = []
  const registry = toolsFor(store)
  if (mixed) registry.register({id:'lookup',version:1,name:'Lookup',summary:'Look up a fact',description:'Return the fixture fact',
    defaults:{},fields:[],configuration:z.object({}).strict(),bind:context => ({name:'lookup',effect:'read',parameters:z.object({}).strict(),authorize:context.authorize,execute:async ()=>'ORCHID-47'})})
  let synthesis = 0
  const generate = createChatGenerator(store,metadata,attachments,{
    execute: async (run,options) => {
      const lease = run.lease(options)
      for (let index=0; index<5; index++) {
        const request = await lease.prepare({model:run.snapshot.model,messages:[]})
        requests.push(request)
        lease.reserve(); lease.record('request',request)
        const names = request.tools?.map(tool => tool.function.name) ?? []
        const native = names.length > 0
        const content = index===0 ? JSON.stringify({is_main_text:false,tools:mixed ? ['lookup','send_voice'] : ['send_voice']})
          : native ? null : JSON.stringify({is_main_text:true,reply:{brief:'fallback',messages:['文字で返事するね'],...(timer?{behaviorActions:{nextTimer:{interval:'off',motivation:'rare'}}}:{})}})
        const calls = native ? names.map(name=>({id:`call-${index}-${name}`,type:'function' as const,function:{name,arguments:JSON.stringify(name==='send_voice' ? {text:'こんにちは、元気ですか？',...(timer?{nextTimer:{interval:'soon',motivation:'likely'}}:{})} : {})}})) : []
        if (native) lease.validateCalls(calls)
        const continuing = lease.classifyResponse?.(content,native)
        lease.record('response',{choices:[{index:0,finish_reason:native?'tool_calls':'stop',message:{role:'assistant',content,...(native?{tool_calls:calls}:{})}}],...(continuing?{evolveContinue:true}:{})})
        if (native) {
          for (const call of calls) {
            const result = await lease.toolResult!(call.id,call.function.name,JSON.parse(call.function.arguments))
            if (typeof result !== 'string' && result.conclude) { run.complete(); return run.snapshot.final }
          }
        } else if (!continuing) { run.complete(); return run.snapshot.final }
      }
      throw new Error('Unexpected extra inference')
    }
  },8,undefined,undefined,undefined,{speechConfigured:true,synthesize:async (_text,inference) => {
    synthesis++
    expect(inference).toEqual({temperature:.8,top_k:30,top_p:.8,max_tokens:1024,do_sample:true,seed:-1})
    if (failure) throw new BotError(failure,'Fixture failure')
    return Buffer.from('RIFF fixture complete audio WAVE')
  }})
  const companion = new Companion(store,attachments,generate,companionConfigSchema.parse({}))
  cleanups.push(()=>companion.close())
  await companion.initialize()
  companion.send({requestId:randomUUID(),text:'声で返事して'})
  await expect.poll(()=>companion.history().messages.filter(message=>message.direction==='out').length,{timeout:10000}).toBe(1)
  return {store,metadata,requests,companion,synthesis:()=>synthesis}
}

it('delivers Japanese speech after two requests and records its input without ASR',async()=>{
  const f=await fixture()
  expect(f.requests).toHaveLength(2)
  expect(f.synthesis()).toBe(1)
  const output=f.companion.history().messages.at(-1)!
  expect(output.segments).toMatchObject([{type:'record',data:{status:'ready',language:'ja',text:'こんにちは、元気ですか？',source:'tts'}}])
  expect(messageText(output,new Set())).toContain('こんにちは、元気ですか？')
  const first=z.object({tools:z.array(z.unknown()).optional(),messages:z.array(z.object({content:z.unknown()}).loose())}).parse(f.requests[0])
  expect(first.tools).toEqual([])
  expect(JSON.stringify(first.messages)).not.toContain('不附中文翻译')
  const delivery=f.store.db.prepare('SELECT state FROM chat_deliveries').all()
  expect(delivery).toEqual([{state:'sent'}])

})

it('defers the sole voice call until lookup results are available, using three requests',async()=>{
  const f=await fixture(true)
  expect(f.requests).toHaveLength(3)
  const requests=z.array(z.object({tools:z.array(z.object({function:z.object({name:z.string()}).loose()}).loose()),messages:z.array(z.unknown())}).loose()).parse(f.requests)
  expect(requests.map(request=>request.tools.map(tool=>tool.function.name))).toEqual([[],['lookup'],['send_voice']])
  expect(JSON.stringify(requests[1]?.messages)).not.toContain('不附中文翻译')
  expect(JSON.stringify(requests[2]?.messages)).toContain('ORCHID-47')
  expect(JSON.stringify(requests[2]?.messages)).toContain('不附中文翻译')
})

it('uses exactly one text request after a known speech failure and does not retry speech',async()=>{
  const f=await fixture(false,'TTS_GPU_PRESSURE')
  expect(f.requests).toHaveLength(3)
  expect(f.synthesis()).toBe(1)
  expect(f.companion.history().messages.at(-1)?.segments).toEqual([{type:'text',data:{text:'文字で返事するね'}}])
  expect(JSON.stringify(f.requests[2])).toContain('TTS_GPU_PRESSURE')
  expect(f.store.db.prepare('SELECT count(*) n FROM attachments').get()?.n).toBe(0)
})

it('commits voice timer labels only with the acknowledged speech and keeps them out of audio text',async()=>{
  const f=await fixture(false,undefined,true)
  expect(f.requests).toHaveLength(2)
  expect(f.companion.history().messages.at(-1)?.segments[0]?.data.text).toBe('こんにちは、元気ですか？')
  const choices=f.store.db.prepare("SELECT value FROM meta WHERE key LIKE 'behavior.timer-choice.%'").all()
  expect(choices).toHaveLength(1)
  expect(JSON.parse(String(choices[0]?.value))).toMatchObject({choice:{interval:'soon',motivation:'likely'}})
  expect(f.store.db.prepare("SELECT count(*) n FROM behavior_opportunities WHERE kind='timer'").get()?.n).toBe(1)
  expect({description:toolPromptDescription('send_voice'),nativeTools:z.object({tools:z.unknown()}).parse(f.requests[1]).tools}).toMatchSnapshot('voice final call and timer metadata')
})
