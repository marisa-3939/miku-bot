import { expect, it } from 'vitest'
import { z } from 'zod'
import { ToolBatchOwner, type ControlledTool } from '../../src/tool-batches.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'

function setup(definitions: ControlledTool[]) {
  const values = new Map<string, unknown>()
  const store = { read: (key: string) => values.has(key) ? structuredClone(values.get(key)) : null,
    write: (key: string, value: unknown) => { values.set(key, structuredClone(value)) } }
  const owner = new ToolBatchOwner(store, 8)
  return { owner, store, coordinator: new ToolCoordinator(store, owner, 'approved-run', definitions) }
}
const call = (id: string, value: number) => ({ id, type: 'function', function: { name: 'read_files', arguments: JSON.stringify({ value }) } })

it('returns no early result or inference admission while another member is still running', async () => {
  let release: () => void = () => { throw new Error('Slow tool not running') }
  const running: number[] = []
  const definitions: ControlledTool[] = [{ name: 'read_files', parameters: z.object({ value: z.number() }).strict(), effect: 'read',
    authorize: () => {}, execute: async value => {
      const parsed = z.object({ value: z.number() }).parse(value)
      running.push(parsed.value)
      if (parsed.value === 2) await new Promise<void>(resolve => { release = resolve })
      return String(parsed.value)
    } }]
  const fixture = setup(definitions)
  fixture.coordinator.accept([call('first', 1), call('second', 2)])
  let returned = false
  const fast = fixture.coordinator.result('first', 'read_files', { value: 1 }).then(result => { returned = true; return result })
  const slow = fixture.coordinator.result('second', 'read_files', { value: 2 })
  await Promise.resolve()
  expect(running).toEqual([1, 2])
  expect(returned).toBe(false)
  expect(() => fixture.coordinator.history()).toThrow('PREVIOUS_BATCH_INCOMPLETE')
  expect(() => fixture.coordinator.requireSettled()).toThrow('PREVIOUS_BATCH_INCOMPLETE')
  release()
  expect(await Promise.all([fast, slow])).toEqual(['1', '2'])
  expect(() => fixture.coordinator.requireSettled()).not.toThrow()
  const restarted = new ToolCoordinator(fixture.store, fixture.owner, 'approved-run', definitions)
  expect(await restarted.result('first', 'read_files', { value: 1 })).toBe('1')
  expect(running).toEqual([1, 2])
  expect(restarted.history()).toEqual([{ role: 'assistant', content: null, tool_calls: [call('first', 1), call('second', 2)] },
    { role: 'tool', tool_call_id: 'first', content: '1' }, { role: 'tool', tool_call_id: 'second', content: '2' }])
})

it('rejects fabricated IDs, altered arguments and repeated native call IDs before effects', async () => {
  let executions = 0
  const fixture = setup([{ name: 'read_files', parameters: z.object({ value: z.number() }).strict(), effect: 'read',
    authorize: () => {}, execute: async () => { executions++; return 'ok' } }])
  fixture.coordinator.accept([call('actual', 1)])
  await expect(fixture.coordinator.result('fabricated', 'read_files', { value: 1 })).rejects.toThrow('CALL_NOT_ADMITTED')
  await expect(fixture.coordinator.result('actual', 'read_files', { value: 2 })).rejects.toThrow('CALL_ARGUMENTS_CHANGED')
  expect(executions).toBe(0)
  expect(await fixture.coordinator.result('actual', 'read_files', { value: 1 })).toBe('ok')
  expect(() => fixture.coordinator.accept([call('actual', 1)])).toThrow('CALL_ID_REUSED')
  expect(executions).toBe(1)
})

it('restores reasoning with an entire multi-call batch and reuses committed results after restart',async()=>{
  let effects = 0
  const definitions: ControlledTool[] = [{name:'read_files',effect:'read',parameters:z.object({value:z.number()}),authorize:()=>{},
    execute:async()=>{effects++;return 'ready'}}]
  const f = setup(definitions)
  f.coordinator.accept([call('a',1),call('b',2)],'Visible text','Provider reasoning\n  ')
  const resumed = new ToolCoordinator(f.store,f.owner,'approved-run',definitions)
  await resumed.result('a','read_files',{value:1})
  const restored = new ToolCoordinator(f.store,f.owner,'approved-run',definitions)
  await restored.result('b','read_files',{value:2})
  expect(effects).toBe(2)
  expect(restored.history()).toEqual([
    {role:'assistant',content:'Visible text',reasoning_content:'Provider reasoning\n  ',tool_calls:[call('a',1),call('b',2)]},
    {role:'tool',tool_call_id:'a',content:'ready'},{role:'tool',tool_call_id:'b',content:'ready'},
  ])
})
