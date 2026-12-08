/** Real loopback API fixtures exercise directory, routing and provider isolation without external inference. */
import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { ApiChannels, apiChannelInputSchema } from '../../src/api-channels.ts'
import { ChannelAvailability, ChannelDiscovery } from '../../src/channel-runtime.ts'
import { GatewayAuthenticationRequired, ModelUnavailable } from '../../src/model-state.ts'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ConsoleService } from '../../src/console-service.ts'
import { chatStatus } from '../../src/console-evidence.ts'

const servers: Server[] = [], stores: Store[] = [], registries: ApiChannels[] = []
it('accepts more than eight official images and rejects the provider maximum before transport', () => {
  const store = new Store(':memory:'); stores.push(store)
  const channels = new ApiChannels(new SqliteMetadata(store.db), { timeoutMs: 1000, maxRequestBytes: 268435456, maxResponseBytes: 65536 },
    { baseURL: 'https://api.deepseek.com', apiKey: 'fixture-key', models: ['deepseek-flash'] })
  registries.push(channels)
  const model = channels.models()[0]!.id
  const body = (length: number) => ({ model, messages: [{ role: 'user', content: Array.from({ length }, () =>
    ({ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } })) }] })
  expect(() => channels.validateRequest(body(9))).not.toThrow()
  expect(() => channels.validateRequest(body(600))).not.toThrow()
  expect(() => channels.validateRequest(body(601))).toThrow('deepseek_image_limit')
  expect(store.calls()).toHaveLength(0)
})
afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.close()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
  for (const store of stores.splice(0)) store.close()
})
async function api(singular = false) {
  let models = ['shared', 'extra'], status = 200
  let wait: Promise<void> | undefined
  let entered: (() => void) | undefined
  const requests: { path: string; authorization: string | undefined; model?: string; effort?: string }[] = []
  const server = createServer((req, res) => {
    void (async () => {
      const item: { path: string; authorization: string | undefined; model?: string; effort?: string } = {
        path: req.url ?? '', authorization: req.headers.authorization }
      requests.push(item)
      if (singular && req.url === '/v1/models') { res.writeHead(404); res.end('{}'); return }
      if (req.method === 'GET') {
        entered?.(); await wait
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(status === 200 ? { data: models.map(id => ({ id })) } : { error: {} })); return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      item.model = body.model; item.effort = body.reasoning_effort
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(status === 200 ? { id: 'fixture-reply', created: 1, model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Recorded fixture answer' } }] } : { error: {} }))
    })().catch(() => { res.writeHead(500); res.end('{}') })
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind a port')
  return { baseURL: `http://127.0.0.1:${address.port}/v1`, requests,
    models: (ids: string[]) => { models = ids }, status: (code: number) => { status = code },
    pause: () => {
      let release: () => void = () => {}
      wait = new Promise<void>(resolve => { release = resolve })
      const started = new Promise<void>(resolve => { entered = resolve })
      return { started, release }
    } }
}
async function fixture() {
  const upstream = await api()
  const store = new Store(':memory:'); stores.push(store)
  const metadata = new SqliteMetadata(store.db)
  const channels = new ApiChannels(metadata, { timeoutMs: 3000, maxRequestBytes: 65536, maxResponseBytes: 65536 },
    { baseURL: upstream.baseURL, apiKey: 'fixture-default-key', models: ['shared'] })
  registries.push(channels)
  const timing = { quotaCooldownMs: 1000, listingRefreshMs: 1000, missingRefreshMs: 1000, gatewayCooldownMs: 1000 }
  const defaultReference = channels.models()[0]?.id
  if (!defaultReference) throw new Error('Missing default model')
  const availability = new ChannelAvailability(metadata, channels, [defaultReference], timing)
  const add = (baseURL: string, name = 'Second API', key = 'fixture-second-key') => channels.save(apiChannelInputSchema.parse({
    createId: randomUUID(), name, baseURL, apiKey: key, enabled: true }))
  return { upstream, store, metadata, channels, availability, timing, add, defaultReference }
}

it('opts into directory models explicitly, separates identical model names and keeps keys out of public projections', async () => {
  const f = await fixture(), second = await api(true)
  const channel = f.add(second.baseURL)
  expect(f.channels.models().some(model => model.channelId === channel.id)).toBe(false)
  await f.channels.refresh(channel.id)
  expect(second.requests.map(request => request.path)).toEqual(['/v1/models', '/v1/model'])
  expect(() => f.channels.select(channel.id, 1, ['invented'])).toThrow('Fetch the channel directory')
  f.channels.select(channel.id, 1, ['shared'])
  const choice = f.channels.models().find(model => model.channelId === channel.id)
  expect(choice?.id).not.toBe('shared')
  expect(choice?.model).toBe('shared')
  expect(JSON.stringify(f.channels.views())).not.toContain('fixture-second-key')
  expect(f.channels.views().find(view => view.id === channel.id)?.hasKey).toBe(true)
  const response = await f.channels.complete({ model: choice?.id, messages: [{ role: 'user', content: 'Fixture input' }], reasoning_effort: 'provider-custom' })
  expect(response).toMatchObject({ model: choice?.id, evolveRoute: { model: 'shared', channelId: channel.id } })
  expect(second.requests.at(-1)).toMatchObject({ path: '/v1/chat/completions', model: 'shared', effort: 'provider-custom', authorization: 'Bearer fixture-second-key' })
  expect(f.upstream.requests).toHaveLength(0)
})

it('isolates authentication and quota state and retains missing selections across restart', async () => {
  const f = await fixture(), second = await api()
  const channel = f.add(second.baseURL)
  await f.channels.refresh(channel.id); f.channels.select(channel.id, 1, ['shared'])
  const reference = f.channels.models().find(model => model.channelId === channel.id)?.id
  if (!reference) throw new Error('Missing selected model')
  f.availability.synchronize(channel.id)
  f.availability.failed(reference, 'upstream_rate_limit_exceeded')
  const deadline = f.availability.observation(reference).limitUntil
  second.models([]); await f.channels.refresh(channel.id); f.availability.synchronize(channel.id)
  expect(f.channels.models().find(model => model.id === reference)?.listed).toBe(false)
  expect(f.channels.views().find(view => view.id === channel.id)?.selectedModels).toEqual(['shared'])
  expect(f.availability.observation(reference).limitUntil).toBe(deadline)
  const restored = new ChannelAvailability(f.metadata, f.channels, [f.defaultReference], f.timing)
  expect(restored.observation(reference).limitUntil).toBe(deadline)
  expect(() => restored.check(reference)).toThrow(ModelUnavailable)
  expect(() => restored.check(f.defaultReference)).not.toThrow()
  restored.failed(reference, 'authentication_required')
  expect(() => restored.check(reference)).toThrow(GatewayAuthenticationRequired)
  expect(() => restored.check(f.defaultReference)).not.toThrow()
})

it('shows the selected Chat provider while an unrelated default provider requires login', async () => {
  const f = await fixture(), second = await api()
  const channel = f.add(second.baseURL, 'Selected Chat')
  await f.channels.refresh(channel.id); f.channels.select(channel.id, 1, ['shared'])
  f.availability.synchronize(channel.id)
  const reference = f.channels.models().find(model => model.channelId === channel.id)?.id
  if (!reference) throw new Error('Missing selected model')
  f.availability.failed(f.defaultReference, 'authentication_required')
  const before = second.requests.length
  expect(chatStatus(reference, f.availability, f.channels)).toEqual({ model: 'shared', channel: 'Selected Chat', state: 'listed', retryAt: null })
  expect(second.requests).toHaveLength(before)
  f.channels.remove(channel.id, 1)
  expect(chatStatus(reference, f.availability, f.channels).state).toBe('channel_unavailable')
})

it('makes creation retries idempotent and invalidates old routes after a transport edit without changing the saved Chat model', async () => {
  const f = await fixture(), second = await api()
  const input = apiChannelInputSchema.parse({ createId: randomUUID(), name: 'Second', baseURL: second.baseURL, apiKey: 'old-key', enabled: true })
  const channel = f.channels.save(input)
  expect(f.channels.save(input).id).toBe(channel.id)
  expect(f.channels.views()).toHaveLength(2)
  await f.channels.refresh(channel.id); f.channels.select(channel.id, 1, ['shared'])
  const reference = f.channels.models().find(model => model.channelId === channel.id)?.id
  if (!reference) throw new Error('Missing selected model')
  f.store.saveSettings({ ...f.store.settings(), chatInference: { ...f.store.settings().chatInference, chat: { model: reference, reasoning: { mode: 'default' } } } })
  const changed = f.channels.save(apiChannelInputSchema.parse({ id: channel.id, revision: 1, name: 'Second',
    baseURL: second.baseURL, apiKey: 'new-key', enabled: true }))
  expect(changed.revision).toBe(2)
  expect(f.channels.route(reference)).toBeNull()
  expect(f.store.settings().chatInference.chat.model).toBe(reference)
  expect(() => f.availability.check(reference)).toThrow(ModelUnavailable)
  expect(() => f.availability.check(f.defaultReference)).not.toThrow()
  expect(() => f.channels.select(channel.id, 1, ['shared'])).toThrow('Reload API management')
})

it('coalesces directory reads and rejects a late result after endpoint or key replacement', async () => {
  const f = await fixture(), second = await api()
  const channel = f.add(second.baseURL), gate = second.pause()
  const first = f.channels.refresh(channel.id), duplicate = f.channels.refresh(channel.id)
  expect(duplicate).toBe(first)
  try {
    await gate.started
    f.channels.save(apiChannelInputSchema.parse({ id: channel.id, revision: 1, name: channel.name,
      baseURL: second.baseURL, apiKey: 'replacement-key', enabled: true }))
  } finally { gate.release() }
  await expect(first).rejects.toMatchObject({ code: 'API_CHANNEL_CHANGED' })
  expect(f.channels.views().find(view => view.id === channel.id)?.knownModels).toEqual([])
  expect(second.requests).toHaveLength(1)
})

it('continues independent directory refreshes after one provider rejects authentication and makes no completion probes', async () => {
  const f = await fixture(), second = await api(), third = await api()
  const failed = f.add(second.baseURL), healthy = f.add(third.baseURL, 'Third')
  second.status(401)
  const discovery = new ChannelDiscovery(f.channels, f.availability, () => false)
  try { await discovery.poll() } finally { await discovery.close() }
  expect(f.channels.views().find(view => view.id === failed.id)?.directoryError).toBe('authentication_required')
  expect(f.channels.views().find(view => view.id === healthy.id)?.knownModels).toEqual(['shared', 'extra'])
  expect(second.requests).toHaveLength(1)
  expect([...f.upstream.requests, ...second.requests, ...third.requests].every(request => request.path.endsWith('/models'))).toBe(true)
})

it('supports APIs without keys, removes credentials and admits only opted-in model choices through console settings', async () => {
  const f = await fixture(), second = await api()
  const channel = f.add(second.baseURL, 'Keyless', '')
  await f.channels.refresh(channel.id)
  expect(second.requests[0]?.authorization).toBeUndefined()
  f.channels.select(channel.id, 1, ['shared'])
  const choice = f.channels.models().find(model => model.channelId === channel.id)
  if (!choice) throw new Error('Missing selected model')
  const service = new ConsoleService(f.store, { availability: f.availability,
    status: { connected: false, onebotPort: null, enabled: false, maintenanceActive: false } }, Date.now, undefined, f.channels)
  await service.saveModelSettings({ revision: f.store.settingsRevision(), value: { chatInference: { ...f.store.settings().chatInference, chat: { model: choice.id, reasoning: { mode: 'default' } } }, chatRequestBudget: f.store.settings().chatRequestBudget } })
  expect((await service.modelSettings()).projectModels).toContainEqual(choice)
  await service.apiRemove({ id: channel.id, revision: 1 })
  expect(f.channels.route(choice.id)).toBeNull()
  expect(f.store.settings().chatInference.chat.model).toBe(choice.id)
  expect(f.channels.views()).toHaveLength(1)
})

it('does not forward a saved credential to a changed endpoint without an explicitly supplied key', async () => {
  const f = await fixture(), second = await api(), third = await api()
  const channel = f.add(second.baseURL)
  f.channels.save(apiChannelInputSchema.parse({ id: channel.id, revision: 1, name: channel.name,
    baseURL: third.baseURL, enabled: true }))
  await f.channels.refresh(channel.id)
  expect(third.requests[0]?.authorization).toBeUndefined()
  expect(f.channels.views().find(view => view.id === channel.id)?.hasKey).toBe(false)
  expect(JSON.stringify(f.metadata.read('role.api-channels'))).not.toContain('fixture-second-key')
})
