import { afterEach, expect, it, vi } from 'vitest'
import { request as httpRequest } from 'node:http'
import { ConsoleServer } from '../../src/console-server.ts'
import type { ConsoleRemote } from '../../src/console-types.ts'

const servers: ConsoleServer[] = []
afterEach(async () => { for (const server of servers.splice(0)) await server.close() })
async function fixture() {
  const remote: ConsoleRemote = { layerMonitor: vi.fn(), chatSettings: vi.fn(), saveChatSettings: vi.fn(), saveModelSettings: vi.fn(), calls: vi.fn(), call: vi.fn(), modelSettings: vi.fn(), modelPresets: vi.fn(), conversations: vi.fn(), history: vi.fn(), conversationContext: vi.fn(), attachment: vi.fn(), context: vi.fn(async () => []), image: vi.fn(async () => ({ mime: 'image/png', bytes: Buffer.from('recorded-raster') })), feedback: vi.fn(),
    usage: vi.fn(), apiChannel: vi.fn(), apiModels: vi.fn(), apiRefresh: vi.fn(), apiRemove: vi.fn() }
  const server = new ConsoleServer(remote, new Map([['/', { bytes: Buffer.from('console'), mime: 'text/html' }]]), 65536)
  servers.push(server)
  const origin = `http://127.0.0.1:${await server.start(0)}`
  return { origin, remote, server }
}
it('drains admitted asynchronous HTTP work before close resolves',async()=>{
  const {origin,remote,server}=await fixture()
  let entered!:()=>void,release!:()=>void
  const ready=new Promise<void>(resolve=>{entered=resolve}),gate=new Promise<void>(resolve=>{release=resolve})
  vi.mocked(remote.modelSettings).mockImplementation(async()=>{entered();await gate;return {revision:1,value:{}} as Awaited<ReturnType<ConsoleRemote['modelSettings']>>})
  const request=fetch(origin+'/api/model-settings').catch(()=>undefined)
  await ready
  let closed=false
  const closing=server.close().then(()=>{closed=true})
  await new Promise<void>(resolve=>setImmediate(resolve))
  expect(closed).toBe(false)
  release();await closing;await request
  expect(closed).toBe(true)
})
it('serves management without passwords and retires evolution and approval routes', async () => {
  const { origin } = await fixture()
  const view = await fetch(`${origin}/api/model-settings`)
  expect(view.status).toBe(200)
  expect(view.headers.get('set-cookie')).toBeNull()
  for (const path of ['/api/tasks', '/api/tasks/pending', '/api/release', '/api/approvals', '/approve', '/api/supervisor', '/api/napcat/start']) {
    for (const method of ['GET', 'POST']) {
      const response = await fetch(origin + path, { method, headers: { origin, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) })
      expect(response.status).toBe(410)
      expect(await response.json()).toEqual({ error: 'EVOLUTION_RETIRED' })
    }
  }
  const foreign = await fetch(origin + '/api/settings', { method: 'POST', headers: { origin: 'http://foreign.invalid', 'content-type': 'application/json' }, body: '{}' })
  expect(foreign.status).toBe(403)
  for (const path of ['/old', '/old/', '/old/app.js', '/old/app.css', '/old/client.js', '/api/view']) {
    const retired = await fetch(origin + path, { redirect: 'manual' })
    expect(retired.status).toBe(404); expect(retired.headers.get('location')).toBeNull()
  }
  for (const path of ['/api/settings', '/api/clear']) expect((await fetch(origin + path, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
})

it('validates revision-bound chat and model writes and keeps previews free of controller mutations', async () => {
  const { origin, remote } = await fixture()
  const { settingsSchema, projectChatSettings } = await import('../../src/config.ts')
  const settings = settingsSchema.parse({}), value = projectChatSettings(settings)
  vi.mocked(remote.chatSettings).mockResolvedValue({ revision: 1, value, catalog: [] })
  vi.mocked(remote.saveChatSettings).mockResolvedValue({ revision: 2, value, catalog: [] })
  const post = (path: string, body: unknown) => fetch(origin + path, { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  expect((await fetch(origin + '/api/chat-settings')).status).toBe(200)
  const saved = await post('/api/chat-settings', { revision: 1, value })
  expect(saved.status).toBe(200)
  expect(await saved.json()).toMatchObject({ revision: 2 })
  expect((await post('/api/chat-settings', { revision: 1, value: { ...value, persona: 'retired' } })).status).toBe(403)
  expect((await post('/api/model-settings', { revision: 2, value: { chatInference: settings.chatInference, chatRequestBudget: 3 } })).status).toBe(200)
  expect((await post('/api/model-settings', { revision: 2, value: { chatInference: settings.chatInference, functionalPrompts: {} } })).status).toBe(403)
  const preview = await post('/api/chat-settings/preview', { value, scene: 'group' })
  expect(preview.status).toBe(200)
  const rendered = await preview.json()
  expect(rendered.history.map((item: { kind?: string; id?: string }) => item.kind ?? item.id)).toEqual([
    'conversation-history-placeholder','quote-material','person-material','selected-incoming-placeholder','emotion-state',
  ])
  const invalid = structuredClone(value)
  const block = invalid.chatPresets.presets[0]!.scenes.group.blocks.find(item => item.kind === 'builtin')!
  block.content = '{{unknown_variable}}'
  const rejected = await post('/api/chat-settings', { revision: 2, value: invalid })
  expect(rejected.status).toBe(403)
  expect(await rejected.json()).toMatchObject({ error: 'INVALID_INPUT', issues: [
    { path: 'value.chatPresets.presets.0.scenes.group.blocks.3.content', variable: 'unknown_variable' },
  ] })
  expect(remote.saveChatSettings).toHaveBeenCalledOnce()
  expect(remote.saveModelSettings).toHaveBeenCalledOnce()
})

it('serves raster bytes without caching and rejects cross-site image requests', async () => {
  const { origin } = await fixture()
  const path = `${origin}/api/image?conversation=owner&id=11111111-1111-4111-8111-111111111111`
  const image = await fetch(path)
  expect(image.status).toBe(200)
  expect(image.headers.get('content-type')).toBe('image/png')
  expect(image.headers.get('cache-control')).toBe('no-store')
  expect(image.headers.get('cross-origin-resource-policy')).toBe('same-origin')
  expect(await image.text()).toBe('recorded-raster')
  expect((await fetch(path, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
})

it('serves saved layers as a read-only no-store projection with the normal origin boundary', async () => {
  const { origin, remote } = await fixture()
  const { settingsSchema } = await import('../../src/config.ts')
  const { projectLayerMonitor } = await import('../../src/layer-monitor.ts')
  const view = projectLayerMonitor(settingsSchema.parse({}), 3, 123)
  vi.mocked(remote.layerMonitor).mockResolvedValue(view)
  const response = await fetch(origin + '/api/layer-monitor')
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual(view)
  expect((await fetch(origin + '/api/layer-monitor?conversation=private')).status).toBe(403)
  expect((await fetch(origin + '/api/layer-monitor', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
  expect((await fetch(origin + '/api/layer-monitor', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
  expect(remote.layerMonitor).toHaveBeenCalledOnce()
  expect(remote.saveChatSettings).not.toHaveBeenCalled()
})
it('rejects DNS rebinding hosts and unlisted filesystem paths', async () => {
  const { origin } = await fixture()
  const rebound = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(`${origin}/`, { headers: { host: 'evil.example' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
    req.on('error', reject); req.end()
  })
  expect(rebound).toBe(403)
  expect((await fetch(`${origin}/credentials/gateway-api-key.txt`)).status).toBe(404)
  const page = await fetch(`${origin}/`)
  expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  expect(await page.text()).toBe('console')
})
it('validates channel JSON and same-origin management before dispatching each mutation', async () => {
  const { origin, remote } = await fixture()
  const id = '11111111-1111-4111-8111-111111111111'
  for (const [path, body, method] of [
    ['/api/channels/save', { createId: id, name: 'Fixture', baseURL: 'http://127.0.0.1:8082/v1', enabled: true }, 'apiChannel'],
    ['/api/channels/models', { id, revision: 1, models: ['fixture'] }, 'apiModels'],
    ['/api/channels/refresh', { id }, 'apiRefresh'],
    ['/api/channels/remove', { id, revision: 1 }, 'apiRemove'],
  ] as const) {
    const post = (value: unknown, requestOrigin: string) => fetch(origin + path, { method: 'POST',
      headers: { origin: requestOrigin, 'content-type': 'application/json' }, body: JSON.stringify(value) })
    expect((await post(body, 'http://foreign.invalid')).status).toBe(403)
    expect((await post({ ...body, unexpected: true }, origin)).status).toBe(403)
    expect(remote[method]).not.toHaveBeenCalled()
    expect((await post(body, origin)).status).toBe(200)
    expect(remote[method]).toHaveBeenCalledOnce()
  }
})

it('serves paginated metadata and explicit complete-record downloads', async () => {
  const { origin, remote } = await fixture()
  vi.mocked(remote.calls).mockResolvedValue({ items: [], total: 0, offset: 3, limit: 2 })
  vi.mocked(remote.call).mockResolvedValue({ id: 'call', body: { complete: true } })
  const metadata = await fetch(`${origin}/api/calls?offset=3&limit=2`)
  expect(metadata.status).toBe(200)
  expect(remote.calls).toHaveBeenCalledWith({ offset: 3, limit: 2 })
  expect((await fetch(`${origin}/api/calls?limit=201`)).status).toBe(403)
  expect((await fetch(`${origin}/api/calls?path=secret`)).status).toBe(403)
  expect(remote.call).not.toHaveBeenCalled()
  const evidence = await fetch(`${origin}/api/call?id=call`)
  expect(evidence.headers.get('content-disposition')).toContain('attachment')
  expect(await evidence.json()).toEqual({ id: 'call', body: { complete: true } })
  expect(remote.call).toHaveBeenCalledWith('call')
})
