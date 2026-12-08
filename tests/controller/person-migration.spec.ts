/** Schema-27 migration preserves legacy frozen request bodies and original message projections. */
import { expect,it } from 'vitest'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join,relative,isAbsolute } from 'node:path'
import { Store,SCHEMA_VERSION } from '../../src/store.ts'
import { prepareChatWindow } from '../../src/chat-window.ts'

it('advances to schema 28 once and restores a legacy frozen reply without injecting new context',async()=>{
  const root=await mkdtemp(join(tmpdir(),'person-migration-')),path=join(root,'controller.sqlite')
  let store:Store|undefined
  try {
    store=new Store(path)
    const message={id:'old',conversation:'legacy',selfId:'bot',sender:'A',name:'A',time:1,direction:'in' as const,segments:[{type:'text',data:{text:'original'}}]}
    store.append(message)
    const original=JSON.stringify({role:'user',content:'unchanged frozen projection'})
    store.db.prepare('INSERT INTO chat_projections VALUES(?,?,?,?,?)').run('legacy',1,1,JSON.stringify(message),original)
    store.db.prepare('INSERT INTO chat_windows VALUES(?,?,?,?)').run('legacy',1,'old-fingerprint',1)
    const body=JSON.stringify({sequences:[1],prefix:[],suffix:[],reason:'append',fingerprint:'old-fingerprint'})
    store.db.prepare('INSERT INTO chat_turns VALUES(?,?,?,?,?)').run('old-turn','legacy',0,1,body)
    store.db.exec('DROP TABLE person_memories; DROP TABLE person_memory_revisions; DROP TABLE person_memory_sources; DROP TABLE person_memory_merges; DROP TABLE chat_window_entries; PRAGMA user_version=27')
    store.close();store=new Store(path)
    expect(store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
    expect(store.db.prepare('SELECT body FROM chat_turns').get()?.body).toBe(body)
    const restored=await prepareChatWindow(store,{id:'old-turn',conversation:'legacy',epoch:0,cutoff:1,fingerprint:'new',config:store.settings().chatContext},
      async()=>{throw new Error('Old projections must be reused')},()=>{throw new Error('Old framing must be reused')})
    expect(restored.messages).toEqual([JSON.parse(original)])
    const revision=store.settingsRevision();store.close();store=new Store(path)
    expect(store.settingsRevision()).toBe(revision)
  } finally {store?.close()
    const child=relative(tmpdir(),root)
    if(!child.startsWith('person-migration-')||child.includes('..')||isAbsolute(child))throw new Error('Unexpected migration fixture path')
    await rm(root,{recursive:true,force:true})}
})
