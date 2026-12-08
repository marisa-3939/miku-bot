/** Same-origin HTTP writes enforce person revisions against the real controller services. */
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { Application, applicationConfigSchema } from '../../src/application.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { ConsoleServer } from '../../src/console-server.ts'
import { ConsoleService } from '../../src/console-service.ts'

const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close()})
it('lists, edits and deletes person summaries with same-origin checks and revision conflicts',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'person-api-'))
  cleanup.push(async()=>{const child=relative(tmpdir(),directory)
    if(!child.startsWith('person-api-')||child.includes('..')||isAbsolute(child))throw new Error('Unexpected API fixture path')
    await rm(directory,{recursive:true,force:true})})
  const config=applicationConfigSchema.parse({database:join(directory,'controller.sqlite'),dataDirectory:directory,
    gateway:{gatewayURL:'http://127.0.0.1:1/v1',timeoutMs:1000,maxRequestBytes:1048576,maxResponseBytes:1048576},
    availability:{quotaCooldownMs:1000,listingRefreshMs:1000,missingRefreshMs:1000,gatewayCooldownMs:1000},
    agent: { runtimeVersion: 'a'.repeat(64), executionTimeoutMs: 5000, maxExecutionEvents: 100, contextLimit: 8192, outputLimit: 1024 },maxToolCalls:8,maintenanceMs:60000})
  const app=new Application(config,{gatewayKey:'synthetic-unused'});cleanup.push(()=>app.close())
  app.memory=new MemoryRuntime(app.store,app.metadata,{execute:async()=>{throw new Error('No model calls in API fixture')}},()=>true)
  const identities=app.memory.events.identities, people=app.memory.people.people
  identities.register({conversation:'a',namespace:'main',platform:'qq',adapter:'qq',kind:'private',peer:'A'})
  const person=identities.observe('main','qq','A','Synthetic name').person
  const original=people.save('main',person,0,{description:'self-reported music',impression:'friendly',recentChange:'unchanged'},0)
  const server=new ConsoleServer(new ConsoleService(app.store,app),new Map(),65536,()=>undefined,app.adapters,app)
  cleanup.push(()=>server.close())
  const origin=`http://127.0.0.1:${await server.start(0)}`
  const post=(action:string,body:unknown,source=origin)=>fetch(`${origin}/api/memory/${action}`,{method:'POST',headers:{origin:source,'content-type':'application/json'},body:JSON.stringify(body)})
  const listed=await fetch(`${origin}/api/memory/people?namespace=main&query=Synthetic`)
  expect(await listed.json()).toMatchObject([{person,accounts:[{account:'A'}]}])
  const input={namespace:'main',person,revision:original.revision,patch:{description:'confirmed fact',impression:'cautious',recentChange:'new hostility'}}
  expect((await post('person-edit',input,'http://foreign.invalid')).status).toBe(403)
  expect((await post('person-edit',input)).status).toBe(200)
  const conflict=await post('person-edit',input)
  expect(conflict.status).toBe(409);expect(await conflict.json()).toEqual({error:'PERSON_MEMORY_CONFLICT'})
  const detail=await (await fetch(`${origin}/api/memory/person?namespace=main&person=${person}`)).json()
  expect(detail.memory.description).toBe('confirmed fact');expect(detail.revisions).toHaveLength(2)
  expect(await (await fetch(`${origin}/api/memory/people?namespace=debug:other`)).json()).toEqual([])
  expect((await post('person-delete',{namespace:'main',person,revision:detail.memory.revision})).status).toBe(200)
  expect(await (await fetch(`${origin}/api/memory/people`)).json()).toEqual([])
  expect(people.get('main',person)?.deleted).toBe(true)
})
