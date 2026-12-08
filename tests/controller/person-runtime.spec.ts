/** Person analysis uses counted model leases, persistent retries and optimistic commits. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { Store, type ConversationMessage } from '../../src/store.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { PersonMemories } from '../../src/person-memory.ts'
import { PersonMemoryRuntime } from '../../src/person-memory-runtime.ts'
import { captureInference } from '../../src/inference.ts'
import { projectConversationHistory } from '../../src/conversation-context.ts'
import type { ChatMemoryRefresh } from '../../src/chat-memory.ts'
import type { RoleDispatcher } from '../../src/role-dispatcher.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { readWindowEntries } from '../../src/window-entries.ts'
import { BotError } from '../../src/config.ts'

const cleanup:(()=>void)[]=[]
afterEach(()=>{for(const close of cleanup.splice(0).reverse())close();vi.useRealTimers();vi.restoreAllMocks()})
function fixture(path=':memory:') {
  const store=new Store(path);cleanup.push(()=>store.close())
  store.saveSettings({...store.settings(),enabled:true,eventMemory:{...store.settings().eventMemory,enabled:false}})
  const identities=new MemoryIdentities(store)
  identities.register({conversation:'group',namespace:'main',platform:'qq',adapter:'qq',kind:'group',peer:'group'})
  const rows:{seq:number;message:ConversationMessage}[]=[]
  for(const author of ['A','B']) {
    identities.observe('main','qq',author)
    const message:ConversationMessage={id:author,conversation:'group',selfId:'bot',sender:author,name:author,time:1,direction:'in',
      segments:[{type:'text',data:{text:'曾经一直很友好，现在却恶意辱骂并威胁机器人。'.repeat(4)}}]}
    store.append(message);rows.push({seq:store.messageSequence('group'),message})
  }
  const input:ChatMemoryRefresh={id:'refresh',conversation:'group',epoch:0,from:1,through:2,rows,
    memory:{history:null,recent:[],gaps:[]},settings:store.settings(),inference:captureInference(store),messages:projectConversationHistory(rows.map(row=>row.message))}
  const requests:string[]=[], people=new PersonMemories(store)
  let failures=0, effect:(()=>void)|undefined
  const execute:Pick<RoleDispatcher,'execute'>['execute']=async(run,options)=>{
    const lease=run.lease(options), request=await lease.prepare({model:run.snapshot.model,messages:[]})
    lease.reserve();lease.record('request',request);requests.push(String(request.messages.at(-1)!.content))
    effect?.();effect=undefined
    const task=store.db.prepare("SELECT body FROM memory_tasks WHERE kind='person' AND state='running'").get()!
    const ids:string[]=JSON.parse(String(task.body)).candidates.map((candidate:{person:string})=>candidate.person)
    const text=failures-->0?'invalid JSON':JSON.stringify({people:ids.map(person=>({person,description:'本人曾自述喜欢音乐',impression:'谨慎且保持距离',recentChange:'从友好转为辱骂威胁，新行为优先于旧好感'}))})
    lease.record('response',{choices:[{finish_reason:'stop',message:{content:text}}]});run.complete();return text
  }
  const metadata=new SqliteMetadata(store.db), memory=new MemoryRuntime(store,metadata,{execute},()=>true)
  return {store,memory,input,requests,people,execute,identities,fail:(n:number)=>{failures=n},effect:(perform:()=>void)=>{effect=perform}}
}
it('uses personSummary even when event memory is disabled, validates exactly selected people and is idempotent',async()=>{
  const f=fixture();await f.memory.people.refresh(f.input);await f.memory.people.refresh(f.input)
  expect(f.requests).toHaveLength(1)
  expect(f.requests[0]).toContain('新的明确行为优先于旧好感')
  expect(f.requests[0]).toContain('历史补回和旧记忆不是新证据')
  expect(f.people.list('main')).toHaveLength(2)
  expect(f.people.list('main')[0]?.recentChange).toContain('辱骂威胁')
  const calls=f.store.db.prepare('SELECT body FROM calls').all().map(row=>JSON.parse(String(row.body)))
  expect(calls.some(call=>call.inference?.function==='personSummary')).toBe(true)
  expect(f.store.db.prepare("SELECT state FROM memory_tasks WHERE kind='person'").get()?.state).toBe('completed')
})
it('covers every eligible person in bounded batches',async()=>{
  const f=fixture()
  f.input.settings={...f.store.settings(),personMemory:{...f.store.settings().personMemory,batchPeople:1}}
  await f.memory.people.refresh(f.input)
  expect(f.requests).toHaveLength(2)
  expect(f.people.list('main')).toHaveLength(2)
  expect(f.store.db.prepare("SELECT count(*) n FROM memory_tasks WHERE kind='person' AND state='completed'").get()?.n).toBe(2)
})
it('keeps the original identity policy across later batches after a remap interrupts the first batch',async()=>{
  const f=fixture()
  f.input.settings={...f.store.settings(),personMemory:{...f.store.settings().personMemory,batchPeople:1}}
  f.effect(()=>f.identities.unlink('main','qq','A'))
  await f.memory.people.refresh(f.input)
  expect(f.requests).toHaveLength(1)
  expect(f.people.list('main')).toEqual([])
  expect(f.store.db.prepare("SELECT count(*) n FROM memory_tasks WHERE kind='person' AND state='cancelled'").get()?.n).toBe(2)
})
it('retains old summaries and archived input after one bounded correction without blocking later replies',async()=>{
  vi.useFakeTimers();const f=fixture();f.fail(2)
  const pending=f.memory.people.refresh(f.input)
  await vi.advanceTimersByTimeAsync(60000);await pending
  expect(f.requests).toHaveLength(2)
  expect(f.people.list('main')).toEqual([])
  expect(f.store.db.prepare("SELECT state,error FROM memory_tasks WHERE kind='person'").get()).toMatchObject({state:'archived',error:'MODEL_OUTPUT_INVALID'})
  const id=String(f.store.db.prepare("SELECT id FROM memory_tasks WHERE kind='person'").get()?.id)
  f.memory.retry(id);await f.memory.people.resume()
  expect(f.people.list('main')).toHaveLength(2)
})
it('rejects a result whose base revision was edited during inference without partially committing its batch',async()=>{
  const f=fixture(), person=f.identities.account('main','qq','B')!.person
  f.effect(()=>{f.people.save('main',person,0,{description:'管理员确认',impression:'谨慎',recentChange:'人工修正'},0,'edit')})
  await f.memory.people.refresh(f.input)
  expect(f.people.list('main')).toHaveLength(1)
  expect(f.people.get('main',person)?.description).toBe('管理员确认')
  expect(f.store.db.prepare("SELECT state,error FROM memory_tasks WHERE kind='person'").get()).toMatchObject({state:'superseded',error:'PERSON_MEMORY_CONFLICT'})
})
it('recalls deferred incoming authors and their direct references rather than the latest unrelated author',async()=>{
  const f=fixture(), identities=f.identities
  identities.register({conversation:'group',namespace:'main',platform:'qq',adapter:'qq',kind:'social',peer:'feed'})
  for(const author of ['A','B','C']) {
    const account=identities.observe('main','qq',author)
    f.people.save('main',account.person,0,{description:author,impression:'cautious',recentChange:'new evidence'},0)
  }
  const a=f.input.rows![0]!.message
  a.segments.push({type:'reply',data:{id:'B'}})
  f.store.db.prepare('UPDATE messages SET body=? WHERE conversation=? AND id=?').run(JSON.stringify(a),'group','A')
  f.store.append({...a,id:'C',sender:'C',name:'C',segments:[{type:'text',data:{text:'unrelated latest'}}]})
  f.store.db.prepare("INSERT INTO tasks VALUES('original','group','skipped',1,?,NULL,NULL)").run(JSON.stringify({messageIds:['A']}))
  f.store.db.prepare("INSERT INTO behavior_opportunities VALUES('deferred','group','main','backlog','queued',1,0,?)")
    .run(JSON.stringify({originTrigger:'incoming',dispatch:'original'}))
  f.store.db.prepare("INSERT INTO tasks VALUES('dispatch','group','generating',1,?,NULL,NULL)")
    .run(JSON.stringify({messageIds:[],behavior:{trigger:'backlog',opportunity:'deferred'}}))
  const execute:Pick<RoleDispatcher,'execute'>['execute']=async(run,options)=>{
    const lease=run.lease(options),request=await lease.prepare({model:run.snapshot.model,messages:[]})
    lease.reserve();lease.record('request',request)
    const final=JSON.stringify({is_main_text:true,reply:{brief:'test',messages:['ok']}})
    lease.record('response',{choices:[{finish_reason:'stop',message:{content:final}}]});run.complete();return final
  }
  const generate=createChatGenerator(f.store,new SqliteMetadata(f.store.db),new AttachmentStore(f.store,'unused'),{execute},8,()=>true,f.memory)
  expect(await generate('group',new AbortController().signal,'dispatch')).toEqual(['ok'])
  expect(readWindowEntries(f.store,'group')?.filter(entry=>entry.kind==='person').map(entry=>entry.account)).toEqual(['A','B'])
})
it('resumes completed counted inference after reopening SQLite without issuing another model call',async()=>{
  const root=mkdtempSync(join(tmpdir(),'person-restart-'));cleanup.push(()=>{
    const child=relative(tmpdir(),root)
    if(!child.startsWith('person-restart-')||child.includes('..')||isAbsolute(child))throw new Error('Unexpected restart fixture path')
    rmSync(root,{recursive:true,force:true})
  })
  const f=fixture(join(root,'controller.sqlite'))
  vi.spyOn(f.memory.people.people,'save').mockImplementationOnce(()=>{throw new BotError('PERSON_CHECKPOINT_INTERRUPTED','Simulated interruption before summary commit')})
  await expect(f.memory.people.refresh(f.input)).rejects.toMatchObject({code:'PERSON_CHECKPOINT_INTERRUPTED'})
  expect(f.people.list('main')).toEqual([])
  expect(f.store.db.prepare("SELECT state FROM memory_tasks WHERE kind='person'").get()?.state).toBe('running')
  const reopened=new Store(join(root,'controller.sqlite'),5000,false);cleanup.push(()=>reopened.close())
  const runtime=new PersonMemoryRuntime(reopened,new SqliteMetadata(reopened.db),{execute:async()=>{throw new Error('must reuse completed job')}},()=>true,new AbortController().signal)
  await runtime.resume()
  expect(new PersonMemories(reopened).list('main')).toHaveLength(2)
  expect(f.requests).toHaveLength(1)
})
