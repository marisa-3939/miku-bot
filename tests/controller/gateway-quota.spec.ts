/** Local HTTP errors exercise real transport and scheduler isolation without external model calls. */
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { GatewayClient } from '../../src/gateway-client.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ModelAvailability, GatewayAuthenticationRequired, GatewayUnavailable } from '../../src/model-state.ts'
import { GatewayFailure, ModelScheduler } from '../../src/scheduler.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const timing = { quotaCooldownMs: 60000, listingRefreshMs: 60000, missingRefreshMs: 60000, gatewayCooldownMs: 60000 }

it.each([
  { status: 403, code: 'upstream_rate_limit_exceeded', authentication: false },
  { status: 403, code: 'model_not_available', authentication: false },
  { status: 401, code: 'upstream_rate_limit_exceeded', authentication: true },
  { status: 403, code: undefined, authentication: true },
])('isolates model errors while retaining authentication handling: $status $code', async ({ status, code, authentication }) => {
  let received = 0
  const server = createServer((request, response) => {
    request.resume()
    received++
    response.writeHead(received === 1 ? status : 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(received === 1 ? { error: { code } } : { model: 'healthy', ok: true }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    server.closeIdleConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture HTTP endpoint unavailable')
  const database = new DatabaseSync(':memory:')
  cleanup.push(() => database.close())
  const metadata = new SqliteMetadata(database)
  const availability = new ModelAvailability(metadata, ['limited', 'healthy'], timing, () => 1000)
  const scheduler = new ModelScheduler(availability)
  cleanup.push(() => scheduler.close())
  const gateway = new GatewayClient({ gatewayURL: `http://127.0.0.1:${address.port}/v1`, apiKey: '',
    timeoutMs: 5000, maxRequestBytes: 65536, maxResponseBytes: 65536 })
  const reserved: string[] = []
  const outcomes = await Promise.allSettled(['limited', 'healthy'].map(model => scheduler.submit({ model, priority: 'background',
    reserve: () => { reserved.push(model) } }, () => gateway.complete({ model, messages: [{ role: 'user', content: 'Fixture input' }] }))))
  const snapshot = { received, reserved, outcomes: outcomes.map(result => result.status === 'fulfilled' ? { status: result.status }
    : { status: result.status, error: result.reason instanceof GatewayFailure ? result.reason.code
      : result.reason instanceof Error ? result.reason.name : 'unknown_failure' }) }
  await expect(JSON.stringify(snapshot, null, 2) + '\n')
    .toMatchFileSnapshot(`./expected/gateway-quota-${status}-${code ?? 'unknown'}.txt`)
  expect(outcomes[0]).toMatchObject({ status: 'rejected', reason: { code: authentication ? 'authentication_required' : code } })
  const recovered = new ModelAvailability(metadata, ['limited', 'healthy'], timing, () => 1000)
  if (authentication) {
    expect(outcomes[1]).toMatchObject({ status: 'rejected', reason: { name: 'GatewayAuthenticationRequired' } })
    expect(reserved).toEqual(['limited'])
    expect(received).toBe(1)
    expect(() => recovered.check('healthy')).toThrow(GatewayAuthenticationRequired)
  } else {
    expect(outcomes[1]).toMatchObject({ status: 'fulfilled', value: { model: 'healthy', ok: true } })
    expect(reserved).toEqual(['limited', 'healthy'])
    expect(received).toBe(2)
    expect(recovered.observation('limited').reason).toBe(code)
    expect(() => recovered.check('healthy')).not.toThrow()
  }
})

it.each([
  { code: 429, retryHeader: 'seconds' },
  { code: undefined, retryHeader: 'date' },
])('waits for unscoped HTTP 429 without blocking another channel: $code $retryHeader', async ({ code, retryHeader }) => {
  let now = Date.now(), received = 0
  const header = retryHeader === 'seconds' ? '60' : new Date(now + 60000).toUTCString()
  const server = createServer((request, response) => {
    request.resume(); received++
    response.writeHead(received === 1 ? 429 : 200, { 'content-type': 'application/json',
      ...(received === 1 ? { 'retry-after': header } : {}) })
    response.end(JSON.stringify(received === 1 ? { error: { code, type: 'rate_limit_error', message: 'Busy' } } : { ok: true }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    server.closeIdleConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture HTTP endpoint unavailable')
  const channel = () => {
    const database = new DatabaseSync(':memory:'); cleanup.push(() => database.close())
    const metadata = new SqliteMetadata(database)
    const availability = new ModelAvailability(metadata, ['limited', 'healthy'], timing, () => now)
    const scheduler = new ModelScheduler(availability); cleanup.push(() => scheduler.close())
    return { metadata, availability, scheduler }
  }
  const first = channel(), other = channel()
  const gateway = new GatewayClient({ gatewayURL: `http://127.0.0.1:${address.port}/v1`, apiKey: '',
    timeoutMs: 10000, maxRequestBytes: 65536, maxResponseBytes: 65536 })
  const reserved: string[] = []
  const submit = (scheduler: ModelScheduler, name: string, model = 'limited') => scheduler.submit({ model, priority: 'background',
    reserve: () => { reserved.push(name) } }, () => gateway.complete({ model, messages: [{ role: 'user', content: 'Fixture input' }] }))
  let failure: GatewayFailure | undefined
  try { await submit(first.scheduler, 'rejected') }
  catch (error) { if (!(error instanceof GatewayFailure)) throw error; failure = error }
  if (!failure || failure.retryAt === undefined) throw new Error('Missing explicit rate-limit deadline')
  expect(failure).toMatchObject({ code: 'rate_limit_exceeded', httpStatus: 429 })
  expect(failure.retryAt).toBeGreaterThan(now)
  if (retryHeader === 'date') expect(failure.retryAt).toBe(Date.parse(header))
  else expect(failure.retryAt).toBeGreaterThanOrEqual(now + 60000)
  const recovered = new ModelAvailability(first.metadata, ['limited', 'healthy'], timing, () => now)
  expect(() => recovered.check('healthy')).toThrow(GatewayUnavailable)
  expect(recovered.observation('limited').reason).toBeNull()
  await expect(submit(first.scheduler, 'blocked', 'healthy')).rejects.toBeInstanceOf(GatewayUnavailable)
  expect(received).toBe(1)
  await expect(submit(other.scheduler, 'other-channel')).resolves.toEqual({ ok: true })
  now = failure.retryAt
  const resumed = new ModelScheduler(recovered); cleanup.push(() => resumed.close())
  await expect(submit(resumed, 'after-cooldown', 'healthy')).resolves.toEqual({ ok: true })
  expect({ received, reserved, failure: { code: failure.code, httpStatus: failure.httpStatus } })
    .toMatchSnapshot(`numeric-or-missing-code-${retryHeader}`)
}, 30000)
