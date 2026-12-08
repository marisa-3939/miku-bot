/** Independent configuration and schema upgrades preserve legacy evidence without resuming old executions. */
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative } from 'node:path'
import { Store, SCHEMA_VERSION } from '../../src/store.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { migrateConfiguration } from '../../src/config-migration.ts'

const cleanup:(()=>void|Promise<void>)[]=[]
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close()})
function legacy() {
  const root=resolve('isolated-installation')
  return {application:{dataDirectory:join(root,'data'),database:join(root,'data/chat.sqlite'),
    localRuntime:{homeDirectory:join(root,'legacy-home'),settlementTimeoutMs:120000,maxSessionEvents:1000,contextLimit:65536,outputLimit:4096},
    evolutionMode:'disabled',gateway:{gatewayURL:'http://127.0.0.1:1/v1',timeoutMs:1000,maxRequestBytes:1048576,maxResponseBytes:1048576},
    availability:{quotaCooldownMs:1000,listingRefreshMs:1000,missingRefreshMs:1000,gatewayCooldownMs:1000},maxToolCalls:8,maintenanceMs:1000},
    credentials:{gateway:join(root,'credential')},console:{port:31080,maxBodyBytes:1048576,dashboardAssets:{html:join(root,'old.html'),javascript:join(root,'old.js'),css:join(root,'old.css')}}}
}
it('converts limits and UI paths while retaining data, credential and historical session locations',()=>{
  const old=legacy(),before=structuredClone(old),app=resolve('new-app')
  const result=migrateConfiguration(old,app,'a'.repeat(64))
  expect(old).toEqual(before)
  expect(result.application.database).toBe(old.application.database)
  expect(result.credentials).toEqual(old.credentials)
  expect(result.application.agent).toMatchObject({executionTimeoutMs:120000,maxExecutionEvents:1000,runtimeVersion:'a'.repeat(64)})
  expect(result.application.legacySessionRoots).toEqual([join(old.application.localRuntime.homeDirectory,'sessions')])
  expect(result.application).not.toHaveProperty('localRuntime')
  expect(result.application).not.toHaveProperty('evolutionMode')
  expect(result.console.dashboardAssets.html).toBe(join(app,'console/dashboard.html'))
  expect(migrateConfiguration(result,app,'b'.repeat(64)).application.agent.runtimeVersion).toBe('b'.repeat(64))
})
it('rejects missing execution limits and invalid build fingerprints before writing configuration',()=>{
  const old=legacy(),{localRuntime:_old,...application}=old.application
  expect(()=>migrateConfiguration({...old,application},resolve('new-app'),'a'.repeat(64))).toThrow('requires agent limits')
  expect(()=>migrateConfiguration(old,resolve('new-app'),'invalid')).toThrow()
})
// File-backed migration and repeated reopen operations can exceed five seconds on Windows runners.
it('upgrades schema 28 once, preserves original records and keeps an unfinished legacy task stopped across two restarts',async()=>{
  const root=await mkdtemp(join(tmpdir(),'miku-migration-'))
  cleanup.push(async()=>{if(!relative(tmpdir(),root).startsWith('miku-migration-'))throw new Error('Unexpected fixture');await rm(root,{recursive:true,force:true})})
  const path=join(root,'controller.sqlite')
  let store=new Store(path)
  cleanup.push(()=>store.close())
  store.setMeta('role.local-runtime','a'.repeat(64))
  const run=RoleRun.queuedChat(store,5),old={...run.snapshot,engine:'dsh',state:'running'}
  store.setMeta(`role.run.${run.snapshot.id}`,old)
  store.append({id:'original-message',conversation:'internal:companion',selfId:'bot',sender:'owner',name:'Owner',time:1,direction:'in',segments:[{type:'text',data:{text:'preserved'}}]})
  const messages=store.db.prepare('SELECT * FROM messages').all()
  store.db.prepare("INSERT INTO tasks VALUES('unfinished','internal:companion','generating',1,'{}',NULL,NULL)").run()
  store.db.prepare("INSERT INTO chat_jobs VALUES('unfinished:reply','internal:companion',0,'reply','running',?)").run(JSON.stringify({runId:run.snapshot.id}))
  store.db.exec('PRAGMA user_version=28')
  for(let restart=0;restart<2;restart++) {
    store.close();store=new Store(path)
    expect(store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
    expect(store.db.prepare('SELECT * FROM messages').all()).toEqual(messages)
    expect(store.getMeta(`role.run.${run.snapshot.id}`,null)).toEqual(old)
    expect(store.db.prepare("SELECT state FROM tasks WHERE id='unfinished'").get()?.state).toBe('interrupted')
    expect(()=>RoleRun.recover(store,run.snapshot.id)).toThrow('Historical engine executions cannot resume')
  }
  expect(store.db.prepare("SELECT count(*) n FROM audit WHERE kind='independent_agent_migration' AND json_extract(body,'$.from')=28").get()?.n).toBe(1)
  expect(RoleRun.queuedChat(store,5).snapshot.engine).toBe('miku')
},15000)

it('adds schemas 30 through 32 to a schema 29 installation without rewriting history, calls or active windows',async()=>{
  const root=await mkdtemp(join(tmpdir(),'miku-migration-'))
  cleanup.push(async()=>{if(!relative(tmpdir(),root).startsWith('miku-migration-'))throw new Error('Unexpected fixture');await rm(root,{recursive:true,force:true})})
  const path=join(root,'controller.sqlite');let store=new Store(path)
  cleanup.push(()=>store.close())
  store.append({id:'schema29-fixture',conversation:'internal:companion',selfId:'bot',sender:'owner',name:'Fixture',time:1,direction:'in',segments:[{type:'text',data:{text:'Synthetic retained history'}}]})
  const call=store.reserveCall('chat');store.finishCall(call,'completed',{request:{messages:[]},response:{content:'Synthetic retained response'}})
  store.db.prepare('INSERT INTO chat_windows VALUES(?,?,?,?)').run('internal:companion',3,'frozen-fingerprint',1)
  store.db.prepare('INSERT INTO chat_memory VALUES(?,?,?,?)').run('internal:companion',0,1,JSON.stringify({history:'Synthetic retained summary',recent:[],gaps:[]}))
  const tables=['messages','calls','chat_windows','chat_memory'],before=tables.map(table=>store.db.prepare(`SELECT * FROM ${table}`).all())
  // Remove only new empty tables to construct a disposable installation at the previous schema.
  store.db.exec('DROP TABLE continuity_batches; DROP TABLE continuity_items; DROP TABLE continuity_revisions; DROP TABLE window_refresh_tasks; DROP TABLE window_refresh_groups; DROP TABLE chat_window_memories; PRAGMA user_version=29;')
  for(let restart=0;restart<2;restart++){
    store.close();store=new Store(path)
    expect(store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
    expect(tables.map(table=>store.db.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
    expect(store.db.prepare('SELECT count(*) n FROM window_refresh_groups').get()?.n).toBe(0)
    expect(store.db.prepare('SELECT count(*) n FROM continuity_items').get()?.n).toBe(0)
  }
  expect(store.db.prepare("SELECT count(*) n FROM audit WHERE kind='async_window_migration' AND json_extract(body,'$.from')=29").get()?.n).toBe(1)
  expect(store.db.prepare("SELECT count(*) n FROM audit WHERE kind='continuity_storage_migration' AND json_extract(body,'$.from')=29").get()?.n).toBe(1)
},15000)
