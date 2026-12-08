/** Separate SQLite connections retain failed writes and recover after bounded lock contention. */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { Store } from '../../src/store.ts'

function removeFixtureDirectory(directory: string, prefix: string): void {
  const resolved = join(tmpdir(), directory.replace(join(tmpdir(), ''), ''))
  if (!directory.startsWith(join(tmpdir(), prefix))) throw new Error('Unexpected fixture directory')
  rmSync(resolved === directory ? directory : directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
}

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  const failures: unknown[] = []
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() }
    catch (error) { failures.push(error) }
  }
  if (failures.length) throw new AggregateError(failures, 'Store contention fixture cleanup failed')
})

it('bounds a locked write without committing it and accepts one write after release', () => {
  const directory = mkdtempSync(join(tmpdir(), 'evolve-store-contention-'))
  cleanups.push(() => removeFixtureDirectory(directory, 'evolve-store-contention-'))
  const filename = join(directory, 'state.sqlite')
  const store = new Store(filename, 100)
  cleanups.push(() => store.close())
  const blocker = new DatabaseSync(filename)
  cleanups.push(() => blocker.close())
  blocker.exec('BEGIN IMMEDIATE')
  const started = performance.now()
  let failure: unknown
  try { store.audit('blocked_probe', {}) }
  catch (error) { failure = error }
  expect(failure).toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 5 })
  expect(performance.now() - started).toBeGreaterThanOrEqual(50)
  expect(store.db.prepare("SELECT count(*) n FROM audit WHERE kind='blocked_probe'").get()?.n).toBe(0)
  blocker.exec('ROLLBACK')
  store.audit('after_release', {})
  expect(store.db.prepare("SELECT count(*) n FROM audit WHERE kind='after_release'").get()?.n).toBe(1)
})

it('rejects invalid lock waits before opening state', () => {
  for (const timeout of [-1, 1.5, 60001]) expect(() => new Store(':memory:', timeout)).toThrow(z.ZodError)
})

it('does not interrupt live reply tasks when a maintenance connection opens', () => {
  const directory = mkdtempSync(join(tmpdir(), 'evolve-store-contention-'))
  cleanups.push(() => removeFixtureDirectory(directory, 'evolve-store-contention-'))
  const filename = join(directory, 'state.sqlite')
  const owner = new Store(filename)
  cleanups.push(() => owner.close())
  for (const state of ['generating', 'sending']) owner.db.prepare('INSERT INTO tasks(id,conversation,state,selected) VALUES(?,?,?,1)')
    .run(state, '100:private:200', state)
  const maintenance = new Store(filename, 100, false)
  cleanups.push(() => maintenance.close())
  expect(maintenance.db.prepare('SELECT id,state,error FROM tasks ORDER BY id').all()).toEqual([
    { id: 'generating', state: 'generating', error: null }, { id: 'sending', state: 'sending', error: null },
  ])
})
