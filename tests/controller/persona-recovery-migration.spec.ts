/** Schema-32 evidence remains byte-identical while old frozen queues are retired once. */
import { it,expect } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { Store, SCHEMA_VERSION } from '../../src/store.ts'
import { PersonaRuntime } from '../../src/persona-runtime.ts'
import { MemoryIdentities } from '../../src/memory-identities.ts'
import { SqliteMetadata } from '../../src/metadata.ts'

it('migrates a schema-32 frozen queue once without rewriting bindings, messages or calls',async()=>{
  const filename=join(tmpdir(),`miku-persona-recovery-${randomUUID()}.sqlite`)
  let store=new Store(filename)
  try {
    const identities=new MemoryIdentities(store)
    identities.register({conversation:'a',namespace:'main',platform:'internal',kind:'private',peer:'alice',adapter:'internal'})
    identities.observe('main','internal','alice')
    store.append({id:'m1',conversation:'a',selfId:'bot',sender:'alice',name:'Alice',direction:'in',time:1000,segments:[{type:'text',data:{text:'retained'}}]})
    const raw='{"messages":["retained request"],"raw":"invalid-json"}'
    store.db.prepare("INSERT INTO persona_jobs VALUES('old','main','a','short','frozen',?,'PERSONA_TASK_FAILED')").run(raw)
    store.db.prepare("INSERT INTO persona_jobs VALUES('old-second','main','a','guidance','frozen',?,'PERSONA_TASK_FAILED')").run(raw)
    store.db.prepare("INSERT INTO persona_pressure VALUES('a','short',0,0,1,'{\"count\":1,\"first\":1,\"last\":1}')").run()
    const call=store.reserveCall('chat');store.finishCall(call,'completed',{request:{messages:[]},response:{retained:true}})
    const messages=store.db.prepare('SELECT * FROM messages').all(),calls=store.db.prepare('SELECT * FROM calls').all()
    for(const table of ['persona_queue_state','persona_queue_jobs','persona_queue_progress','persona_guide_checks','persona_guide_injections'])store.db.exec(`DROP TABLE ${table}`)
    store.db.exec('PRAGMA user_version=32')
    for(let n=0;n<2;n++){
      store.close();store=new Store(filename)
      const runtime=new PersonaRuntime(store,new SqliteMetadata(store.db),{execute:async()=>{throw new Error('Unexpected dispatch')}},()=>true)
      expect(store.db.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
      expect(runtime.queue.state('main').generation).toBe(1)
      expect(runtime.queue.discarded('a')).toBe(1)
      expect(store.db.prepare('SELECT state,body FROM persona_jobs WHERE id=\'old\'').get()).toMatchObject({state:'failed',body:raw})
      expect(store.db.prepare('SELECT * FROM messages').all()).toEqual(messages)
      expect(store.db.prepare('SELECT * FROM calls').all()).toEqual(calls)
      expect(store.db.prepare("SELECT count(*) n FROM audit WHERE kind='persona_queue_reset'").get()!.n).toBe(1)
      await runtime.close()
    }
  } finally {store.close();rmSync(filename,{force:true})}
})

it('migrates schema 35 retry metadata conservatively without reviving tasks or changing evidence',()=>{
  const filename=join(tmpdir(),`miku-retry-migration-${randomUUID()}.sqlite`)
  let store=new Store(filename)
  try {
    const body=(retries:number)=>JSON.stringify({inputHash:'frozen',model:store.settings().chatInference.chat.model,runId:null,
      firstFailure:1000,retries,nextAt:31000,error:'retained'})
    for(const [id,state,retries] of [['waiting','waiting',1],['failed','failed',3],['fresh','ready',0]] as const)
      store.db.prepare('INSERT INTO chat_jobs VALUES(?,?,0,?,?,?)').run(id,'fixture','memory',state,body(retries))
    const call=store.reserveCall('chat');store.finishCall(call,'failed',{request:{messages:[]},response:{retained:true}})
    const calls=store.db.prepare('SELECT * FROM calls').all()
    store.db.exec('PRAGMA user_version=35');store.close();store=new Store(filename)
    expect(store.db.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
    for(const row of store.db.prepare('SELECT id,state,body FROM chat_jobs').all()){
      const value=JSON.parse(String(row.body))
      expect(value.retryState).toEqual({version:1,repairUsed:row.id!=='fresh'})
      expect(value.nextAt).toBe(31000);expect(value.retries).toBe(row.id==='fresh'?0:row.id==='waiting'?1:3)
    }
    expect(store.db.prepare("SELECT state FROM chat_jobs WHERE id='failed'").get()!.state).toBe('failed')
    expect(store.db.prepare('SELECT * FROM calls').all()).toEqual(calls)
  } finally {store.close();rmSync(filename,{force:true})}
})
