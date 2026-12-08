/** Recorded ordinary-console evidence preserves failures and never consumes an inference permit. */
import { afterEach, expect, it } from 'vitest'
import { Store } from '../../src/store.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { chatStatus } from '../../src/console-evidence.ts'

const close: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const dispose of close.splice(0).reverse()) await dispose() })

it('distinguishes listed, exhausted, retry-ready and authentication states without reserving recovery', () => {
  const store = new Store(':memory:'); close.push(() => store.close())
  let now = 10
  const availability = new ModelAvailability(new SqliteMetadata(store.db), ['chat'], {
    quotaCooldownMs: 1000, listingRefreshMs: 1000, missingRefreshMs: 1000, gatewayCooldownMs: 1000 }, () => now)
  availability.observeListing(['chat'])
  const listed = chatStatus('chat', availability)
  availability.failed('chat', 'upstream_rate_limit_exceeded')
  const limited = chatStatus('chat', availability)
  now += 1000
  const retry = chatStatus('chat', availability)
  expect(availability.ready('chat')).toBe(true)
  expect(chatStatus('chat', availability)).toEqual(retry)
  availability.failed('chat', 'authentication_required')
  expect({ listed, limited, retry, authentication: chatStatus('chat', availability), calls: store.callStatistics(0).total })
    .toMatchSnapshot('Chat admission observations do not imply successful inference')
})
