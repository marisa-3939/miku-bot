/** Selector transcripts and plugin drain tests use explicit invocation barriers. */
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { installChatTools } from '../../src/chat-tools.ts'
import { ToolRegistry, toolsFor } from '../../src/tool-registry.ts'
import { ToolTurn } from '../../src/tool-turn.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'
import { ToolBatchOwner, type ControlledTool } from '../../src/tool-batches.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { requestSchema } from '../../src/counted-inference.ts'
import { nativeMessageSchema } from '../../src/window-entries.ts'
const stores: Store[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})
async function fixture(execute: () => Promise<string> = async () => 'result') {
  const store = new Store(':memory:')
  stores.push(store)
  const metadata = new SqliteMetadata(store.db),
    registry = new ToolRegistry(store)
  for (const id of ['alpha', 'beta'])
    registry.register({
      id,
      version: 1,
      name: id,
      summary: `${id} summary`,
      description: `${id} detailed usage`,
      configuration: z.object({}).strict(),
      defaults: {},
      fields: []
    })
  await registry.start()
  const raw: ControlledTool[] = ['alpha', 'beta'].map((name) => ({
    name,
    parameters: z.object({ value: z.string() }).strict(),
    effect: 'read',
    authorize: () => {},
    execute
  }))
  const definitions = registry.admit(raw),
    turn = new ToolTurn(metadata, 'dispatch', definitions, registry)
  const coordinator = new ToolCoordinator(
    metadata,
    new ToolBatchOwner(metadata, 8, 'ordered'),
    'run',
    definitions,
    (calls) => {
      turn.validate(calls)
    }
  )
  return { store, metadata, registry, raw, turn, coordinator, definitions }
}
const call = (id: string, name: string) => ({
  id,
  type: 'function' as const,
  function: { name, arguments: '{"value":"x"}' }
})

it.each([undefined,null,'','  Provider reasoning\n日本語  '])('restores selection reasoning without normalizing it: %s',async reasoning=>{
  const f=await fixture()
  const content=JSON.stringify({is_main_text:false,tools:['alpha']})
  f.turn.response(content,false,reasoning)
  const restored=new ToolTurn(f.metadata,'dispatch',f.definitions,f.registry)
  const message=restored.prepare(f.coordinator).history[0]!
  expect(message.content).toBe(content)
  expect(message.reasoning_content).toBe(reasoning)
  expect(Object.hasOwn(message,'reasoning_content')).toBe(reasoning!==undefined)
  expect(nativeMessageSchema.parse(message)).toEqual(message)
  expect(requestSchema.parse({model:'fixture',messages:[message]}).messages[0]).toEqual(message)
})

it('rejects non-string reasoning in request and restored-history entry points',()=>{
  const message={role:'assistant',content:null,reasoning_content:42}
  expect(()=>requestSchema.parse({model:'fixture',messages:[message]})).toThrow()
  expect(()=>nativeMessageSchema.parse(message)).toThrow()
})

it('reserves parameters and a final reply after a failed request in a three-attempt scene', async () => {
  const f = await fixture()
  const conversation = 'retry-budget-conversation'
  f.store.db.prepare('INSERT INTO memory_contexts VALUES(?,?,?,?,?,?)')
    .run(conversation, 'fixture', 'internal', 'private', 'owner', 'internal')
  const generate = createChatGenerator(f.store, f.metadata, new AttachmentStore(f.store, 'unused-retry-budget-files'), {
    execute: async (run, options) => {
      const lease = run.lease(options)
      const request = await lease.prepare({ model: run.snapshot.model, messages: [] })
      lease.reserve(); lease.record('request', request); lease.record('failed', { code: 'invalid_gateway_response' })
      run.retryChat(options.coordinator!)
      await run.lease(options).prepare({ model: run.snapshot.model, messages: [] })
      expect(f.metadata.read('chat.tool-turn.retry-budget')).toMatchObject({ allowed: [] })
      return JSON.stringify({ is_main_text: true, reply: { brief: 'fixture', messages: ['answer'] } })
    }
  }, 8)
  await generate(conversation, new AbortController().signal, 'retry-budget')
})

it('keeps failed startup unavailable and redacts secret configuration', async () => {
  const f = await fixture()
  f.registry.register({
    id: 'configured', version: 1, name: 'Configured', summary: 'Configured tool', description: 'Configured usage',
    configuration: z.object({ token: z.string(), count: z.number().int().positive() }).strict(),
    defaults: { token: 'private-token', count: 1 },
    fields: [{ key: 'token', label: 'Token', type: 'string', secret: true }],
    activate: async () => { throw new Error('private-token') }
  })
  await f.registry.start()
  expect(f.registry.list().find(tool => tool.id === 'configured')?.state).toBe('failed')
  expect(f.registry.configuration('configured').config).toEqual({ count: 1 })
  expect(JSON.stringify(f.registry.list())).not.toContain('private-token')
  expect(() => f.registry.change('configured', { revision: 0, config: { count: 'invalid' } })).toThrow()
  expect(f.registry.configuration('configured').revision).toBe(0)
  expect(f.registry.admit([{ ...f.raw[0]!, name: 'configured' }])).toEqual([])
  await f.registry.close()
})

it('reserves sufficient requests for parameters and a final reply before allowing tool selection', async () => {
  const f = await fixture()
  const turn = new ToolTurn(f.metadata, 'budget', f.definitions, f.registry, () => 2)
  turn.prepare(f.coordinator)
  expect(() => turn.response('{"is_main_text":false,"tools":["alpha"]}', false)).toThrow('Select only admitted tools')
  expect(turn.response('{"is_main_text":true,"reply":{"messages":["available answer"]}}', false)).toBe(false)
})
it('loads only selected documentation, waits for the complete batch and preserves order on recovery', async () => {
  const f = await fixture()
  expect(f.turn.prepare(f.coordinator).tools).toEqual([])
  expect(f.turn.catalog()).not.toContain('detailed usage')
  expect(f.turn.response('{"is_main_text":false,"tools":["alpha","beta"]}', false)).toBe(true)
  expect(f.turn.prepare(f.coordinator).tools.map((tool) => tool.name)).toEqual(['alpha', 'beta'])
  f.coordinator.accept([call('a', 'alpha'), call('b', 'beta')])
  f.turn.response(null, true)
  expect(() => f.turn.prepare(f.coordinator)).toThrow('PREVIOUS_BATCH_INCOMPLETE')
  expect(await f.coordinator.result('a', 'alpha', { value: 'x' })).toBe('result')
  const restored = new ToolTurn(f.metadata, 'dispatch', f.definitions, f.registry)
  const phase = restored.prepare(f.coordinator)
  expect(phase.tools).toEqual([])
  expect(phase.history.map((message) => message.role)).toEqual(['assistant', 'system', 'assistant', 'tool', 'tool'])
  expect(() => restored.response('{"is_main_text":false,"tools":["alpha"]}', false)).toThrow(
    'Select only admitted tools'
  )
  expect(restored.response('{"reply":{"messages":["ok"]},"is_main_text":true}', false)).toBe(false)
  expect(phase.history).toMatchSnapshot()
})
it('rejects mixed正文, duplicate names, unknown names and calls without selection', async () => {
  const f = await fixture()
  for (const value of [
    '{"is_main_text":false,"tools":["alpha"],"reply":"bad"}',
    '{"is_main_text":false,"tools":["alpha","alpha"]}',
    '{"is_main_text":false,"tools":["unknown"]}'
  ])
    expect(() => f.turn.response(value, false)).toThrow()
  expect(() => f.coordinator.accept([call('a', 'alpha')])).toThrow()
  expect(() => f.turn.response(null, true)).toThrow()
})
it('allows only declared finite result-dependent transitions', async () => {
  const f = await fixture()
  const definitions = f.raw.map((tool) => ({
    ...tool,
    continuations: tool.name === 'alpha' ? [{ tools: ['beta'], maximum: 1, allowed: () => true }] : []
  }))
  const turn = new ToolTurn(f.metadata, 'chain', definitions, f.registry)
  const coordinator = new ToolCoordinator(
    f.metadata,
    new ToolBatchOwner(f.metadata, 8, 'ordered'),
    'chain',
    definitions,
    (calls) => turn.validate(calls)
  )
  turn.response('{"is_main_text":false,"tools":["alpha"]}', false)
  coordinator.accept([call('a', 'alpha')])
  turn.response(null, true)
  await coordinator.result('a', 'alpha', { value: 'x' })
  turn.prepare(coordinator)
  expect(() => turn.response('{"is_main_text":false,"tools":["alpha"]}', false)).toThrow()
  expect(turn.response('{"is_main_text":false,"tools":["beta"]}', false)).toBe(true)
})
it('stops new members while preserving an already started invocation and rejects stale edits', async () => {
  let started!: () => void, finish!: () => void
  const entering = new Promise<void>((resolve) => {
      started = resolve
    }),
    release = new Promise<void>((resolve) => {
      finish = resolve
    })
  let count = 0
  const f = await fixture(async () => {
    count++
    started()
    await release
    return 'committed'
  })
  const wrapped = f.registry.admit([f.raw[0]!, { ...f.raw[0]!, name: 'beta' }])
  const owner = new ToolBatchOwner(f.metadata, 8, 'ordered')
  const result = owner.execute('drain', [call('a', 'alpha'), call('b', 'alpha')], wrapped)
  await entering
  f.registry.change('alpha', { revision: 0, enabled: false })
  expect(() => f.registry.change('alpha', { revision: 0, enabled: true })).toThrow('Reload tool settings')
  expect(f.registry.list().find((row) => row.id === 'alpha')?.state).toBe('stopping')
  finish()
  expect((await result).map((row) => row.status)).toEqual(['success', 'denied'])
  expect(count).toBe(1)
  await f.registry.close()
})

it('composes built-in tools alongside an already registered application plugin', async () => {
  const f = await fixture(), registry = toolsFor(f.store)
  registry.register({ id: 'extension', version: 1, name: 'Extension', summary: 'Extension tool', description: 'Extension usage', configuration: z.object({}).strict(), defaults: {}, fields: [] })
  await installChatTools(f.store)
  expect(registry.list()).toHaveLength(7)
  await installChatTools(f.store)
  expect(registry.list().every(tool => tool.state === 'running')).toBe(true)
  await registry.close()
})
