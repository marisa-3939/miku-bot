/** One explicit, counted seed-only guidance request. No platform adapters or automatic work loop. */
import assert from 'node:assert/strict'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Store } from '../src/store.ts'
import { SqliteMetadata } from '../src/metadata.ts'
import { startupConfigSchema } from '../src/startup.ts'
import { ApiChannels } from '../src/api-channels.ts'
import { ChannelAvailability } from '../src/channel-runtime.ts'
import { ModelScheduler } from '../src/scheduler.ts'
import { CountedInference } from '../src/counted-inference.ts'
import { nativeMessageSchema } from '../src/window-entries.ts'
import { AgentRunner } from '../src/agent-runner.ts'
import { RoleDispatcher } from '../src/role-dispatcher.ts'
import { PersonaRuntime } from '../src/persona-runtime.ts'
import { PersonaMemory } from '../src/persona-memory.ts'
import { reservePersonaValidation } from '../src/persona-validation.ts'
import { measurePersonaRequest } from '../src/persona-tokens.ts'
import { captureInference } from '../src/inference.ts'
import { acquireRuntimeInstance } from '../src/runtime-instance.ts'

const args=process.argv.slice(2)
const option=(name:string)=>{const index=args.indexOf(name);if(index<0||!args[index+1])throw new Error(`Missing ${name}`);return args[index+1]!}
if(!args.includes('--live'))throw new Error('Explicit --live required; at most three task-wide calls and USD 0.05 reserved')
const config=startupConfigSchema.parse(JSON.parse(readFileSync(resolve(option('--config')),'utf8')))
const source=resolve(import.meta.dirname,'..')
const common=execFileSync('git',['rev-parse','--git-common-dir'],{cwd:source,encoding:'utf8'}).trim()
const privateRoot=join(dirname(resolve(source,common)),'.generated','persona-summary-format-20261105')
mkdirSync(privateRoot,{recursive:true})
const ledger=new Store(join(privateRoot,'budget.sqlite'))
const used=Number(ledger.db.prepare('SELECT coalesce(sum(used),0) n FROM persona_bounded_budgets').get()!.n)
if(used>0)throw new Error('This validation has already dispatched. Inspect its durable evidence; implicit reruns are disabled.')
const release=await acquireRuntimeInstance(config.application.database)
const store=new Store(config.application.database,config.application.databaseBusyTimeoutMs,false)
const memory=new PersonaMemory(store),metadata=new SqliteMetadata(store.db)
const target=option('--conversation'),context=memory.identities.context(target)
assert.equal(context.namespace,'main');assert.equal(memory.identities.scene(target),'owner_private')
assert.equal(memory.state('main').format,2);assert.equal(memory.state('main').window?.length,0)
assert(memory.state('main').longTerm)
const settings=store.settings(),selection=captureInference(store,settings).personaGuidance
const model=selection.model.startsWith('api:')?Buffer.from(selection.model.split(':').at(-1)!,'base64url').toString('utf8'):selection.model
assert.equal(model,'deepseek-flash','The fixed price reservation supports the verified Flash model only')
const key=readFileSync(config.credentials.gateway,'utf8').trim()
store.setMeta('role.local-runtime',config.application.agent.runtimeVersion)
const channels=new ApiChannels(metadata,config.application.gateway,{baseURL:config.application.gateway.gatewayURL,apiKey:key,models:[selection.model]})
const availability=new ChannelAvailability(metadata,channels,[selection.model],config.application.availability)
const scheduler=new ModelScheduler(availability)
let dispatched=0
const inference=new CountedInference(scheduler,{...config.application.gateway,apiKey:key},{
  route:model=>channels.route(model),validateRequest:body=>channels.validateRequest(body),
  complete:async(body,signal)=>{
    const request=z.object({model:z.string(),messages:z.array(nativeMessageSchema),max_tokens:z.number().int().positive()}).loose().parse(body)
    const measured=measurePersonaRequest(request.messages,request.model)
    reservePersonaValidation(ledger,randomUUID(),'seed-only-guidance',measured.tokens,request.max_tokens!)
    dispatched++
    return channels.complete(body,signal)
  },
})
const runner=()=>new AgentRunner(metadata,inference,config.application.agent)
const dispatcher=new RoleDispatcher(availability,runner(),runner())
const persona=new PersonaRuntime(store,metadata,dispatcher,conversation=>conversation===target)
const start=Date.now()
let errorCode:string|null=null
try{
  await persona.guide(target,store.messageSequence(target),Date.now())
  assert.equal(dispatched,1)
  const calls=store.db.prepare('SELECT c.id,c.body,u.input,u.output,u.reasoning,u.cache_hit,u.cache_miss FROM calls c JOIN call_usage u ON u.call_id=c.id WHERE c.time>=? ORDER BY c.time').all(start)
  assert.equal(calls.length,1)
  const call=calls[0]!,body=JSON.parse(String(call.body))
  const material=body.request.messages.filter((message:{role:string})=>message.role==='user')
  assert.equal(material.length,1)
  assert.equal(memory.state('main').window?.length,0)
  assert(body.request.messages.every((message:{content:unknown})=>typeof message.content==='string'))
  assert(!JSON.stringify(body.request.messages).includes('"candidates"'))
  assert(!JSON.stringify(body.request.messages).includes('"segments"'))
  const peak=(Number(call.cache_hit)*0.006+Number(call.cache_miss)*0.3+Number(call.output)*1.2)/1000000
  const result={complete:true,callId:call.id,calls:dispatched,input:call.input,output:call.output,reasoning:call.reasoning,
    cacheHit:call.cache_hit,cacheMiss:call.cache_miss,peakUSD:peak,offPeakUSD:peak/2,
    seedOnly:true,windowBlocks:0,guidanceRevision:memory.guidance(target)?.revision,platformMessages:0}
  writeFileSync(join(privateRoot,'result.private.json'),JSON.stringify(result,null,2)+'\n')
  console.log(JSON.stringify(result))
}catch(error){
  errorCode=error instanceof Error&&'code' in error?String(error.code):error instanceof Error?error.name:'UNKNOWN'
  writeFileSync(join(privateRoot,'result.private.json'),JSON.stringify({complete:false,calls:dispatched,errorCode},null,2)+'\n')
  process.exitCode=1
}finally{
  await persona.close();await dispatcher.close();scheduler.close();store.close();ledger.close();await release()
}
