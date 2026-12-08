/** Immutable historical provider data is replayed through the independent counted agent. */
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { ModelScheduler } from '../../src/scheduler.ts'
import { CountedInference, requestSchema } from '../../src/counted-inference.ts'
import { AgentRunner } from '../../src/agent-runner.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { ToolBatchOwner } from '../../src/tool-batches.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { toolsFor } from '../../src/tool-registry.ts'

const cleanup:(()=>void|Promise<void>)[]=[]
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close()})
const event=z.object({type:z.string(),data:z.unknown().optional()}).loose()
const response=z.object({id:z.string(),created:z.number(),model:z.string(),choices:z.array(z.object({
  index:z.literal(0).default(0),finish_reason:z.enum(['stop','tool_calls']),message:z.object({
    role:z.literal('assistant').default('assistant'),content:z.string().nullable(),
    tool_calls:z.array(z.object({id:z.string(),type:z.literal('function'),function:z.object({name:z.string(),arguments:z.string()})})).optional(),
  }).loose(),
})).length(1)}).loose()
async function recording(name:string) {
  const text=await readFile(new URL(`../../snapshots/miku-chat/${name}/session.v4.jsonl`,import.meta.url),'utf8')
  const records=text.trim().split('\n').map(line=>event.parse(JSON.parse(line)))
  return {
    requests:records.filter(row=>row.type==='evolve/model-request').map(row=>requestSchema.parse(z.object({request:z.unknown()}).parse(row.data).request)),
    responses:records.filter(row=>row.type==='evolve/model-response').map(row=>response.parse(z.object({response:z.unknown()}).parse(row.data).response)),
  }
}
function runtime(complete:(body:unknown)=>Promise<unknown>) {
  const store=new Store(':memory:');cleanup.push(()=>store.close())
  store.setMeta('role.local-runtime','b'.repeat(64))
  const metadata=new SqliteMetadata(store.db),model=store.settings().chatInference.chat.model
  const availability=new ModelAvailability(metadata,[model],{quotaCooldownMs:1000,listingRefreshMs:1000,missingRefreshMs:1000,gatewayCooldownMs:1000})
  const scheduler=new ModelScheduler(availability);cleanup.push(()=>scheduler.close())
  const inference=new CountedInference(scheduler,{gatewayURL:'http://127.0.0.1:1/v1',apiKey:'',timeoutMs:1000,maxRequestBytes:4194304,maxResponseBytes:1048576},{complete})
  const runner=new AgentRunner(metadata,inference,{runtimeVersion:'b'.repeat(64),executionTimeoutMs:10000,maxExecutionEvents:100,contextLimit:65536,outputLimit:4096})
  return {store,metadata,runner}
}

it.each(['layered-chat','qq-media','functional-background','semantic-behavior','function-inference','air-reading','person-memory'])(
  'replays %s requests and response evidence without importing the historical engine',async name=>{
    const script=await recording(name)
    let cursor=0
    const f=runtime(async body=>{
      const actual=requestSchema.parse(body),expected=script.requests[cursor]!
      expect(actual.messages).toEqual(expected.messages)
      expect(actual.tools??[]).toEqual(expected.tools??[])
      expect(f.store.calls()[cursor]).toMatchObject({state:'started'})
      return script.responses[cursor++]
    })
    const run=RoleRun.queuedChat(f.store,script.responses.length)
    const coordinator=new ToolCoordinator(f.metadata,new ToolBatchOwner(f.metadata,8,'ordered'),run.snapshot.id,[])
    const result=await f.runner.execute(run,{coordinator,prepare:()=>script.requests[cursor]!},
      {prompt:'Recorded task',text:'Recorded task',images:true},new AbortController().signal)
    expect(result).toBe(script.responses.at(-1)!.choices[0]!.message.content)
    expect(cursor).toBe(script.responses.length)
    expect(run.snapshot).toMatchObject({engine:'miku',state:'completed',attempts:cursor})
    expect(f.store.calls().every(call=>z.object({state:z.string()}).parse(call).state==='completed')).toBe(true)
    expect(f.metadata.read(`role.execution.${run.snapshot.executionId}`)).toMatchObject({state:'completed'})
  })

it('replays voice selection through current context, lazy schemas and terminal delivery with two requests',async()=>{
  const script=await recording('send-voice'),requests:z.infer<typeof requestSchema>[]=[]
  const f=runtime(async body=>{
    requests.push(requestSchema.parse(body))
    if(requests.length===2)expect(requests[1]!.messages.some(message=>message.reasoning_content==='Synthetic voice selection reasoning')).toBe(true)
    const result=script.responses[requests.length-1]
    if(!result)throw new Error('Unrecorded provider request')
    return {...result,choices:result.choices.map(choice=>({...choice,message:{...choice.message,reasoning_content:'Synthetic voice selection reasoning'}}))}
  })
  const root=await mkdtemp(join(tmpdir(),'miku-replay-'))
  cleanup.push(async()=>{if(!relative(tmpdir(),root).startsWith('miku-replay-'))throw new Error('Unexpected fixture directory');await rm(root,{recursive:true,force:true})})
  cleanup.push(()=>toolsFor(f.store).close())
  f.store.saveSettings({...f.store.settings(),enabled:true,eventMemory:{...f.store.settings().eventMemory,enabled:false}})
  f.store.db.prepare('INSERT INTO memory_contexts VALUES(?,?,?,?,?,?)').run('internal:companion','main','internal','private','fixture-owner','internal')
  f.store.append({id:'voice-input',conversation:'internal:companion',selfId:'companion:miku',sender:'internal:owner',name:'Recorded participant',time:1,direction:'in',segments:[{type:'text',data:{text:'声で返事して。'}}]})
  let syntheses=0,deliveries=0
  const generate=createChatGenerator(f.store,f.metadata,new AttachmentStore(f.store,root),f.runner,8,undefined,undefined,undefined,
    {speechConfigured:true,synthesize:async text=>{expect(text).toBe('こんにちは、今日もよろしくね。');syntheses++;return Buffer.from('RIFF recorded voice WAVE')}})
  const result=await generate('internal:companion',new AbortController().signal,'recorded-voice-dispatch',{
    audioOutput:true,checkAudio:async()=>{},deliver:async segments=>{
      expect(segments).toEqual([expect.objectContaining({type:'record',data:expect.objectContaining({language:'ja',status:'ready',source:'tts'})})])
      deliveries++;return {delivered:true,deliveryId:'recorded-voice-delivery'}
    },
  })
  expect(result).toEqual({delivered:true,deliveryId:'recorded-voice-delivery'})
  expect([syntheses,deliveries]).toEqual([1,1])
  expect(requests.map(body=>body.tools?.map(tool=>tool.function.name)??[])).toEqual([[],['send_voice']])
  expect(f.store.calls()).toHaveLength(2)
  expect(f.store.calls().every(call=>z.object({state:z.string()}).parse(call).state==='completed')).toBe(true)
})
