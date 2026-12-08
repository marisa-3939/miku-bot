import { afterEach, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { RoleRun } from '../../src/run-owner.ts'
import { ToolCoordinator } from '../../src/tool-coordinator.ts'
import { ToolBatchOwner } from '../../src/tool-batches.ts'

const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
function fixture() {
  const store = new Store(':memory:'); stores.push(store)
  store.setMeta('role.local-runtime', 'a'.repeat(64))
  const metadata = new SqliteMetadata(store.db)
  const run = RoleRun.queuedChat(store, 2)
  const coordinator = new ToolCoordinator(metadata, new ToolBatchOwner(metadata, 2, 'ordered'), run.snapshot.id, [])
  const options = { prepare: (body: Parameters<ReturnType<RoleRun['lease']>['prepare']>[0]) => body,
    coordinator, queuedChat: true }
  return { store, metadata, run, coordinator, options }
}

it('retires every non-Chat role and external task identity', () => {
  const store = new Store(':memory:'); stores.push(store)
  const expectRetired = (operation: () => unknown) => {
    let failure: unknown
    try { operation() } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: 'EVOLUTION_RETIRED' })
  }
  expectRetired(() => RoleRun.create(store, 'supervisor' as never))
  expectRetired(() => RoleRun.create(store, 'coding' as never))
  expectRetired(() => RoleRun.create(store, 'chat', randomUUID()))
})

it('freezes Chat model and effort, counts requests and records its complete result', () => {
  const f = fixture(), lease = f.run.lease(f.options)
  expect(lease.model).toBe(f.store.settings().chatInference.chat.model)
  lease.reserve()
  lease.record('request', { request: { model: lease.model, messages: [{ role: 'user', content: 'Recorded' }] } })
  lease.record('response', { choices: [{ finish_reason: 'stop', message: { content: 'Recorded reply' } }] })
  f.run.complete()
  expect(f.run.snapshot).toMatchObject({ state: 'completed', attempts: 1, final: 'Recorded reply' })
  expect(f.store.calls()).toHaveLength(1)
})

it('preserves a failed request and only retries after settled tools and a settled execution', () => {
  const f = fixture(), lease = f.run.lease(f.options)
  lease.reserve()
  lease.record('request', { request: { model: lease.model, messages: [{ role: 'user', content: 'Recorded' }] } })
  lease.record('failed', { code: 'gateway_request_timeout' })
  f.store.setMeta(`role.execution.${f.run.snapshot.executionId}`, { state: 'running' })
  expect(() => f.run.retryChat(f.coordinator)).toThrow('not safely settled')
  f.store.setMeta(`role.execution.${f.run.snapshot.executionId}`, { state: 'failed' })
  const previous = f.run.snapshot.executionId
  f.run.retryChat(f.coordinator)
  expect(f.run.snapshot.executionId).not.toBe(previous)
  expect(f.store.calls()).toHaveLength(1)
})

it('recovery changes a pending request to unknown and refuses silent replay', () => {
  const f = fixture(), lease = f.run.lease(f.options)
  lease.reserve()
  lease.record('request', { request: { model: lease.model, messages: [{ role: 'user', content: 'Recorded' }] } })
  const recovered = RoleRun.recover(f.store, f.run.snapshot.id)
  expect(recovered.snapshot).toMatchObject({ state: 'interrupted', failure: 'PROCESS_INTERRUPTED', activeCall: null })
  expect(f.store.calls()[0]).toMatchObject({ state: 'unknown' })
  expect(() => recovered.authorize()).toThrow('stopped')
})

it('enforces the configured logical request budget', () => {
  const f = fixture()
  for (let index = 0; index < 2; index++) {
    const lease = f.run.lease(f.options)
    lease.reserve()
    lease.record('request', { request: { model: lease.model, messages: [{ role: 'user', content: String(index) }] } })
    lease.record('failed', { code: 'gateway_request_timeout' })
  }
  expect(() => f.run.lease(f.options).reserve()).toThrow('budget')
  expect(f.store.calls()).toHaveLength(2)
})

it('retains the frozen model when later Chat assignments change', () => {
  const f = fixture(), lease = f.run.lease(f.options)
  f.store.saveSettings({ ...f.store.settings(), chatInference: { ...f.store.settings().chatInference, chat: { model: 'm365/Claude_Sonnet_5', reasoning: { mode: 'default' } } } })
  expect(() => lease.authorize()).not.toThrow()
  expect(lease.model).not.toBe(f.store.settings().chatInference.chat.model)
})
