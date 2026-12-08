/** Read-only historical accounting plus a keyless replay. No provider client or credentials are loaded. */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { z } from 'zod'
import { Store } from '../src/store.ts'
import { SqliteMetadata } from '../src/metadata.ts'
import { PersonaMemory } from '../src/persona-memory.ts'
import { PersonaRuntime } from '../src/persona-runtime.ts'
import { WindowRefresh } from '../src/window-refresh.ts'

const args=process.argv.slice(2)
const option=(name:string)=>{const n=args.indexOf(name);if(n<0||!args[n+1])throw new Error(`Missing ${name}`);return args[n+1]!}
const from=Date.parse(z.iso.datetime().parse(option('--from'))),through=Date.parse(z.iso.datetime().parse(option('--through')))
assert(from<=through)
const source=new DatabaseSync(resolve(option('--source')),{readOnly:true})
source.exec('PRAGMA query_only=ON; BEGIN')
const store=new Store(':memory:'),metadata=new SqliteMetadata(store.db)
store.saveSettings({...store.settings(),enabled:true,eventMemory:{...store.settings().eventMemory,enabled:false},personaMemory:{...store.settings().personaMemory,enabled:true}})
const memory=new PersonaMemory(store),dispatches:string[]=[]
const dispatcher={execute:async()=>{dispatches.push('middle');throw new Error('Unexpected replay dispatch')}}
const persona=new PersonaRuntime(store,metadata,dispatcher,()=>true,async kind=>{dispatches.push(kind);throw new Error('Unexpected replay dispatch')})
const refresh=new WindowRefresh(store,metadata,dispatcher,()=>true)
try{
  const intervals=source.prepare(`SELECT p.conversation,json_extract(p.body,'$.input.after') first,json_extract(p.body,'$.input.through') last,
    c.id,c.time,u.input,u.cache_hit,u.cache_miss FROM persona_jobs p JOIN chat_jobs j ON j.id='persona:'||p.id
    JOIN call_usage u ON u.run_id=json_extract(j.body,'$.runId') JOIN calls c ON c.id=u.call_id
    WHERE p.kind='short' AND p.namespace='main' AND c.state='completed' AND c.time BETWEEN ? AND ? ORDER BY c.time`).all(from,through)
  const selected=intervals.filter(row=>Number(source.prepare(`SELECT count(*) n FROM messages WHERE conversation=? AND seq>? AND seq<=?
    AND json_extract(body,'$.direction')='out'`).get(String(row.conversation),Number(row.first),Number(row.last))!.n)===0)
  const names=new Map<string,string>(),progress=new Map<string,number>()
  for(const row of selected){
    const original=String(row.conversation)
    if(names.has(original))continue
    const id=`replay:group:${names.size+1}`;names.set(original,id)
    memory.identities.register({conversation:id,namespace:'main',platform:'replay',kind:'group',peer:id,adapter:'replay'})
  }
  persona.bootstrap(from)
  let records=0
  for(const row of selected){
    const original=String(row.conversation),conversation=names.get(original)!
    const rows=source.prepare(`SELECT seq,json_extract(body,'$.time') time FROM messages WHERE conversation=? AND seq>? AND seq<=?
      AND NOT EXISTS(SELECT 1 FROM json_each(body,'$.segments') WHERE json_extract(value,'$.type')='system') ORDER BY seq`)
      .all(original,Math.max(Number(row.first),progress.get(original)??0),Number(row.last))
    for(const message of rows){
      records++
      store.append({id:`record-${message.seq}`,conversation,selfId:'bot',sender:'guest',name:'Replay participant',
        time:Number(message.time),direction:'in',segments:[{type:'text',data:{text:'Historical receipt placeholder'}}]})
    }
    progress.set(original,Number(row.last))
    persona.tick(Number(row.time));await persona.settled();refresh.tick()
  }
  assert.equal(dispatches.length,0)
  assert.equal(store.db.prepare('SELECT count(*) n FROM window_refresh_groups').get()!.n,0)
  const privateSample=intervals.find(row=>!selected.includes(row))
  let sharedMessages=0,sharedImages=0
  if(privateSample){
    const chat=source.prepare(`SELECT c.body FROM calls c JOIN call_usage u ON u.call_id=c.id JOIN conversation_calls cc ON cc.call_id=c.id
      JOIN meta m ON m.key='role.run.'||u.run_id WHERE cc.conversation=? AND c.time<=? AND c.time>=?
      AND json_extract(m.value,'$.inference.function')='chat' AND c.state='completed' ORDER BY c.time DESC LIMIT 1`)
      .get(String(privateSample.conversation),Number(privateSample.time),from)
    const short=source.prepare('SELECT body FROM calls WHERE id=?').get(String(privateSample.id))
    const wire=z.object({request:z.object({messages:z.array(z.object({role:z.string(),content:z.unknown()}).loose())}).loose()}).loose()
    if(chat&&short){
      const a=wire.parse(JSON.parse(String(chat.body))).request.messages,b=wire.parse(JSON.parse(String(short.body))).request.messages
      while(sharedMessages<a.length&&sharedMessages<b.length&&JSON.stringify(a[sharedMessages])===JSON.stringify(b[sharedMessages]))sharedMessages++
      sharedImages=a.slice(0,sharedMessages).reduce((n,message)=>n+(Array.isArray(message.content)?message.content.filter((part:unknown)=>
        typeof part==='object'&&part!==null&&'type' in part&&part.type==='image_url').length:0),0)
    }
  }
  console.log(JSON.stringify({from:new Date(from).toISOString(),through:new Date(through).toISOString(),historicalShortCalls:intervals.length,
    spectatorIntervals:selected.length,conversations:names.size,replayedRecords:records,
    historicalSpectatorInput:selected.reduce((n,row)=>n+Number(row.input),0),historicalSpectatorCacheHit:selected.reduce((n,row)=>n+Number(row.cache_hit),0),
    historicalSpectatorCacheMiss:selected.reduce((n,row)=>n+Number(row.cache_miss),0),
    sharedMessages,sharedImages,shortDispatches:0,middleDispatches:0,guidanceDispatches:0,paidModelCalls:0,bodyPolicy:'Receipt ordering and times retained; text replaced by a local placeholder'}))
}finally{await persona.close();await refresh.close();store.close();source.close()}
