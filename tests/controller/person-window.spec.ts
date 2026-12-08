/** Real window preparation keeps supplemental context ordered, counted and frozen. */
import { afterEach, expect, it, vi } from 'vitest'
import { Store, type ConversationMessage } from '../../src/store.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { PersonMemories } from '../../src/person-memory.ts'
import { prepareChatWindow } from '../../src/chat-window.ts'
import { projectConversationHistory, chatPreparation } from '../../src/conversation-context.ts'
import { windowEntryCount } from '../../src/window-entries.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { personIdentityMessages } from '../../src/window-augmentation.ts'

const now=Date.UTC(2026,10,2), stores: Store[]=[]
afterEach(()=>{for(const store of stores.splice(0))store.close();vi.restoreAllMocks()})
function fixture(kind: 'private'|'group'='group', retained=4, threshold=12) {
  const store=new Store(':memory:'); stores.push(store)
  store.saveSettings({...store.settings(), chatContext:{retainedMessages:retained,refreshAtMessages:threshold}})
  const identities=new MemoryIdentities(store), people=new PersonMemories(store), conversation='group'
  identities.register({conversation,namespace:'main',platform:'qq',adapter:'qq',peer:'A',kind})
  const content=(name:string)=>({description:name,impression:'友好',recentChange:'最近转为警惕'})
  for(const author of ['A','B','C','D','F']) {const person=identities.observe('main','qq',author).person;people.save('main',person,0,content(author),0)}
  let index=0
  const append=(sender='A',reply?:string,time=now-1000)=>{
    const message: ConversationMessage={id:`m${++index}`,conversation,selfId:'bot',sender,name:sender,time,direction:'in',
      segments:[{type:'text',data:{text:`text-${index}`}},...(reply?[{type:'reply',data:{id:reply}}]:[])]}
    store.append(message);return message
  }
  const prepare=(id:string,targets:string[],proactive=false)=>prepareChatWindow(store,{id,conversation,epoch:store.contextEpoch(conversation),
    cutoff:store.messageSequence(conversation),config:store.settings().chatContext,fingerprint:'fixture',augmentation:{now,targets,proactive,settings:store.settings()}},
    async(added,window)=>added.map(message=>projectConversationHistory([...window.filter(item=>item.id!==message.id),message]).at(-1)!),
    ()=>({prefix:[],suffix:[]}))
  return {store,identities,people,append,prepare,content}
}
it('puts a counted five-message block before A and B memories, without loading C memory',async()=>{
  const f=fixture(), c=f.append('C'), d=f.append('D'), before1=f.append('A'),before2=f.append('A'),before3=f.append('A')
  const b=f.append('B',c.id), after=f.append('A')
  for(let i=0;i<5;i++)f.append('D')
  const a=f.append('A',b.id), result=await f.prepare('one',[a.id])
  const entries=result.entries!, quote=entries.find(item=>item.kind==='quote')!
  expect(quote.kind==='quote'&&quote.messages.map(message=>message.id)).toEqual([before1.id,before2.id,before3.id,b.id,after.id,c.id])
  expect(entries.slice(-4).map(item=>item.kind)).toEqual(['quote','person','person','message'])
  expect(entries.filter(item=>item.kind==='person').map(item=>item.account)).toEqual(['A','B'])
  expect(result.count).toBe(5)
  expect(f.store.chatTurnContext('one').map(message=>message.id)).toContain(b.id)
  expect(f.store.chatTurnContext('one').map(message=>message.id)).not.toContain(d.id)
})
it('retains the old in-window person version through updates and restores the same frozen turn',async()=>{
  const f=fixture(), first=f.append('A'), one=await f.prepare('one',[first.id])
  const person=f.identities.account('main','qq','A')!.person, old=f.people.get('main',person)!
  f.people.save('main',person,old.revision,f.content('NEW'),0)
  const next=f.append('A'), two=await f.prepare('two',[next.id])
  expect(two.entries?.filter(item=>item.kind==='person').map(item=>item.revision)).toEqual([old.revision])
  expect(await f.prepare('one',[first.id])).toEqual(one)
  for(let i=0;i<12;i++)f.append('D')
  await f.prepare('slide',[])
  const latest=f.append('A'), after=await f.prepare('latest',[latest.id])
  expect(after.entries?.filter(item=>item.kind==='person').map(item=>item.content.description)).toEqual(['NEW'])
})
it('retains an anchored old note when a newly inserted counted block between it and its anchor rolls out',async()=>{
  const f=fixture('private',1,2), root=f.append('B')
  for(let i=0;i<4;i++)f.append('D')
  const a=f.append('A',root.id), initial=await f.prepare('proactive',[],true)
  const person=f.identities.account('main','qq','A')!.person, old=f.people.get('main',person)!
  f.people.save('main',person,old.revision,f.content('NEW'),0)
  const reply=await f.prepare('incoming',[a.id])
  expect(reply.entries?.flatMap(entry=>entry.kind==='person' && entry.account==='A'?[entry.revision]:[])).toEqual(
    initial.entries?.flatMap(entry=>entry.kind==='person' && entry.account==='A'?[entry.revision]:[]))
  expect(reply.count).toBe(1)
})
it('counts a quote block as one and keeps its historical sources separate from window originals',async()=>{
  const f=fixture('group',2,5), root=f.append('B');for(let i=0;i<5;i++)f.append('D')
  const a=f.append('A');await f.prepare('seed',[a.id])
  const trigger=f.append('A',root.id);f.append('D')
  const result=await f.prepare('slide',[trigger.id])
  expect(result.reason).toBe('threshold')
  expect(result.entries?.filter(entry=>entry.kind==='message').map(entry=>entry.message.id)).not.toContain(root.id)
  expect(result.count).toBe(2)
  expect(windowEntryCount(result.entries!)).toBe(2)
})
it('restores a referenced body that leaves the original window during the same threshold slide',async()=>{
  const f=fixture('group',3,5), root=f.append('B');f.append('D');f.append('D')
  await f.prepare('seed',[])
  f.append('D');const trigger=f.append('A',root.id)
  const result=await f.prepare('slide',[trigger.id])
  expect(result.reason).toBe('threshold')
  expect(result.entries?.filter(entry=>entry.kind==='message').map(entry=>entry.message.id)).not.toContain(root.id)
  expect(result.entries?.flatMap(entry=>entry.kind==='quote'?entry.messages.map(message=>message.id):[])).toContain(root.id)
  expect(result.entries?.slice(-4).map(entry=>entry.kind)).toEqual(['quote','person','person','message'])
})
it('preserves the frozen cutoff when newer arrivals arrive during window preparation',async()=>{
  const f=fixture('group',2,4);f.append('B');f.append('D');await f.prepare('seed',[])
  f.append('D');const trigger=f.append('A'), cutoff=f.store.messageSequence('group')
  const freezing=f.prepare('frozen',[trigger.id])
  const later=Array.from({length:4},()=>f.append('C').id)
  const result=await freezing
  expect(result.window.map(message=>message.id).some(id=>later.includes(id))).toBe(false)
  expect(f.store.db.prepare('SELECT through_seq FROM chat_windows WHERE conversation=?').get('group')?.through_seq).toBe(cutoff)
  expect(f.store.db.prepare('SELECT 1 FROM chat_memory WHERE conversation=?').get('group')).toBeUndefined()
})
it('limits every restored body to thirty days, never loads beyond the cutoff, and keeps known old authors',async()=>{
  const f=fixture(), expired=f.append('C',undefined,now-30*86400000-1), root=f.append('B',expired.id,now-30*86400000)
  for(let i=0;i<7;i++)f.append('D')
  const a=f.append('A',root.id), result=await f.prepare('boundary',[a.id])
  const restored=result.entries?.flatMap(entry=>entry.kind==='quote'?entry.messages:[])??[]
  expect(restored.map(message=>message.id)).toContain(root.id)
  expect(restored.map(message=>message.id)).not.toContain(expired.id)
  const old=f.append('A',expired.id), later=await f.prepare('expired',[old.id])
  expect(later.entries?.filter(item=>item.kind==='person').map(item=>item.account)).toContain('C')
})
it('projects a confirmed old reference author while retaining an explicit missing-body marker',async()=>{
  const f=fixture(), old=f.append('B',undefined,now-31*86400000)
  for(let i=0;i<5;i++)f.append('D')
  const a=f.append('A',old.id)
  const prepare=chatPreparation(f.store,{image:async()=>{throw new Error('No images')}},'group',()=>[],undefined,undefined,undefined,
    {id:'known-author',cutoff:f.store.messageSequence('group'),epoch:0,targets:[a.id],augmentation:{now,targets:[a.id],proactive:false,settings:f.store.settings()}})
  const request=await prepare({model:'m365/Claude_Sonnet',messages:[]})
  const projected=request.messages.find(message=>typeof message.content==='string' && message.content.includes(`"message_id":"${a.id}"`))!
  expect(JSON.parse(String(projected.content)).reply_to).toEqual([{message_id:old.id,participant_id:'B',in_window:false}])
  expect(JSON.stringify(request.messages)).not.toContain('\\"body\\":\\"text-1\\"')
})
it('stops secondary reference expansion and does not repair existing visible targets twice',async()=>{
  const f=fixture(), d=f.append('D'),c=f.append('C',d.id)
  for(let i=0;i<4;i++)f.append('D')
  const b=f.append('B',c.id);for(let i=0;i<5;i++)f.append('F')
  const a=f.append('A',b.id), one=await f.prepare('one',[a.id])
  const sources=one.entries?.flatMap(item=>item.kind==='quote'?item.messages.map(message=>message.id):[])??[]
  expect(sources).toContain(c.id);expect(sources).not.toContain(d.id)
  const again=f.append('A',b.id), two=await f.prepare('two',[again.id])
  expect(two.entries?.filter(item=>item.kind==='quote')).toHaveLength(1)
})
it('recalls the absent private peer for proactive messages while group proactive messages add no notes',async()=>{
  for(const kind of ['private','group'] as const){const f=fixture(kind);f.append('A')
    const result=await f.prepare(kind,[],true)
    expect(result.entries?.filter(item=>item.kind==='person').map(item=>item.account)).toEqual(kind==='private'?['A']:[])
  }
})
it('rejects a frozen turn after explicit deletion and removes the note from subsequent replies',async()=>{
  const f=fixture(), a=f.append('A');await f.prepare('one',[a.id])
  const person=f.identities.account('main','qq','A')!.person, memory=f.people.get('main',person)!
  f.people.delete('main',person,memory.revision)
  await expect(f.prepare('one',[a.id])).rejects.toMatchObject({code:'PERSON_MEMORY_ACCESS_CHANGED'})
  const next=f.append('A'), result=await f.prepare('two',[next.id])
  expect(result.entries?.filter(item=>item.kind==='person')).toEqual([])
})
it('does not carry production notes into a newly registered debug namespace',async()=>{
  const f=fixture(), a=f.append('A');await f.prepare('main',[a.id])
  f.identities.register({conversation:'group',namespace:'debug:group',platform:'qq',adapter:'qq',kind:'group',peer:'group'})
  f.identities.observe('debug:group','qq','A')
  const debug=await f.prepare('debug',[a.id])
  expect(debug.entries?.filter(entry=>entry.kind==='person')).toEqual([])
  await expect(f.prepare('main',[a.id])).rejects.toMatchObject({code:'PERSON_MEMORY_ACCESS_CHANGED'})
})
it('discards the detached account old note even when its new person already has a newer summary',async()=>{
  const f=fixture(), a=f.append('A'), original=f.identities.account('main','qq','A')!.person
  await f.prepare('before-unlink',[a.id])
  f.identities.unlink('main','qq','A')
  const detached=f.identities.account('main','qq','A')!.person
  f.people.save('main',detached,0,f.content('NEW PERSON'),0)
  const next=f.append('A'), result=await f.prepare('detached',[next.id])
  expect(result.entries?.filter(entry=>entry.kind==='person').map(entry=>entry.content.description)).toEqual(['NEW PERSON'])
  expect(f.people.get('main',original)?.description).toBe('A')
})
it('deduplicates a linked alias while actively explaining how it corresponds to the retained old note',async()=>{
  const f=fixture(), a=f.append('A');await f.prepare('first',[a.id])
  f.identities.register({conversation:'private-A',namespace:'main',platform:'qq',adapter:'qq',kind:'private',peer:'A'})
  f.identities.register({conversation:'private-alias',namespace:'main',platform:'qq',adapter:'qq',kind:'private',peer:'alias-A'})
  f.identities.observe('main','qq','alias-A')
  const request=await f.identities.request('private-A','qq','alias-A',async()=> 'notice')
  f.identities.decide('private-alias',request,'accept')
  const alias=f.append('alias-A'), result=await f.prepare('alias',[alias.id])
  expect(result.entries?.filter(entry=>entry.kind==='person').map(entry=>entry.account)).toEqual(['A'])
  const mapping=personIdentityMessages(f.store,'group',result.window,f.store.messageSequence('group'),f.store.settings())
  expect(mapping).toHaveLength(1);expect(mapping[0]?.content).toContain('alias-A');expect(mapping[0]?.content).toContain('"id":"A"')
})
it('admits only attachments restored by this reply and revokes them after their block rolls out',async()=>{
  const root=await mkdtemp(join(tmpdir(),'person-quote-media-'))
  try {
    const f=fixture('group',2,5), attachments=new AttachmentStore(f.store,root)
    const file=await attachments.put('group','quoted.txt','text/plain',Buffer.from('local historical attachment'))
    const other=await attachments.put('group','unseen.txt','text/plain',Buffer.from('unseen private bytes'))
    const old=f.append('B')
    old.segments.push({type:'file',data:{attachmentId:file.id,name:file.name}})
    f.store.db.prepare('UPDATE messages SET body=? WHERE conversation=? AND id=?').run(JSON.stringify(old),'group',old.id)
    for(let i=0;i<5;i++)f.append('D')
    const current=f.append('A',old.id);await f.prepare('admitted',[current.id])
    const tool=attachments.tool('group',()=>{},()=>f.store.chatTurnContext('admitted'))
    tool.authorize({files:[{id:file.id}]})
    expect(await tool.execute({files:[{id:file.id}]})).toContain('local historical attachment')
    expect(()=>tool.authorize({files:[{id:other.id}]})).toThrow('outside')
    for(let i=0;i<6;i++)f.append('D')
    await f.prepare('rolled',[])
    expect(()=>attachments.tool('group',()=>{},()=>f.store.chatTurnContext('rolled')).authorize({files:[{id:file.id}]})).toThrow('outside')
  } finally {
    const child=relative(tmpdir(),root)
    if(!child.startsWith('person-quote-media-')||child.includes('..')||isAbsolute(child))throw new Error('Unexpected quote fixture path')
    await rm(root,{recursive:true,force:true})
  }
})
it('does not recover a same-id message from another conversation or a reference received after the cutoff',async()=>{
  const f=fixture(), current=f.append('A','missing')
  const cutoff=f.store.messageSequence('group')
  const foreign:ConversationMessage={...current,id:'missing',conversation:'other',sender:'B'};f.store.append(foreign)
  const result=await f.prepare('missing',[current.id])
  expect(result.entries?.filter(item=>item.kind==='quote')).toEqual([])
  const future:ConversationMessage={...foreign,conversation:'group'};f.store.append(future)
  const {addQuoteEntries}=await import('../../src/window-augmentation.ts')
  expect(addQuoteEntries(f.store,'group',result.entries!,cutoff,{now,targets:[current.id],proactive:false,settings:f.store.settings()}).filter(item=>item.kind==='quote')).toEqual([])
})
