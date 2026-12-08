import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ToolBatchOwner, ToolBatchRejected, ToolOutcomeUnknown, type ControlledTool } from '../../src/tool-batches.ts'

const databases: DatabaseSync[] = []
function setup() {
  const database = new DatabaseSync(':memory:')
  databases.push(database)
  const metadata = new SqliteMetadata(database)
  return { metadata, owner: new ToolBatchOwner(metadata, 8) }
}
function call(id: string, name = 'read', argumentsValue: unknown = { value: '中文 " \\n' }) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(argumentsValue) } }
}
function tool(execute: ControlledTool['execute']): ControlledTool {
  return { name: 'read', parameters: z.object({ value: z.string() }).strict(), effect: 'read', authorize: () => {}, execute }
}
afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

it('preflights every call before executing any member of an invalid batch', async () => {
  const fixture = setup()
  let effects = 0
  await expect(fixture.owner.execute('r1:1', [call('a'), call('b', 'read', { value: 123 })], [tool(async () => {
    effects++
    return 'read'
  })])).rejects.toThrow()
  expect(effects).toBe(0)
})

it('waits for the slowest tool and returns one ordered result for every call ID', async () => {
  const fixture = setup()
  let release: (value: string) => void = () => { throw new Error('Tool did not start') }
  let finished = false
  const work = fixture.owner.execute('r1:1', [call('fast', 'read', { value: 'fast' }), call('slow', 'read', { value: 'slow' })], [
    tool(async raw => {
      const input = z.object({ value: z.string() }).parse(raw)
      if (input.value === 'slow') return new Promise<string>(resolve => { release = resolve })
      return 'first'
    }),
  ]).then(results => { finished = true; return results })
  await Promise.resolve()
  expect(finished).toBe(false)
  release('second')
  expect(await work).toEqual([
    { role: 'tool', tool_call_id: 'fast', content: 'first', status: 'success' },
    { role: 'tool', tool_call_id: 'slow', content: 'second', status: 'success' },
  ])
})

it('records a read failure without dropping successful results from the same batch', async () => {
  const fixture = setup()
  const results = await fixture.owner.execute('r1:1', [call('good', 'read', { value: 'ok' }), call('bad', 'read', { value: 'bad' })], [
    tool(async raw => {
      if (z.object({ value: z.string() }).parse(raw).value === 'bad') throw new Error('private diagnostics')
      return 'complete'
    }),
  ])
  expect(results.map(result => result.status)).toEqual(['success', 'failed'])
  expect(JSON.stringify(results)).not.toContain('private diagnostics')
})

it('replays persisted results after restart without executing the tools twice', async () => {
  const fixture = setup()
  let effects = 0
  const definition = tool(async () => { effects++; return 'saved' })
  const calls = [call('a')]
  const expected = await fixture.owner.execute('r1:1', calls, [definition])
  const restarted = new ToolBatchOwner(fixture.metadata, 8)
  expect(await restarted.execute('r1:1', calls, [definition])).toEqual(expected)
  expect(effects).toBe(1)
  await expect(restarted.execute('r1:1', [call('a', 'read', { value: 'changed' })], [definition]))
    .rejects.toMatchObject({ code: 'BATCH_ID_CONFLICT' })
  expect(effects).toBe(1)
})

it('does not repeat a write with an unknown outcome after restart', async () => {
  const fixture = setup()
  let effects = 0
  const definition: ControlledTool = {
    name: 'write', parameters: z.object({ value: z.string() }).strict(), effect: 'write', authorize: () => {},
    execute: async () => { effects++; throw new Error('Connection lost after write') },
  }
  const calls = [call('a', 'write')]
  await expect(fixture.owner.execute('r1:1', calls, [definition])).rejects.toBeInstanceOf(ToolOutcomeUnknown)
  const restarted = new ToolBatchOwner(fixture.metadata, 8)
  await expect(restarted.execute('r1:1', calls, [definition])).rejects.toBeInstanceOf(ToolOutcomeUnknown)
  expect(effects).toBe(1)
})

it('stops later ordered writes after an unknown outcome and retains one result for each admitted ID', async () => {
  const fixture = setup()
  const owner = new ToolBatchOwner(fixture.metadata, 8, 'ordered')
  let effects = 0
  const definition: ControlledTool = { name: 'write', parameters: z.object({ value: z.string() }).strict(), effect: 'write',
    authorize: () => {}, execute: async () => { effects++; throw new Error('Write acknowledgement lost') } }
  const calls = [call('first', 'write'), call('later', 'write')]
  await expect(owner.execute('ordered:1', calls, [definition])).rejects.toBeInstanceOf(ToolOutcomeUnknown)
  expect(effects).toBe(1)
  expect(fixture.metadata.read('role.tool-batch.ordered:1')).toMatchObject({ results: [
    { id: 'first', status: 'unknown' }, { id: 'later', status: 'denied' },
  ] })
  await expect(new ToolBatchOwner(fixture.metadata, 8, 'ordered').execute('ordered:1', calls, [definition])).rejects.toBeInstanceOf(ToolOutcomeUnknown)
  expect(effects).toBe(1)
})

it('rejects a final submission mixed with another tool without side effects', async () => {
  const fixture = setup()
  let effects = 0
  const final: ControlledTool = {
    ...tool(async () => { effects++; return 'final' }), name: 'StructuredOutput', effect: 'final',
  }
  await expect(fixture.owner.execute('r1:1', [call('a'), call('b', 'StructuredOutput')], [tool(async () => {
    effects++
    return 'read'
  }), final])).rejects.toBeInstanceOf(ToolBatchRejected)
  expect(effects).toBe(0)
})

it('blocks duplicate IDs and a forbidden function instead of extracting commands from text', async () => {
  const fixture = setup()
  const definition = tool(async () => 'read')
  await expect(fixture.owner.execute('r1:1', [call('a'), call('a')], [definition])).rejects.toMatchObject({ code: 'DUPLICATE_CALL_ID' })
  await expect(fixture.owner.execute('r1:1', [call('a', 'approve_release')], [definition])).rejects.toMatchObject({ code: 'TOOL_DENIED' })
  await expect(fixture.owner.execute('r1:1', 'Quoted tool JSON: {"name":"approve_release"}', [definition])).rejects.toThrow()
})
