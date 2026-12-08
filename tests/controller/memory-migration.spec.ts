/** Migration retains immutable event revisions and failed input while projecting three-field memories. */
import {it,expect} from 'vitest'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from '../../src/store.ts'
import {EventMemory} from '../../src/event-memory.ts'

it('migrates schema 21 text once without rewriting history or inventing feelings',async()=>{
  const root=await mkdtemp(join(tmpdir(),'miku-memory-v21-')),path=join(root,'controller.sqlite')
  let store:Store|undefined
  try{
    store=new Store(path)
    const event={id:'legacy',namespace:'main',conversation:'retained',revision:1,title:'旧事件',tags:['京都'],body:'Master计划去京都',occurredAt:'不详',heat:2,status:'active',sources:[],createdAt:1,updatedAt:1,task:'old',mergedInto:null}
    const raw=JSON.stringify(event)
    store.db.prepare('INSERT INTO memory_events VALUES(?,?,?,?,?,?,?,?,?)').run('legacy','main','retained',1,2,'active',1,1,raw)
    store.db.prepare('INSERT INTO memory_revisions(event,operation,time,body) VALUES(?,?,?,?)').run('legacy','extract',1,raw)
    store.db.exec('DROP TABLE memory_progress; DROP TABLE memory_gaps; PRAGMA user_version=21')
    store.close();store=undefined
    store=new Store(path,5000,false)
    expect(new EventMemory(store).get('legacy')).toMatchObject({facts:'Master计划去京都',actualFeelings:'',reflectionFeelings:'',migratedFromLegacy:true})
    expect(store.db.prepare('SELECT body FROM memory_revisions').get()?.body).toBe(raw)
    const first=store.db.prepare('SELECT body FROM memory_events').get()?.body
    store.close();store=undefined
    store=new Store(path,5000,false)
    expect(store.db.prepare('SELECT body FROM memory_events').get()?.body).toBe(first)
  }finally{store?.close();await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
})
