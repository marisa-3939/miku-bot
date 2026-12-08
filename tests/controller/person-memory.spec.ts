/** Person summaries exercise real SQLite identity transactions, source thresholds and deletion fencing. */
import { afterEach, expect, it } from 'vitest'
import { Store, type ConversationMessage } from '../../src/store.ts'
import { PersonMemories } from '../../src/person-memory.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { EventMemory } from '../../src/event-memory.ts'

const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
function fixture() {
  const store = new Store(':memory:'); stores.push(store)
  const identities = new MemoryIdentities(store), people = new PersonMemories(store)
  for (const [conversation,platform,peer] of [['a','qq','A'],['b','other','B']] as const) {
    identities.register({ conversation, namespace: 'main', platform, kind: 'private', peer, adapter: platform })
    identities.observe('main',platform,peer)
  }
  identities.owner('main','qq','owner')
  const content = (text: string) => ({ description: `自述：${text}`, impression: '友好但谨慎', recentChange: '没有新的变化' })
  const rows = (count: number, text: string, sender = 'A') => Array.from({length:count},(_,index) => {
    const message: ConversationMessage = { id:`${sender}-${store.messageSequence('a') + 1}`, conversation:'a', selfId:'bot',sender,name:sender,
      time:index,direction:'in',segments:[{type:'text',data:{text}}] }
    store.append(message)
    return { seq: store.messageSequence('a'), message }
  })
  return {store,identities,people,content,rows, a:identities.account('main','qq','A')!.person,b:identities.account('main','other','B')!.person}
}

it('requires more than five messages or fifty non-whitespace Unicode characters', () => {
  const f = fixture(), fifty=f.rows(5,'一二三四五六七八九十')
  expect(f.people.candidates('a',fifty)).toEqual([])
  expect(f.people.candidates('a',[...fifty,...f.rows(1,'')])).toMatchObject([{messages:6,characters:50}])
  expect(f.people.candidates('a',f.rows(1,'😀'.repeat(51)+' \n '))).toMatchObject([{messages:1,characters:51}])
})
it('counts only human text and successful speech, excluding files, quoted bodies and system records', () => {
  const f=fixture(), rows=f.rows(1,'hello')
  rows[0]!.message.segments.push({type:'record',data:{status:'ready',text:'中'.repeat(46)}}, {type:'file',data:{text:'x'.repeat(500)}})
  expect(f.people.candidates('a',rows)[0]?.characters).toBe(51)
  rows[0]!.message.segments.push({type:'system',data:{text:'notice'}})
  expect(f.people.candidates('a',rows)).toEqual([])
  expect(f.people.candidates('a',f.rows(6,'owner','owner'))).toEqual([])
  expect(f.people.candidates('a',f.rows(6,'self','bot'))).toEqual([])
})
it('merges the complete newer summary under the surviving identity and starts detached accounts empty', async () => {
  const f=fixture(), older=f.people.save('main',f.b,0,f.content('old'),0)
  const newer=f.people.save('main',f.a,0,f.content('new'),0)
  expect(newer.revision).toBeGreaterThan(older.revision)
  const request=await f.identities.request('a','other','B',async()=> 'notice')
  f.identities.decide('b',request,'accept')
  expect(f.people.get('main',f.b)).toMatchObject({revision:newer.revision,description:'自述：new'})
  expect(f.people.get('main',f.a)).toBeNull()
  f.identities.unlink('main','qq','A')
  expect(f.people.get('main',f.identities.account('main','qq','A')!.person)).toBeNull()
  expect(f.people.get('main',f.b)?.revision).toBe(newer.revision)
})
it('aggregates accounts by canonical person without sharing across debug namespaces', async () => {
  const f=fixture(), request=await f.identities.request('a','other','B',async()=> 'notice')
  f.identities.decide('b',request,'accept')
  f.identities.observe('main','qq','alias')
  f.store.db.prepare('UPDATE memory_accounts SET person=? WHERE namespace=? AND account=?').run(f.b,'main','alias')
  expect(f.people.candidates('a',[...f.rows(3,'a'),...f.rows(3,'b','alias')])).toMatchObject([{person:f.b,messages:6}])
  f.identities.observe('debug:x','qq','A')
  expect(f.people.get('debug:x',f.b)).toBeNull()
})
it('preserves the summary when a second pending confirmation finds accounts already merged', async () => {
  const f=fixture(), original=f.people.save('main',f.a,0,f.content('retained'),0)
  const forward=await f.identities.request('a','other','B',async()=> 'notice-forward')
  const reverse=await f.identities.request('b','qq','A',async()=> 'notice-reverse')
  f.identities.decide('b',forward,'accept')
  f.identities.decide('a',reverse,'accept')
  expect(f.people.get('main',f.b)?.revision).toBe(original.revision)
})
it('rejects edited bases and prevents deletion from resurrecting through old tasks or overlapping windows', () => {
  const f=fixture(), rows=f.rows(6,'old'), first=f.people.save('main',f.a,0,f.content('old'),rows.at(-1)!.seq)
  const edited=f.people.save('main',f.a,first.revision,f.content('edited'),first.through,'edit')
  expect(()=>f.people.save('main',f.a,first.revision,f.content('late'),first.through)).toThrow('changed')
  f.people.delete('main',f.a,edited.revision)
  const deleted=f.people.get('main',f.a)!
  expect(deleted).toMatchObject({deleted:true,description:''})
  expect(()=>f.people.save('main',f.a,edited.revision,f.content('late'),first.through)).toThrow('changed')
  expect(f.people.candidates('a',[...rows,...f.rows(5,'new')])).toEqual([])
  const fresh=f.rows(1,'x'.repeat(51))
  expect(f.people.candidates('a',fresh)).toMatchObject([{revision:deleted.revision,messages:1}])
  expect(f.people.save('main',f.a,deleted.revision,f.content('fresh'),fresh[0]!.seq).invalidatedRevision).toBe(deleted.revision)
})
it('tracks processed sources per conversation so unseen older interactions can extend a shared person summary',()=>{
  const f=fixture()
  f.identities.register({conversation:'older',namespace:'main',platform:'qq',adapter:'qq',kind:'private',peer:'A'})
  const older=[]
  for(let i=0;i<6;i++) {
    const message:ConversationMessage={id:`older-${i}`,conversation:'older',selfId:'bot',sender:'A',name:'A',time:i,direction:'in',segments:[{type:'text',data:{text:'earlier'}}]}
    f.store.append(message);older.push({seq:f.store.messageSequence('older'),message})
  }
  const newer=f.rows(1,'new'.repeat(30)), first=f.people.save('main',f.a,0,f.content('newer source'),newer[0]!.seq,'summary',{conversation:'a',through:newer[0]!.seq})
  const candidate=f.people.candidates('older',older)[0]!
  expect(candidate.after).toBe(0);expect(candidate.revision).toBe(first.revision)
  const next=f.people.save('main',f.a,candidate.revision,f.content('both sources'),older.at(-1)!.seq,'summary',{conversation:'older',through:older.at(-1)!.seq})
  expect(next.through).toBe(first.through)
  expect(f.people.candidates('older',older)[0]?.after).toBe(older.at(-1)!.seq)
  expect(f.people.candidates('a',newer)[0]?.after).toBe(newer[0]!.seq)
})
it('clears debug summaries while retaining production person memory and revisions', () => {
  const f=fixture(); f.people.save('main',f.a,0,f.content('main'),0)
  f.identities.register({conversation:'debug',namespace:'debug:x',platform:'qq',adapter:'qq',kind:'private',peer:'A'})
  const debug=f.identities.observe('debug:x','qq','A'); f.people.save('debug:x',debug.person,0,f.content('debug'),0)
  new EventMemory(f.store).clearDebug('debug')
  expect(f.people.get('debug:x',debug.person)).toBeNull()
  expect(f.people.get('main',f.a)).not.toBeNull()
  expect(f.store.db.prepare('SELECT count(*) n FROM person_memory_revisions').get()?.n).toBe(1)
})
