/** Transient input status renews only live work and settles before teardown. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QqTyping } from '../../src/qq-typing.ts'

const owners: QqTyping[] = [], releases: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers() })
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  await Promise.all(owners.splice(0).map(owner => owner.stop(false)))
  vi.useRealTimers()
})
function fixture(send = vi.fn(async (_peer: string, _active: boolean) => {})) {
  const wanted = new Set<string>(), failed = vi.fn()
  const owner = new QqTyping(() => wanted, send, failed, { pollMs: 500, refreshMs: 5000 })
  owners.push(owner)
  return { owner, wanted, send, failed }
}
it('renews active peers and clears only conversations whose work ended', async () => {
  const f = fixture()
  f.wanted.add('22'); f.owner.start(); await f.owner.refresh()
  expect(f.send.mock.calls).toEqual([['22', true]])
  await vi.advanceTimersByTimeAsync(4500)
  expect(f.send).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(500)
  expect(f.send).toHaveBeenCalledTimes(2)
  f.wanted.add('33'); await f.owner.refresh()
  f.wanted.delete('22'); await f.owner.refresh()
  expect(f.send.mock.calls.slice(-2)).toEqual([['33', true], ['22', false]])
  await f.owner.stop()
  expect(f.send.mock.calls.at(-1)).toEqual(['33', false])
  const calls = f.send.mock.calls.length
  await vi.advanceTimersByTimeAsync(10000)
  expect(f.send).toHaveBeenCalledTimes(calls)
})
it('coalesces an end transition behind an unacknowledged start', async () => {
  let release: () => void = () => {}
  const pending = new Promise<void>(resolve => { release = resolve }); releases.push(release)
  const send = vi.fn(async (_peer: string, active: boolean) => { if (active) await pending })
  const f = fixture(send)
  f.wanted.add('22'); f.owner.start()
  f.wanted.clear()
  const settled = f.owner.refresh()
  expect(send.mock.calls).toEqual([['22', true]])
  release(); await settled
  expect(send.mock.calls).toEqual([['22', true], ['22', false]])
})
it('waits for an in-flight start before clearing on shutdown', async () => {
  let release: () => void = () => {}
  const pending = new Promise<void>(resolve => { release = resolve }); releases.push(release)
  const send = vi.fn(async (_peer: string, active: boolean) => { if (active) await pending })
  const f = fixture(send)
  f.wanted.add('22'); f.owner.start()
  let stopped = false
  const stopping = f.owner.stop().then(() => { stopped = true })
  await vi.advanceTimersByTimeAsync(5000)
  expect(stopped).toBe(false)
  release(); await stopping
  expect(send.mock.calls).toEqual([['22', true], ['22', false]])
  await f.owner.stop()
  expect(send).toHaveBeenCalledTimes(2)
})
it('forgets disconnected status without replaying a clear on another connection', async () => {
  const f = fixture()
  f.wanted.add('22'); f.owner.start(); await f.owner.refresh()
  await f.owner.stop(false)
  await vi.advanceTimersByTimeAsync(10000)
  expect(f.send.mock.calls).toEqual([['22', true]])
})
it('reports a failed status request while allowing completion and a final clear', async () => {
  const send = vi.fn(async (_peer: string, active: boolean) => { if (active) throw new Error('transport unavailable') })
  const f = fixture(send)
  f.wanted.add('22'); f.owner.start(); await expect(f.owner.refresh()).resolves.toBeUndefined()
  expect(f.failed).toHaveBeenCalledWith('22', expect.any(Error))
  f.wanted.clear(); await f.owner.refresh()
  expect(send.mock.calls.at(-1)).toEqual(['22', false])
})
it('stops its timer and reports an unreadable task snapshot', async () => {
  const failed = vi.fn(), desired = vi.fn(() => { throw new Error('task snapshot unavailable') })
  const owner = new QqTyping(desired, async () => {}, failed, { pollMs: 500, refreshMs: 5000 }); owners.push(owner)
  owner.start(); await owner.refresh()
  expect(failed).toHaveBeenCalledWith(null, expect.any(Error))
  const reads = desired.mock.calls.length
  await vi.advanceTimersByTimeAsync(10000)
  expect(desired).toHaveBeenCalledTimes(reads)
})
