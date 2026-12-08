import { GatewayFailure } from '../../src/scheduler.ts'
/** Controller composition tests retain real SQLite, window, tool and reply ownership with only inference replaced. */
import { expect, it } from 'vitest'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import type { RoleDispatcher } from '../../src/role-dispatcher.ts'
import { companionOwner, companionBot, internalConversation } from '../../src/companion.ts'
import { EventMemory } from '../../src/event-memory.ts'

function fixture() {
  const store = new Store(':memory:')
  store.saveSettings({ ...store.settings(), enabled: true, chatRequestBudget: 5, chatRetry: { offsetsMs: [1,2,3] } })
  store.db.prepare('INSERT INTO companion_conversations VALUES(?,?,?,?,?,?,?)').run(internalConversation, 'internal',
    JSON.stringify({ participants: [{ id: companionOwner, external: [] }, { id: companionBot, external: [] }] }), 'main', 'Miku', 1, 'active')
  store.append({ id: 'incoming', conversation: internalConversation, sender: companionOwner, selfId: companionBot, name: 'Owner',
    direction: 'in', time: 1000, segments: [{ type: 'text', data: { text: '京都旅行后来怎么样了？' } }] })
  return store
}

it('runs zero/one/two-search replies with a fixed input cutoff and staged thaw actions', async () => {
  for (const count of [0,1,2]) {
    const store = fixture(), metadata = new SqliteMetadata(store.db)
    let memory!: MemoryRuntime
    const runtime: Pick<RoleDispatcher, 'execute'> = { execute: async (_run, options) => {
      const base = await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })
      expect(JSON.stringify(base.messages)).toContain('京都旅行后来怎么样了')
      for (let index = 0; index < count; index++) {
        const args = { query: '京都' }, id = `memory-call-${index}`
        if (index === 0) options.classifyResponse?.(JSON.stringify({ is_main_text: false, tools: ['search_memory'] }), false)
        await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })
        options.coordinator!.accept([{ id, type: 'function', function: { name: 'search_memory', arguments: JSON.stringify(args) } }])
        await options.coordinator!.result(id, 'search_memory', args)
        options.classifyResponse?.(null, true)
        if (index === 0) store.append({ id: 'later', conversation: internalConversation, sender: companionOwner, selfId: companionBot,
          direction: 'in', time: 2000, name: 'Owner', segments: [{ type: 'text', data: { text: '下一轮才处理的来讯' } }] })
        const continued = await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })
        expect(JSON.stringify(continued.messages)).not.toContain('下一轮才处理的来讯')
        if (index === 1) {
          expect(continued.tools).toEqual([])
          expect(() => options.coordinator!.accept([{ id: 'extra', type: 'function', function: { name: 'search_memory', arguments: JSON.stringify(args) } }])).toThrow('Native calls must belong')
        }
      }
      return JSON.stringify({ is_main_text: true, reply: { version: 'miku-memory-v1', reply: { brief: '后续', messages: ['后来已经订好了旅馆。'] }, memoryActions: { thaw: count ? ['kyoto'] : [] } } })
    } }
    try {
      memory = new MemoryRuntime(store, metadata, runtime, () => true); memory.syncContexts()
      store.transaction(() => memory.events.save({ id: 'kyoto', namespace: 'main', conversation: internalConversation,
        title: '京都旅行', tags: ['京都'], actualFeelings: '', reflectionFeelings: '', facts: '订好了旅馆', occurredAt: '2026-10-27', heat: 0, status: 'frozen', revision: 1,
        sources: [{ message: 'incoming', seq: 1, platform: 'internal', account: companionOwner, time: 1000 }],
        createdAt: 1, updatedAt: 1, task: 'fixture', mergedInto: null }, 'fixture'))
      const generate = createChatGenerator(store, metadata, new AttachmentStore(store, 'unused-memory-fixture'), runtime, 8, () => true, memory,
        { search: async () => [] })
      expect(await generate(internalConversation, new AbortController().signal, `dispatch-${count}`)).toEqual(['后来已经订好了旅馆。'])
      expect(store.db.prepare('SELECT count(*) n FROM memory_searches').get()?.n).toBe(count)
      expect(memory.events.get('kyoto').status).toBe('frozen')
      store.transaction(() => memory.events.delivered(`dispatch-${count}`))
      expect(memory.events.get('kyoto').heat).toBe(count ? 2 : 0)
    } finally { memory?.close(); store.close() }
  }
})

it('extracts five-day quiet-tail events once without opening Chat middle memory', async () => {
  const store = fixture(), metadata = new SqliteMetadata(store.db), calls: string[] = []
  const runtime = new MemoryRuntime(store, metadata, { execute: async (_run, options) => {
    const prepared = await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })
    const instruction = JSON.stringify(prepared.messages.at(-1))
    calls.push(instruction.includes('记忆总结模式') ? 'extract' : 'middle')
    return instruction.includes('记忆总结模式') ? JSON.stringify({ create: [{ title: '旅行话题', tags: ['京都'],
      actualFeelings: '', reflectionFeelings: '', facts: '主人询问京都旅行后续。', occurredAt: '2026-10-27', heat: 2, messages: ['incoming'] }], update: [], withdraw: [] })
      : JSON.stringify({ text: '主人询问京都旅行后续。' })
  } }, () => true)
  try {
    runtime.syncContexts()
    const now = Date.now() + 6 * 86400000
    await runtime.tick(now)
    expect(calls).toEqual(['extract'])
    expect(new EventMemory(store).list('main')).toHaveLength(1)
    expect(store.db.prepare('SELECT count(*) n FROM tasks').get()?.n).toBe(0)
    expect(store.db.prepare('SELECT body FROM chat_memory').get()).toBeUndefined()
    await runtime.tick(now)
    expect(calls).toHaveLength(1)
  } finally { runtime.close(); store.close() }
})

it('seals exhausted extraction with all four attempts and permits an explicit retry', async () => {
  const store = fixture(), metadata = new SqliteMetadata(store.db)
  let calls = 0, succeeding = false
  const runtime = new MemoryRuntime(store, metadata, { execute: async () => {
    calls++
    if (!succeeding) throw new GatewayFailure('gateway_http_error',undefined,503)
    return JSON.stringify({ create: [], update: [], withdraw: [] })
  } }, () => true)
  try {
    runtime.syncContexts()
    const input = { id: 'window', conversation: internalConversation, epoch: 0, from: 1, through: 1,
      memory: { history: null, recent: [], gaps: [] }, messages: [{ role: 'user' as const, content: '京都旅行' }] }
    await runtime.refresh(input)
    expect(calls).toBe(4)
    const task = store.db.prepare("SELECT id,state,body FROM memory_tasks WHERE kind='extract'").get()!
    expect(task.state).toBe('archived')
    expect(JSON.parse(String(task.body))).toMatchObject({ rows: [{ seq: 1 }], attempt: 0 })
    succeeding = true; runtime.retry(String(task.id))
    await runtime.refresh(input)
    expect(calls).toBe(5)
    expect(store.db.prepare('SELECT state FROM memory_tasks WHERE id=?').get(String(task.id))?.state).toBe('completed')
  } finally { runtime.close(); store.close() }
})


it('feeds format failures back and commits only the corrected complete event', async () => {
  const store = fixture(), metadata = new SqliteMetadata(store.db)
  let calls = 0
  const runtime = new MemoryRuntime(store, metadata, { execute: async (_run, options) => {
    const prepared = await _run.lease(options).prepare({ model: store.settings().chatInference.chat.model, messages: [] })
    calls++
    if (calls === 1) return JSON.stringify({ create: [] })
    expect(JSON.stringify(prepared.messages)).toContain('Previous output failed validation')
    expect(JSON.stringify(prepared.messages)).toContain('withdraw')
    return JSON.stringify({ create: [], update: [], withdraw: [] })
  } }, () => true)
  try {
    runtime.syncContexts()
    await runtime.refresh({ id:'repair', conversation:internalConversation, epoch:0, from:1, through:1,
      memory:{history:null,recent:[],gaps:[]}, messages:[{role:'user',content:'京都旅行'}] })
    expect(calls).toBe(2)
    expect(store.db.prepare("SELECT state FROM memory_tasks WHERE kind='extract'").get()?.state).toBe('completed')
    expect(store.db.prepare('SELECT count(*) n FROM memory_events').get()?.n).toBe(0)
  } finally { runtime.close(); store.close() }
})

it('retains an exhausted gap while processing later history and closes it after recovery', async () => {
  const store = fixture(), metadata = new SqliteMetadata(store.db)
  let fail = true
  const runtime = new MemoryRuntime(store, metadata, { execute: async () => {
    if (fail) return '{}'
    return JSON.stringify({create:[],update:[],withdraw:[]})
  } }, () => true)
  const input = {id:'gap',conversation:internalConversation,epoch:0,from:1,through:1,
    memory:{history:null,recent:[],gaps:[]},messages:[{role:'user' as const,content:'京都旅行'}]}
  try {
    runtime.syncContexts(); await runtime.refresh(input)
    const task = String(store.db.prepare("SELECT id FROM memory_tasks WHERE kind='extract'").get()!.id)
    expect(store.db.prepare('SELECT scheduled_seq FROM memory_progress').get()?.scheduled_seq).toBe(1)
    expect(store.db.prepare('SELECT recovered_at FROM memory_gaps').get()?.recovered_at).toBeNull()
    store.append({id:'next',conversation:internalConversation,selfId:companionBot,sender:companionOwner,name:'Owner',time:2000,direction:'in',segments:[]})
    fail = false
    await runtime.refresh({...input,id:'later',from:2,through:2})
    expect(store.db.prepare('SELECT through_seq FROM memory_cursors').get()?.through_seq).toBe(2)
    const newer = store.db.prepare('SELECT last_task FROM memory_cursors').get()?.last_task
    runtime.retry(task); await runtime.tick(2000)
    expect(store.db.prepare('SELECT recovered_at FROM memory_gaps').get()?.recovered_at).not.toBeNull()
    expect(store.db.prepare('SELECT last_task FROM memory_cursors').get()?.last_task).toBe(newer)
    expect(store.db.prepare('SELECT through_seq FROM memory_cursors').get()?.through_seq).toBe(2)
  } finally { runtime.close();store.close() }
})

it('rejects a settled extraction when access is revoked before commit', async()=>{
  const store=fixture(),metadata=new SqliteMetadata(store.db)
  let allowed=true
  const runtime=new MemoryRuntime(store,metadata,{execute:async()=>{
    allowed=false
    return JSON.stringify({create:[{title:'旅行',tags:['京都'],facts:'主人问京都旅行',actualFeelings:'',reflectionFeelings:'',occurredAt:'不详',heat:2,messages:['incoming']}],update:[],withdraw:[]})
  }},()=>allowed)
  try{
    runtime.syncContexts()
    await runtime.refresh({id:'revoked',conversation:internalConversation,epoch:0,from:1,through:1,memory:{history:null,recent:[],gaps:[]},messages:[{role:'user',content:'京都'}]})
    expect(store.db.prepare('SELECT count(*) n FROM memory_events').get()?.n).toBe(0)
    expect(store.db.prepare('SELECT through_seq FROM memory_cursors').get()?.through_seq).toBe(0)
  }finally{runtime.close();store.close()}
})
