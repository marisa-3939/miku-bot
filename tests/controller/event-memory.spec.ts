/** Episodic memory tests exercise source access, bounded retrieval and durable task commits. */
import { describe, it, expect } from 'vitest'
import { Store, type ConversationMessage } from '../../src/store.ts'
import { EventMemory, eventSchema, type MemoryEvent } from '../../src/event-memory.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { settingsSchema } from '../../src/config.ts'

function setup() {
  const store = new Store(':memory:')
  store.saveSettings(settingsSchema.parse({ enabled: true, eventMemory: { minimumChanges: 1 } }))
  const events = new EventMemory(store), identities = events.identities
  for (const [conversation, platform, peer, kind, namespace] of [
    ['owner','internal','me','private','main'], ['a','qq','100','private','main'],
    ['a2','other','200','private','main'], ['b','qq','300','private','main'],
    ['group','qq','400','group','main'], ['debug','internal','me','private','debug:debug'],
  ] as const) {
    identities.register({ conversation, namespace, platform, peer, kind, adapter: platform })
    identities.observe(namespace, platform, peer)
  }
  identities.owner('main', 'internal', 'me'); identities.owner('debug:debug', 'internal', 'me')
  return { store, events, identities }
}
function event(events: EventMemory, id: string, conversation: string, heat = 3, status: MemoryEvent['status'] = 'active') {
  const context = events.identities.context(conversation)
  const value: MemoryEvent = { id, namespace: context.namespace, conversation, revision: 1, title: `京都旅行 ${id}`,
    tags: ['京都', '旅行', id], actualFeelings: '', reflectionFeelings: '', facts: `${id} 预订京都旅馆`, occurredAt: '2026-10-27', heat, status,
    sources: [{ message: `source-${id}`, seq: 1, platform: context.platform, account: context.peer, time: 1000 }],
    createdAt: 1000, updatedAt: 1000, task: 'fixture', mergedInto: null }
  events.store.transaction(() => events.save(value, 'fixture'))
  return value
}

describe('episodic permissions and identities', () => {
  it('filters before top-k and never lets an owner group query read private sources', async () => {
    const { store, events, identities } = setup()
    try {
      event(events, 'owner-secret', 'owner'); event(events, 'a-secret', 'a'); event(events, 'b-secret', 'b'); event(events, 'shared', 'group'); event(events, 'debug-secret', 'debug')
      expect(events.candidates('owner', { query: '京都' }).map(item => item.id).sort()).toEqual(['owner-secret','a-secret','b-secret','shared'].sort())
      expect(events.candidates('a', { query: '京都' }).map(item => item.id)).toEqual(['a-secret'])
      identities.owner('main', 'qq', '400')
      expect(identities.scene('group')).toBe('group')
      expect(events.candidates('group', { query: '京都' }).map(item => item.id)).toEqual(['shared'])
      expect(events.candidates('debug', { query: '京都' }).map(item => item.id)).toEqual(['debug-secret'])
      const result = await events.search('one', 'a', { query: '京都' })
      expect(result).toMatchObject({ step: 1, remaining: 0, results: [{ id: 'a-secret' }] })
      await expect(events.search('one', 'a', { query: '京都' })).rejects.toMatchObject({ code: 'MEMORY_SEARCH_LIMIT' })
    } finally { store.close() }
  })
  it('requires the original account confirmation and removes shared access on unlink', async () => {
    const { store, events, identities } = setup()
    try {
      event(events, 'other-platform', 'a2')
      const notices: string[] = []
      const id = await identities.request('a', 'other', '200', async (_p, _a, text) => { notices.push(text); return 'notice' }, 1000)
      expect(notices[0]).toContain('qq 平台账号 100')
      expect(() => identities.decide('b', id, 'accept', 2000)).toThrow()
      expect(events.candidates('a', { query: '京都' })).toEqual([])
      identities.decide('a2', id, 'accept', 2000)
      expect(events.candidates('a', { query: '京都' }).map(item => item.id)).toEqual(['other-platform'])
      identities.unlink('main', 'other', '200')
      expect(events.candidates('a', { query: '京都' })).toEqual([])
      await expect(identities.request('a', 'internal', 'me', async () => 'bad')).rejects.toMatchObject({ code: 'IDENTITY_ACCOUNT_DENIED' })
    } finally { store.close() }
  })
  it('keeps an uncertain notification sealed and rejects ambiguous or expired consent', async () => {
    const { store, identities } = setup()
    try {
      await expect(identities.request('a', 'other', '200', async () => { throw new Error('lost ack') }, 1000)).rejects.toMatchObject({ code: 'IDENTITY_SEND_UNKNOWN' })
      expect(store.db.prepare('SELECT state FROM memory_bindings').get()?.state).toBe('unknown')
      expect(() => identities.decide('a2', undefined, 'accept', 2000)).toThrow()
      const id = await identities.request('b', 'other', '200', async () => 'notice', 1000)
      expect(() => identities.decide('a2', id, 'accept', 1000 + 86400001)).toThrow()
    } finally { store.close() }
  })
})

describe('search stages and mutations', () => {
  it('excludes ABC from the semantic stage, rechecks IDs and thaws only after delivery', async () => {
    const { store, events } = setup()
    try {
      for (const id of ['A','B','C']) event(events, id, 'owner', 0, 'frozen')
      for (const id of ['D','E','F']) { const value = event(events, id, 'owner'); events.edit(id, value.revision, { title: id, actualFeelings: '', reflectionFeelings: '', facts: `另一个事件 ${id}`, tags: [id] }) }
      const first = await events.search('reply', 'owner', { query: '京都' })
      expect(first).toMatchObject({ step: 1, remaining: 1, results: [{ id: 'A' },{ id: 'B' },{ id: 'C' }] })
      const second = await events.search('reply', 'owner', { query: '旅行经历' }, { search: async (_query, candidates, exclude) => {
        expect(exclude).toEqual(['A','B','C']); expect(candidates).toHaveLength(6)
        return [{ id: 'A', revision: 1 },{ id: 'D', revision: 2 },{ id: 'E', revision: 2 },{ id: 'F', revision: 2 },{ id: 'malicious', revision: 1 }]
      } })
      expect(second).toMatchObject({ step: 2, remaining: 0, results: [{ id: 'D' },{ id: 'E' },{ id: 'F' }] })
      expect(events.get('A').status).toBe('frozen')
      expect(() => events.stageThaws('reply', 'owner', ['unseen'])).toThrow()
      events.stageThaws('reply', 'owner', ['A'])
      store.transaction(() => events.delivered('reply'))
      expect(events.get('A')).toMatchObject({ heat: 2, status: 'active', revision: 2 })
      store.transaction(() => events.delivered('reply'))
      expect(events.get('A').revision).toBe(2)
      await expect(events.search('reply', 'owner', { query: 'again' })).rejects.toMatchObject({ code: 'MEMORY_SEARCH_LIMIT' })
    } finally { store.close() }
  })
  it('reports unavailable vectors without manufacturing an empty successful search', async () => {
    const { store, events } = setup()
    try {
      await events.search('reply', 'owner', { query: '京都' })
      expect(await events.search('reply', 'owner', { query: '京都' })).toMatchObject({ error: 'VECTOR_UNAVAILABLE', remaining: 0 })
    } finally { store.close() }
  })
  it('rejects outside-window sources and stale revisions atomically', () => {
    const { store, events } = setup()
    try {
      const old = event(events, 'old', 'owner')
      const message: ConversationMessage = { id: 'm1', conversation: 'owner', selfId: 'bot', sender: 'me', name: 'owner', time: 1000, direction: 'in', segments: [] }
      const draft = { title: '新事件', tags: ['京都'], actualFeelings: '', reflectionFeelings: '', facts: '订好旅馆', occurredAt: '2026-10-27', heat: 4, messages: ['outside'] }
      expect(() => events.extract('task', 'owner', { create: [draft], update: [], withdraw: [] }, [{ seq: 1, message }], [], 1)).toThrow()
      events.edit(old.id, 1, { actualFeelings: '', reflectionFeelings: '', facts: '人工修正' })
      expect(() => events.extract('task', 'owner', { create: [], update: [{ id: old.id, revision: 1, event: { ...draft, messages: ['m1'] } }], withdraw: [] }, [{ seq: 1, message }], [old], 1)).toThrow()
      expect(events.get(old.id).facts).toBe('人工修正')
    } finally { store.close() }
  })
  it('clears an isolated debug library while retaining formal memory and index tombstones', () => {
    const { store, events } = setup()
    try {
      event(events, 'formal', 'owner'); event(events, 'temporary', 'debug')
      store.clearContext('debug')
      expect(events.get('formal').id).toBe('formal')
      expect(() => events.get('temporary')).toThrow()
      expect(store.db.prepare('SELECT operation FROM memory_index WHERE event=?').get('temporary')?.operation).toBe('delete')
      expect(store.db.prepare('SELECT event FROM memory_revisions WHERE event=?').get('temporary')).toBeUndefined()
    } finally { store.close() }
  })
})

describe('event lifecycle', () => {
  it('cools untouched events, holds hits at two, and never cools twice after a restart-like tick', async () => {
    const { store, events } = setup()
    try {
      event(events, 'old', 'owner', 2); event(events, 'new', 'owner', 6); event(events, 'unrelated', 'owner', 1)
      store.db.prepare('INSERT INTO memory_cycles VALUES(?,0,0)').run('main')
      const runtime = new MemoryRuntime(store, new SqliteMetadata(store.db), { execute: async () => JSON.stringify({
        links: [{ a: 'old', b: 'new', kind: 'followup', evidence: ['new'] }], merges: [],
      }) }, () => true)
      await runtime.consolidate('main', 1000)
      expect(events.get('old').heat).toBe(2)
      expect(events.get('new').heat).toBe(5)
      expect(events.get('unrelated')).toMatchObject({ heat: 0, status: 'frozen' })
      const revision = events.get('new').revision
      await runtime.consolidate('main', 1000)
      expect(events.get('new').revision).toBe(revision)
      runtime.close()
    } finally { store.close() }
  })
  it('waits for low activity and preserves all heat when consolidation output is invalid', async () => {
    const { store, events } = setup()
    try {
      event(events, 'old', 'owner', 3)
      store.saveSettings({ ...store.settings(), eventMemory: { ...store.settings().eventMemory, minimumChanges: 5 } })
      store.db.prepare('INSERT INTO memory_cycles VALUES(?,0,0)').run('main')
      const runtime = new MemoryRuntime(store, new SqliteMetadata(store.db), { execute: async () => JSON.stringify({ links: [], merges: [] }) }, () => true)
      await runtime.consolidate('main', 1000)
      expect(events.get('old').heat).toBe(3)
      expect(Number(store.db.prepare('SELECT through_change FROM memory_cycles').get()?.through_change)).toBe(0)
      runtime.close()
    } finally { store.close() }
  })
  it('extracts a frozen window once and records the model-visible event instructions', async () => {
    const { store, events } = setup()
    try {
      const message: ConversationMessage = { id: 'm1', conversation: 'owner', selfId: 'bot', sender: 'me', name: '主人',
        time: 1793062800000, direction: 'in', segments: [{ type: 'text', data: { text: '今天订好了京都的旅馆' } }] }
      store.append(message)
      const inputs: unknown[] = []
      const runtime = new MemoryRuntime(store, new SqliteMetadata(store.db), { execute: async (_run, options) => {
        const prepared = await options.prepare!({ model: store.settings().chatInference.chat.model, messages: [] })
        inputs.push(prepared.messages)
        return JSON.stringify({ create: [{ title: '订好京都旅馆', tags: ['京都','旅馆'], actualFeelings: '', reflectionFeelings: '', facts: '主人说已经订好京都旅馆。', occurredAt: '2026-10-27', heat: 3, messages: ['m1'] }], update: [], withdraw: [] })
      } }, () => true)
      const refresh = { id: 'window', conversation: 'owner', epoch: 0, from: 1, through: 1,
        memory: { history: null, recent: [], gaps: [] }, messages: [{ role: 'user' as const, content: '今天订好了京都的旅馆' }] }
      await runtime.refresh(refresh); await runtime.refresh(refresh)
      expect(events.list('main')).toHaveLength(1)
      expect(inputs).toMatchSnapshot()
      expect(store.db.prepare("SELECT state FROM memory_tasks WHERE kind='extract'").get()?.state).toBe('completed')
      runtime.close()
    } finally { store.close() }
  })
})

it('reads immutable legacy revisions and indexes all three fields without heating reflections', async () => {
  const {store,events}=setup()
  try {
    const saved=event(events,'emotions','owner',3)
    const {facts,actualFeelings:_actual,reflectionFeelings:_reflection,...rest}=saved
    const legacy=JSON.stringify({...rest,body:facts})
    expect(eventSchema.parse(JSON.parse(legacy))).toMatchObject({facts,actualFeelings:'',reflectionFeelings:'',migratedFromLegacy:true})
    const change=store.db.prepare('SELECT change_seq FROM memory_events WHERE id=?').get(saved.id)?.change_seq
    events.edit(saved.id,1,{reflectionFeelings:'回顾时感到安心'})
    expect(store.db.prepare('SELECT change_seq FROM memory_events WHERE id=?').get(saved.id)?.change_seq).toBe(change)
    expect(events.get(saved.id).heat).toBe(3)
    expect((await events.search('emotion-search','owner',{query:'安心'}))).toMatchObject({results:[{id:saved.id}]})
    expect(events.list('main',0,undefined,'安心')).toHaveLength(1)
  } finally {store.close()}
})
