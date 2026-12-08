import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Application, applicationConfigSchema } from '../../src/application.ts'

const cleanup: (() => Promise<void> | void)[] = []
const resourceTimeoutMs = 30000
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() }, resourceTimeoutMs)

function configuration(url: string, root: string) {
  return applicationConfigSchema.parse({
    dataDirectory: root,
    database: join(root, 'controller.sqlite'),
    databaseBusyTimeoutMs: 5000,
    adapter: 'internal',
    gateway: { gatewayURL: url, timeoutMs: 1000, maxRequestBytes: 1048576, maxResponseBytes: 1048576 },
    availability: { quotaCooldownMs: 1000, listingRefreshMs: 1000, missingRefreshMs: 1000, gatewayCooldownMs: 1000 },
    agent: { runtimeVersion: 'a'.repeat(64), executionTimeoutMs: 5000, maxExecutionEvents: 100, contextLimit: 8192, outputLimit: 1024 },
    maxToolCalls: 8,
    maintenanceMs: 60000,
  })
}

it('starts only the internal native Chat platform and retires every evolution entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'miku-application-'))
  cleanup.push(async () => {
    const child = relative(resolve(tmpdir()), resolve(root))
    if (!child.startsWith('miku-application-') || child.includes('..') || isAbsolute(child))
      throw new Error('Unexpected application fixture directory')
    await rm(root, { recursive: true, force: true })
  })
  let requests = 0
  const gateway = createServer((_req, res) => {
    requests++
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data: [{ id: 'm365/Claude_Sonnet' }] }))
  })
  await new Promise<void>((resolve, reject) => {
    gateway.once('error', reject)
    gateway.listen(0, '127.0.0.1', resolve)
  })
  cleanup.push(() => new Promise<void>((resolve, reject) =>
    gateway.close(error => error ? reject(error) : resolve())))
  const address = gateway.address()
  if (!address || typeof address === 'string') throw new Error('Missing gateway address')
  const application = new Application(configuration(`http://127.0.0.1:${address.port}/v1`, root),
    { gatewayKey: 'recorded-controller-key' })
  cleanup.push(() => application.close())
  expect(await application.start()).toBe(0)
  expect(application.status).toMatchObject({ adapter: 'internal', connected: false, onebotPort: null })
  expect(application.companion?.status()).toMatchObject({
    adapter: 'internal', qqPaused: true,
  })
  expect(() => application.requireEvolution()).toThrow('自演化功能已退役')
  expect(requests).toBe(1)
})

it('rejects retired runtime keys instead of silently accepting Docker configuration', () => {
  const root = resolve('recorded-data')
  expect(() => applicationConfigSchema.parse({ ...configuration('http://127.0.0.1:1/v1', root),
    chatRuntime: {}, backgroundRuntime: {} })).toThrow()
})

it('keeps ordinary maintenance responsive while memory analysis waits and drains it on shutdown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'miku-analysis-maintenance-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const gateway = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"data":[]}') })
  await new Promise<void>(resolve => { gateway.listen(0, '127.0.0.1', resolve) })
  cleanup.push(() => new Promise<void>(resolve => { gateway.close(() => resolve()) }))
  const address = gateway.address(); if (!address || typeof address === 'string') throw new Error('Missing gateway address')
  const app = new Application({ ...configuration(`http://127.0.0.1:${address.port}/v1`, root), maintenanceMs: 20 }, { gatewayKey: 'fixture-key' })
  cleanup.push(() => app.close())
  await app.start()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const memory = vi.spyOn(app.memory!, 'tick').mockImplementation(async () => { await gate })
  const poll = vi.spyOn(app.services, 'poll')
  try {
    await vi.waitFor(() => { expect(memory).toHaveBeenCalledOnce(); expect(poll.mock.calls.length).toBeGreaterThan(2) })
  } finally { release() }
  await app.close()
})
