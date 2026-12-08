/** Upgrade real SQLite files without rewriting retained decision or delivery evidence. */
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,expect,it } from 'vitest'
import { Store,SCHEMA_VERSION } from '../../src/store.ts'
import { AirReading } from '../../src/air-reading.ts'

const cleanup:(()=>void)[]=[]
afterEach(()=>{for(const close of cleanup.splice(0).reverse())close()})
it('upgrades schema 25 and reconstructs acknowledged timer bubbles since the last owner input',()=>{
  const directory=mkdtempSync(join(tmpdir(),'miku-air-migration-'));cleanup.push(()=>rmSync(directory,{recursive:true,force:true}))
  const path=join(directory,'controller.sqlite'),store=new Store(path)
  const conversation='internal:companion'
  store.db.prepare("INSERT INTO companion_conversations(id,adapter,state,name,created_at,body) VALUES(?,'internal','active','Air',0,'{}')").run(conversation)
  const append=(id:string,direction:'in'|'out')=>store.append({id,conversation,selfId:'bot',sender:direction==='in'?'owner':'bot',name:'Test',time:1,direction,segments:[{type:'text',data:{text:id}}]})
  append('old-bubble','out');append('owner-input','in');append('bubble-one','out');append('bubble-two','out')
  store.db.prepare("INSERT INTO tasks VALUES('timer',?,'sent',1,?,NULL,NULL)").run(conversation,JSON.stringify({behavior:{trigger:'timer'}}))
  const body=JSON.stringify({items:[{state:'sent',messageId:'old-bubble'},{state:'sent',messageId:'bubble-one'},{state:'sent',messageId:'bubble-two'},{state:'sending',messageId:null}]})
  store.db.prepare("INSERT INTO chat_deliveries VALUES('timer',?,0,'unknown',?)").run(conversation,body)
  const settings=store.settings(),{unansweredPenalty:_penalty,defaultQuietMs:_quiet,...owner}=settings.behavior.scenes.owner_private
  store.setMeta('settings',{...settings,behavior:{...settings.behavior,scenes:{...settings.behavior.scenes,owner_private:{...owner,limit:2}}}})
  store.db.exec('PRAGMA user_version=25');store.close()
  const next=new Store(path);cleanup.push(()=>next.close())
  expect(next.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
  expect(new AirReading(next).owner(conversation).bubbles).toBe(2)
  expect(next.settings().behavior.scenes.owner_private).not.toHaveProperty('limit')
  expect(next.settings().behavior.scenes.owner_private.unansweredPenalty).toBe(.15)
  expect(next.db.prepare("SELECT body FROM chat_deliveries WHERE id='timer'").get()?.body).toBe(body)
  expect(next.db.prepare('SELECT count(*) n FROM messages').get()?.n).toBe(4)
})
