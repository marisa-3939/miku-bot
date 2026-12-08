import { afterEach, expect, it } from 'vitest'
import { Store } from '../../src/store.ts'
import { ContinuityMemory, type ContinuityValue } from '../../src/continuity-memory.ts'

const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
function fixture() {
  const store = new Store(':memory:'); stores.push(store)
  const memory = new ContinuityMemory(store)
  for (const [conversation, platform, kind, peer, namespace] of [
    ['a','qq','private','alice','main'], ['b','other','private','alias','main'],
    ['g','qq','group','group','main'], ['owner','qq','private','master','main'],
    ['debug:x','qq','private','alice','debug:x'],
  ] as const) {
    memory.identities.register({ conversation, platform, kind, peer, namespace, adapter: platform })
    memory.identities.observe(namespace, platform, peer)
    store.append({ id: conversation, conversation, selfId: 'bot', sender: peer, name: peer, time: 1, direction: 'in',
      segments: [{ type: 'text', data: { text: 'Evidence' } }] })
  }
  memory.identities.owner('main','qq','master')
  const person = memory.identities.account('main','qq','alice')!.person
  const value: ContinuityValue = { subject: {kind:'account',platform:'qq',account:'alice'}, kind:'fact', content:'Friday',
    epistemic:'asserted', status:'active', occurredAt:1, sources:[{conversation:'a',message:'a'}], sharing:'source' }
  const create = (overrides: Partial<ContinuityValue> = {}, batch = 'first') => memory.commit('main',batch,[{revision:0,value:{...value,...overrides}}],10)[0]!
  return { store, memory, person, value, create }
}
it('commits atomically, rejects missing sources and leaves no partial revisions', () => {
  const f = fixture()
  expect(() => f.memory.commit('main','bad',[{revision:0,value:f.value},{revision:0,value:{...f.value,sources:[{conversation:'a',message:'missing'}]}}])).toThrow()
  expect(f.memory.watermark('main')).toBe(0)
  expect(() => f.create({sources:[{conversation:'debug:x',message:'debug:x'}]})).toThrow()
  expect(f.memory.watermark('main')).toBe(0)
})
it('deduplicates batches, preserves history and rejects stale concurrent updates', () => {
  const f = fixture(), first = f.create()
  expect(f.create()).toEqual(first)
  const next = f.memory.commit('main','correction',[{id:first.id,revision:first.revision,value:{...f.value,content:'Saturday'}}],20)[0]!
  expect(() => f.memory.commit('main','stale',[{id:first.id,revision:first.revision,value:f.value}],30)).toThrow()
  expect(f.memory.project('a',[f.person],first.revision,30).items[0]?.content).toBe('Friday')
  expect(f.memory.project('a',[f.person],next.revision,30).items[0]?.content).toBe('Saturday')
  expect(() => f.create({content:'different'})).toThrow()
})
it('filters private evidence before projection and shares it only after verified binding', async () => {
  const f = fixture(), item = f.create()
  expect(f.memory.project('g',[f.person],item.revision,20).items).toEqual([])
  expect(f.memory.project('b',[f.person],item.revision,20).items).toEqual([])
  expect(f.memory.project('owner',[f.person],item.revision,20).items).toHaveLength(1)
  const id = await f.memory.identities.request('a','other','alias',async () => 'receipt')
  f.memory.identities.decide('b',id,'accept')
  const linked = f.memory.identities.account('main','other','alias')!.person
  expect(f.memory.project('b',[linked],item.revision,20).items).toHaveLength(1)
  f.memory.identities.unlink('main','qq','alice')
  const detached = f.memory.identities.account('main','qq','alice')!.person
  expect(f.memory.project('a',[detached],item.revision,20).items).toEqual([])
})
it('shared labels disclose neither causes nor platform accounts and mood expires', () => {
  const f = fixture()
  const attitude = f.create({kind:'relationship',sharing:'attitude',content:'cautious'})
  const projection = f.memory.project('g',[f.person],attitude.revision,20)
  expect(projection.items[0]?.content).toBe('cautious')
  expect(JSON.stringify(projection)).not.toContain('alice')
  expect(projection.items[0]).not.toHaveProperty('sources')
  expect(() => f.create({kind:'relationship',sharing:'attitude',content:'private cause'},'bad')).toThrow()
  const mood = f.create({kind:'mood',subject:{kind:'self'},sharing:'mood',content:'low'},'mood')
  expect(f.memory.project('g',[],mood.revision,11).items).toHaveLength(1)
  expect(f.memory.project('g',[],mood.revision,7200010).items).toEqual([])
})
it('keeps current facts and unresolved commitments beyond horizons and retains withdrawal versions', () => {
  const f = fixture(), first = f.create({kind:'commitment'})
  expect(f.memory.project('a',[f.person],first.revision,9e10).items).toHaveLength(1)
  const cancelled = f.memory.commit('main','cancel',[{id:first.id,revision:first.revision,value:{...first.value,status:'cancelled'}}],30)[0]!
  expect(f.memory.project('a',[f.person],cancelled.revision,9e10).items[0]?.status).toBe('cancelled')
  expect(() => f.memory.commit('main','launder',[{id:first.id,revision:cancelled.revision,value:{...first.value,sources:[{conversation:'g',message:'g'}]}}])).toThrow()
})
it('does not lose older memories when a new participant first becomes relevant', () => {
  const f = fixture(), first = f.create()
  expect(f.memory.project('a',[],first.revision,20).items).toEqual([])
  expect(f.memory.project('a',[f.person],first.revision,20).items).toHaveLength(1)
})
it('reports omitted records instead of truncating facts and isolates debug deletion', () => {
  const f = fixture(); f.create({content:'中'.repeat(1000)})
  const projection = f.memory.project('a',[f.person],f.memory.watermark('main'),20,{projectionBytes:1024})
  expect(projection).toMatchObject({items:[],omitted:1})
  expect(() => f.memory.deleteDebugNamespace('main')).toThrow()
  f.memory.deleteDebugNamespace('debug:x')
  expect(f.memory.watermark('main')).toBeGreaterThan(0)
})
