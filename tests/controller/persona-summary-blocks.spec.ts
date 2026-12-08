import { afterEach, expect, it } from 'vitest'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { PersonaMemory, submitPersonaSummary, type SummarySubmission } from '../../src/persona-memory.ts'
import { PersonaRuntime } from '../../src/persona-runtime.ts'
import { activatePersonaSummaries } from '../../src/persona-cutover.ts'
import { reservePersonaValidation } from '../../src/persona-validation.ts'
import { personaTokens } from '../../src/persona-tokens.ts'
import type { NativeMessage } from '../../src/conversation-context.ts'

const closers: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close() })
function setup(custom?: (kind: string) => string) {
  const store = new Store(':memory:')
  store.saveSettings({ ...store.settings(), enabled: true, personaMemory: { ...store.settings().personaMemory, enabled: true } })
  const memory = new PersonaMemory(store), calls: { kind: string; messages: NativeMessage[] }[] = []
  for (const [conversation, kind, peer] of [['owner','private','master'],['a','private','alice'],['g','group','group']] as const) {
    memory.identities.register({ conversation, namespace:'main', platform:'qq', kind, peer, adapter:'qq' })
    memory.identities.observe('main','qq',peer)
  }
  memory.identities.owner('main','qq','master')
  let counter=0
  function source(facts='A source summary', subjective='', conversation='a', ownerOnly=false) {
    const id=`m${++counter}`, time=1000+counter
    store.append({ id,conversation,selfId:'bot',sender:conversation==='g'?'alice':'alice',name:'Alice',time,direction:'in',
      segments:[{type:'text',data:{text:'RAW_RECEIPT_MUST_STAY_LOCAL'}}] })
    const candidate={channel:'facts' as const,value:{subject:{kind:'self' as const},kind:'episode' as const,content:facts,
      epistemic:'asserted' as const,status:'active' as const,occurredAt:time,sources:[{conversation,message:id}],sharing:'source' as const}}
    const submission=submitPersonaSummary(store,{conversation,kind:'short',origin:id,revision:1,from:store.messageSequence(conversation),
      through:store.messageSequence(conversation),text:JSON.stringify({facts,subjective}),sources:candidate.value.sources,ownerOnly,candidates:facts?[candidate]:[]},time)!
    return memory.submission(submission)
  }
  const runtime = new PersonaRuntime(store,new SqliteMetadata(store.db),{execute:async()=>{throw new Error('Unexpected provider')}},()=>true,
    async(kind,messages)=>{
      calls.push({kind,messages})
      if(custom)return custom(kind)
      if(kind==='guidance')return '{"subjective":"Respect current boundaries."}'
      if(kind==='short')return '{"facts":"A concise new observation.","subjective":"Miku feels calm."}'
      if(kind==='compact')return 'Retain corrected plans and the current relationship.'
      const refs=messages.flatMap(message=>{const id=/^\[(b[0-9a-z]+)/.exec(String(message.content))?.[1]
        if(!id)return [];const block=memory.blocks().get(id)
        if(!block.submission)return [];const s=memory.submission(block.submission)
        if(store.db.prepare('SELECT state FROM persona_submissions WHERE id=?').get(s.id)?.state!=='pending')return []
        return s.candidates.map((candidate,index)=>({ref:`${id}.${index}`,status:candidate.value.status}))})
      return JSON.stringify({take:refs})
    })
  closers.push(async()=>{await runtime.close();store.close()})
  return {store,memory,runtime,calls,source}
}

it('cuts over to one administrator long block and permits guidance before any new summary',async()=>{
  const f=setup(), old=f.source('Private experience','Miku felt relieved')
  const state=f.memory.state('main');state.journal=[{role:'user',content:JSON.stringify(old)}];f.memory.saveState('main',state,0)
  const seed=activatePersonaSummaries(f.store,'main',[{facts:'A remembered boundary.',subjective:'I value mutual respect.',submissions:[old.id]}],1,2000)!
  f.runtime.bootstrap(2000)
  await f.runtime.guide('owner',f.store.messageSequence('owner'),2001)
  expect(f.memory.state('main').window).toEqual([])
  expect(f.memory.state('main').longTerm).toBe(seed)
  const request=f.calls[0]!.messages
  expect(request.filter(message=>message.role==='user')).toHaveLength(1)
  expect(JSON.stringify(request)).toContain('A remembered boundary.')
  for(const secret of ['RAW_RECEIPT','Private experience',old.id,'"candidates"','"sources"'])expect(JSON.stringify(request)).not.toContain(secret)
  expect(f.memory.blocks().resolve('owner',seed).map(source=>source.id)).toEqual([old.id])
  expect(()=>f.memory.blocks().resolve('g',seed)).toThrow()
})

it('accepts a new pair after the cutover and sends only compact, stable summary references',async()=>{
  const f=setup();activatePersonaSummaries(f.store,'main',[],0,1000);f.runtime.bootstrap(1000)
  const s=f.source('A new plan','Miku is hopeful')
  await f.runtime.integrate('main',[s],2000)
  const id=f.memory.state('main').window![0]!, first=f.memory.blocks().message(id)
  expect(first?.role).toBe('user');expect(String(first?.content)).toContain('A new plan')
  expect(f.memory.blocks().message(id)).toEqual(first)
  expect(f.memory.blocks().resolve('a',id)[0]!.sources).toEqual(s.sources)
  const wire=JSON.stringify(f.calls[0]!.messages)
  for(const secret of [s.id,'RAW_RECEIPT','"candidates"','"segments"','"sources"'])expect(wire).not.toContain(secret)
  expect(wire).toContain('Miku is hopeful')
})

it('keeps arrivals between runtime construction and first bootstrap in the new layout',()=>{
  const f=setup(),source=f.source('Arrived after controller construction')
  f.runtime.bootstrap(2000)
  expect(f.runtime.scan('a','short',2000)).toMatchObject({pending:[],due:null})
  expect(f.memory.pending('main',16).map(item=>item.id)).toContain(source.id)
})

it('filters individual seed sections before a group guidance request',async()=>{
  const f=setup(), privateSource=f.source('PRIVATE_CAUSE','', 'a'), groupSource=f.source('Group project','', 'g')
  activatePersonaSummaries(f.store,'main',[{facts:'PRIVATE_CAUSE',subjective:'',submissions:[privateSource.id]},
    {facts:'Group project',subjective:'',submissions:[groupSource.id]}],0,2000)
  await f.runtime.guide('g',0,2001)
  expect(JSON.stringify(f.calls[0]!.messages)).toContain('Group project')
  expect(JSON.stringify(f.calls[0]!.messages)).not.toContain('PRIVATE_CAUSE')
})

it('consolidates the fifth middle block atomically with lineage and visible token limits',async()=>{
  const f=setup();activatePersonaSummaries(f.store,'main',[],0,1000)
  f.store.saveSettings({...f.store.settings(),personaMemory:{...f.store.settings().personaMemory,retainedMessages:2,refreshAtMessages:3}})
  const originals:SummarySubmission[]=[]
  for(let generation=0;generation<5;generation++){
    const state=f.memory.state('main'),ids=[...(state.window??[])]
    f.store.transaction(()=>{
      while(ids.length<4){const s=f.source(`Experience ${generation}-${ids.length}`);originals.push(s)
        ids.push(f.memory.blocks().fromSubmission(s,2000)!.id)
        f.store.db.prepare("UPDATE persona_submissions SET state='consumed' WHERE id=?").run(s.id)}
      state.window=ids;f.memory.saveState('main',state,state.revision)
    })
    await f.runtime.compact('main','a')
  }
  const state=f.memory.state('main')
  expect(state.window).toHaveLength(2);expect(state.middle).toHaveLength(1);expect(state.longTerm).toBeTruthy()
  expect(personaTokens(f.memory.blocks().text(f.memory.blocks().get(state.longTerm!).sections))).toBeLessThanOrEqual(1024)
  expect(personaTokens(f.memory.blocks().text(f.memory.blocks().get(state.middle![0]!).sections))).toBeLessThanOrEqual(512)
  const evidence=f.memory.blocks().resolve('a',state.longTerm!)
  expect(evidence.length).toBeGreaterThan(4);expect(evidence.every(source=>originals.some(s=>s.id===source.id))).toBe(true)
  expect(JSON.stringify(f.calls)).not.toContain('RAW_RECEIPT')
},15000)

it('enforces the input cap before a test or provider dispatch',async()=>{
  const f=setup();activatePersonaSummaries(f.store,'main',[],0,1000);f.runtime.bootstrap(1000)
  f.store.saveSettings({...f.store.settings(),personaMemory:{...f.store.settings().personaMemory,inputTokens:1024}})
  await expect(f.runtime.integrate('main',[f.source('Large material '.repeat(100))],2000)).rejects.toThrow('bounded allowance')
  expect(f.calls).toHaveLength(0)
})

it('shares the three-call and peak-price reservation across invocations',()=>{
  const store=new Store(':memory:')
  try{
    for(let n=0;n<3;n++)reservePersonaValidation(store,`c${n}`,'test',1000,1024)
    expect(()=>reservePersonaValidation(store,'c4','test',1,1)).toThrow('exhausted')
    expect(store.db.prepare('SELECT used FROM persona_bounded_budgets').get()!.used).toBe(3)
  }finally{store.close()}
  const expensive=new Store(':memory:')
  try{
    expect(()=>reservePersonaValidation(expensive,'too-expensive','test',200000,4096)).toThrow('exhausted')
    expect(expensive.db.prepare('SELECT count(*) n FROM persona_bounded_calls').get()!.n).toBe(0)
  }finally{expensive.close()}
})


it('reserves the final 24k repair allowance against the existing monetary ceiling',()=>{
  const store=new Store(':memory:')
  try{
    reservePersonaValidation(store,'original','test',1000,16384)
    expect(()=>reservePersonaValidation(store,'repair','test',1000,24576)).not.toThrow()
    expect(()=>reservePersonaValidation(store,'again','test',1000,24576)).toThrow('exhausted')
    expect(store.db.prepare('SELECT used FROM persona_bounded_budgets').get()!.used).toBe(2)
  }finally{store.close()}
})
