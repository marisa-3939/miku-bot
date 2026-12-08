import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ModelAvailability, ModelUnavailable, GatewayUnavailable, GatewayAuthenticationRequired } from '../../src/model-state.ts'
import { GatewayFailure, ModelScheduler } from '../../src/scheduler.ts'

const databases: DatabaseSync[] = []
const config = { quotaCooldownMs: 1800000, listingRefreshMs: 900000, missingRefreshMs: 3600000, gatewayCooldownMs: 30000 }

function setup() {
  const database = new DatabaseSync(':memory:')
  databases.push(database)
  const metadata = new SqliteMetadata(database)
  let time = 1000
  const now = () => time
  const availability = new ModelAvailability(metadata, ['sonnet', 'opus', 'gpt'], config, now)
  return { metadata, availability, now, advance: (ms: number) => { time += ms } }
}

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

it('preserves a missing configured model across a full day and process restart', () => {
  const fixture = setup()
  fixture.availability.observeListing(['sonnet', 'gpt'])
  fixture.advance(24 * 60 * 60 * 1000)
  const restarted = new ModelAvailability(fixture.metadata, ['sonnet', 'opus', 'gpt'], config, fixture.now)
  expect(restarted.ready('opus')).toBe(false)
  expect(restarted.ready('sonnet')).toBe(true)
  restarted.observeListing(['sonnet', 'opus', 'gpt'])
  expect(restarted.ready('opus')).toBe(true)
})

it('does not clear exhausted quota merely because the model is listed again', () => {
  const fixture = setup()
  fixture.availability.failed('opus', 'upstream_rate_limit_exceeded')
  fixture.availability.observeListing(['sonnet', 'opus', 'gpt'])
  expect(fixture.availability.ready('opus')).toBe(false)
  fixture.advance(config.quotaCooldownMs)
  fixture.availability.begin('opus')
  expect(fixture.availability.ready('opus')).toBe(false)
  fixture.availability.succeeded('opus')
  expect(fixture.availability.ready('opus')).toBe(true)
})

it('preserves quota cooldown and unknown recovery outcomes after restart', () => {
  const fixture = setup()
  fixture.availability.failed('opus', 'upstream_rate_limit_exceeded')
  fixture.advance(config.quotaCooldownMs)
  fixture.availability.begin('opus')
  const restarted = new ModelAvailability(fixture.metadata, ['opus'], config, fixture.now)
  expect(restarted.ready('opus')).toBe(false)
  fixture.advance(config.quotaCooldownMs)
  expect(restarted.ready('opus')).toBe(true)
})

it('failed discovery preserves observations and delays its next refresh', () => {
  const fixture = setup()
  fixture.availability.observeListing(['sonnet', 'gpt'])
  fixture.availability.listingFailed('authentication_required')
  expect(fixture.availability.observation('opus').listed).toBe(false)
  expect(fixture.availability.observation('sonnet').listed).toBe(true)
  expect(fixture.availability.listingDue(false)).toBe(false)
  fixture.advance(config.gatewayCooldownMs - 1)
  expect(fixture.availability.listingDue(false)).toBe(false)
  fixture.advance(1)
  expect(fixture.availability.listingDue(true)).toBe(false)
  expect(fixture.availability.listingDue(true)).toBe(false)
  expect(fixture.availability.listingDue(false)).toBe(true)
})

it('gateway RPM throttling does not exhaust the selected model quota', () => {
  const fixture = setup()
  fixture.availability.failed('opus', 'rate_limit_exceeded', fixture.now() + 1000)
  expect(fixture.availability.ready('opus')).toBe(true)
  expect(fixture.availability.observation('opus').reason).toBeNull()
})

it('respects a gateway recovery deadline without assuming midnight resets', () => {
  const fixture = setup()
  fixture.availability.failed('opus', 'upstream_rate_limit_exceeded', fixture.now() + 86400000)
  fixture.advance(config.quotaCooldownMs)
  expect(fixture.availability.ready('opus')).toBe(false)
})

it('persists gateway-wide throttling separately and recovers without changing any model quota', () => {
  const fixture = setup()
  fixture.availability.failed('opus', 'rate_limit_exceeded', fixture.now() + 60000)
  const restarted = new ModelAvailability(fixture.metadata, ['sonnet', 'opus', 'gpt'], config, fixture.now)
  expect(restarted.ready('sonnet')).toBe(true)
  expect(restarted.ready('opus')).toBe(true)
  expect(() => restarted.begin('sonnet')).toThrow(GatewayUnavailable)
  fixture.advance(60000)
  expect(() => restarted.begin('sonnet')).not.toThrow()
  expect(restarted.observation('opus').reason).toBeNull()
})

it('a global request limit prevents reservations until its configured recovery deadline', async () => {
  const fixture = setup()
  const scheduler = new ModelScheduler(fixture.availability)
  let reservations = 0
  let requests = 0
  const spec = { model: 'sonnet', priority: 'chat' as const, reserve: () => { reservations++ } }
  fixture.availability.failed('opus', 'rate_limit_exceeded')
  await expect(scheduler.submit(spec, async () => { requests++ })).rejects.toBeInstanceOf(GatewayUnavailable)
  expect(reservations).toBe(0)
  expect(requests).toBe(0)
  fixture.advance(config.gatewayCooldownMs)
  await scheduler.submit(spec, async () => { requests++ })
  expect(reservations).toBe(1)
  expect(requests).toBe(1)
  await scheduler.close()
})

it('authentication failures persist across restart and block unproductive inference until successful directory refresh', async () => {
  const fixture = setup()
  fixture.availability.observeListing(['sonnet', 'opus', 'gpt'])
  fixture.availability.listingFailed('authentication_required')
  const recovered = new ModelAvailability(fixture.metadata, ['sonnet', 'opus', 'gpt'], config, fixture.now)
  expect(recovered.ready('sonnet')).toBe(true)
  expect(recovered.observation('sonnet').reason).toBeNull()
  const scheduler = new ModelScheduler(recovered)
  let reservations = 0
  await expect(scheduler.submit({ model: 'sonnet', priority: 'chat', reserve: () => { reservations++ } }, async () => 'reply'))
    .rejects.toBeInstanceOf(GatewayAuthenticationRequired)
  expect(reservations).toBe(0)
  recovered.observeListing(['sonnet', 'opus', 'gpt'])
  expect(await scheduler.submit({ model: 'sonnet', priority: 'chat', reserve: () => { reservations++ } }, async () => 'reply')).toBe('reply')
  expect(reservations).toBe(1)
  await scheduler.close()
})

it('never reserves a request or switches model for a blocked role', async () => {
  const fixture = setup()
  fixture.availability.observeListing(['sonnet', 'gpt'])
  const scheduler = new ModelScheduler(fixture.availability)
  let reservations = 0
  let requests = 0
  await expect(scheduler.submit({ model: 'opus', priority: 'background', reserve: () => { reservations++ } }, async () => {
    requests++
  })).rejects.toBeInstanceOf(ModelUnavailable)
  expect(reservations).toBe(0)
  expect(requests).toBe(0)
  expect(await scheduler.submit({ model: 'sonnet', priority: 'chat', reserve: () => { reservations++ } }, async () => 'chat'))
    .toBe('chat')
  expect(reservations).toBe(1)
  await scheduler.close()
})

it('a quota failure does not prevent a different queued model from running', async () => {
  const fixture = setup()
  const scheduler = new ModelScheduler(fixture.availability)
  const outcomes = await Promise.allSettled([
    scheduler.submit({ model: 'opus', priority: 'background', reserve: () => {} }, async () => {
      throw new GatewayFailure('upstream_rate_limit_exceeded')
    }),
    scheduler.submit({ model: 'sonnet', priority: 'chat', reserve: () => {} }, async () => 'healthy'),
  ])
  expect(outcomes[0]?.status).toBe('rejected')
  expect(outcomes[1]).toEqual({ status: 'fulfilled', value: 'healthy' })
  await scheduler.close()
})

it('runs chat independently while serializing the analysis lane', async () => {
  const fixture = setup()
  const scheduler = new ModelScheduler(fixture.availability)
  const order: string[] = []
  let active = 0
  let maximum = 0
  let release: () => void = () => { throw new Error('First request did not start') }
  const first = scheduler.submit({ model: 'gpt', priority: 'background', reserve: () => {} }, async () => {
    active++
    maximum = Math.max(maximum, active)
    await new Promise<void>(resolve => { release = resolve })
    active--
  })
  const request = (name: string) => async () => {
    active++
    maximum = Math.max(maximum, active)
    order.push(name)
    active--
  }
  const background = scheduler.submit({ model: 'opus', priority: 'background', reserve: () => {} }, request('background'))
  const chat = scheduler.submit({ model: 'sonnet', priority: 'chat', reserve: () => {} }, request('chat'))
  expect(scheduler.chatWaiting).toBe(false)
  await Promise.resolve()
  release()
  await Promise.all([first, background, chat])
  expect(order).toEqual(['chat', 'background'])
  expect(maximum).toBe(2)
  await scheduler.close()
})

it('stops before network dispatch when the approval or budget reservation fails', async () => {
  const fixture = setup()
  const scheduler = new ModelScheduler(fixture.availability)
  let requests = 0
  await expect(scheduler.submit({ model: 'gpt', priority: 'background', reserve: () => {
    throw new Error('STALE_APPROVAL')
  } }, async () => { requests++ })).rejects.toThrow('STALE_APPROVAL')
  expect(requests).toBe(0)
  await scheduler.close()
})

it('retains a newer quota failure when an earlier concurrent request succeeds and grants only one recovery', async () => {
  const fixture = setup(), scheduler = new ModelScheduler(fixture.availability)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const earlier = scheduler.submit({ model: 'sonnet', priority: 'background', reserve: () => {} }, async () => { await gate; return 'old success' })
  await Promise.resolve()
  await expect(scheduler.submit({ model: 'sonnet', priority: 'chat', reserve: () => {} }, async () => {
    throw new GatewayFailure('upstream_rate_limit_exceeded')
  })).rejects.toBeInstanceOf(GatewayFailure)
  release(); await earlier
  expect(fixture.availability.observation('sonnet').reason).toBe('upstream_rate_limit_exceeded')
  expect(fixture.availability.ready('sonnet')).toBe(false)
  fixture.advance(config.quotaCooldownMs + 1)
  let probeStarted!: () => void, finishProbe!: () => void, probes = 0
  const entered = new Promise<void>(resolve => { probeStarted = resolve }), pending = new Promise<void>(resolve => { finishProbe = resolve })
  const recovery = scheduler.submit({ model: 'sonnet', priority: 'background', reserve: () => {} }, async () => {
    probes++; probeStarted(); await pending
  })
  await entered
  await expect(scheduler.submit({ model: 'sonnet', priority: 'chat', reserve: () => {} }, async () => { probes++ })).rejects.toBeInstanceOf(ModelUnavailable)
  finishProbe(); await recovery
  expect(probes).toBe(1)
  expect(fixture.availability.ready('sonnet')).toBe(true)
  await scheduler.close()
})
