import { pluginsFor } from './conversation-plugins.ts'
import { PersonaMemory } from './persona-memory.ts'
/** Password-free loopback console accepts same-origin JSON mutations and exposes no approval routes. */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { z } from 'zod'
import { toolsFor } from './tool-registry.ts'
import { previewChatPrompts } from './prompt-preview.ts'
import { usageQuerySchema } from './model-usage.ts'
import { BotError, chatSettingsWriteSchema, modelSettingsSchema } from './config.ts'
import type { ConsoleRemote } from './console-types.ts'
import type { AdapterRegistry } from './adapter-registry.ts'
import type { ConversationService } from './companion.ts'
import { conversationListSchema } from './console-history.ts'
import { presetWriteSchema, apiChannelInputSchema } from './api-channels.ts'
import type { Application } from './application.ts'
import { memoryApi } from './memory-api.ts'

/** Static bytes are preloaded by the controller; request paths never select host files. */
export interface ConsoleAsset { bytes: Buffer; mime: string }

/** Ordinary management binds 127.0.0.1; chat settings share the same local origin. */
export class ConsoleServer {
  private port = 0
  private stopping = false
  private closing: Promise<void> | undefined
  private pending = new Set<Promise<void>>()
  private server = createServer((req, res) => {
    if (this.stopping) { this.json(res,503,{error:'CONTROLLER_STOPPED'}); return }
    const pending = this.handle(req, res).catch((error: unknown) => {
      this.json(res, error instanceof BotError && error.code === 'CONVERSATION_GONE' ? 410
        : error instanceof BotError && ['ADAPTER_BUSY','CONVERSATION_DELETING','SETTINGS_CONFLICT','TOOL_SETTINGS_CONFLICT','PLUGIN_SETTINGS_CONFLICT','PERSON_MEMORY_CONFLICT'].includes(error.code) ? 409
        : error instanceof BotError || error instanceof z.ZodError ? 403 : 500,
        { ...(error instanceof BotError && error.code === 'PRESET_IN_USE' ? { references: error.message.split(', ') } : {}), error: error instanceof BotError ? error.code : error instanceof z.ZodError ? 'INVALID_INPUT' : 'INTERNAL_ERROR',
          ...(error instanceof z.ZodError ? { issues: error.issues.map(issue => ({ path: issue.path.join('.'),
            variable: issue.message.startsWith('Unknown prompt variable: ') ? issue.message.slice('Unknown prompt variable: '.length) : null })) } : {}) })
    }).finally(() => { this.pending.delete(pending) })
    this.pending.add(pending)
  })
  constructor(private remote: ConsoleRemote, private assets: ReadonlyMap<string, ConsoleAsset>, private maxBodyBytes: number,
    private companion?: () => ConversationService | undefined, private adapters?: AdapterRegistry, private application?: Application) {
    z.number().int().positive().parse(maxBodyBytes)
  }
  /** Bind only the normal console loopback origin; zero selects an isolated test port. */
  async start(port: number): Promise<number> {
    z.number().int().min(0).max(65535).parse(port)
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', () => { this.server.off('error', reject); resolve() })
    })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new BotError('CONSOLE_BIND', 'Console has no loopback listener')
    this.port = address.port
    return this.port
  }
  private json(res: ServerResponse, code: number, value: unknown): void {
    if (res.headersSent) { res.end(); return }
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  }
  private async body(req: IncomingMessage): Promise<unknown> {
    let bytes = 0
    const chunks: Buffer[] = []
    for await (const value of req) {
      if (!Buffer.isBuffer(value)) throw new BotError('BODY_ENCODING', 'Expected UTF-8 request bytes')
      bytes += value.length
      if (bytes > this.maxBodyBytes) throw new BotError('BODY_LIMIT', 'Request body exceeds configured limit')
      chunks.push(value)
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch (error) { throw new BotError('INVALID_JSON', 'Expected JSON request body', { cause: error }) }
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = `http://127.0.0.1:${this.port}`
    if (req.headers.host !== `127.0.0.1:${this.port}`) throw new BotError('HOST_DENIED', 'Use the normal console loopback origin')
    if (req.headers.origin && req.headers.origin !== origin) throw new BotError('ORIGIN_DENIED', 'Cross-origin requests are denied')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('cross-origin-opener-policy', 'same-origin')
    res.setHeader('content-security-policy', `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; font-src 'self' data:; connect-src 'self'; frame-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`)
    const url = new URL(req.url ?? '/', origin)
    if (/^\/api\/(?:memory|identities|services)(?:\/|$)/.test(url.pathname)) {
      if (!this.application) throw new BotError('MEMORY_UNAVAILABLE', 'Memory administration is not mounted')
      if (req.headers['sec-fetch-site'] === 'cross-site' || req.method !== 'GET' &&
        (req.headers.origin !== origin || !req.headers['content-type']?.startsWith('application/json')))
        throw new BotError('ORIGIN_DENIED', 'Memory administration requires same-origin JSON')
      if (url.pathname === '/api/services/shutdown' && req.method === 'POST') {
        z.object({}).strict().parse(await this.body(req))
        this.json(res, 202, { stopping: true })
        setImmediate(() => {
          void this.close().then(() => this.application!.close()).catch(error => {
            process.stderr.write(JSON.stringify({ code: 'CONTROLLER_STOP_UNKNOWN', error: error instanceof Error ? error.name : 'unknown' }) + '\n')
          })
        })
        return
      }
      this.json(res, 200, await memoryApi(this.application, req.method ?? '', url, req.method === 'GET' ? undefined : await this.body(req))); return
    }
    if (url.pathname.startsWith('/api/') && req.headers['sec-fetch-site'] === 'cross-site')
      throw new BotError('ORIGIN_DENIED', 'Cross-site console API requests are denied')
    if (/^\/api\/plugins(?:\/|$)/.test(url.pathname)) {
      if (!this.application) throw new BotError('PLUGINS_UNAVAILABLE','Plugins are unavailable')
      const registry = pluginsFor(this.application.store), parts = url.pathname.split('/').filter(Boolean), id = parts[2]
      if (req.method === 'GET' && parts.length === 4 && id === 'story-mode' && parts[3] === 'sessions') { this.json(res,200,this.application.story?.status() ?? []); return }
      if (parts.length > 4 || parts.length === 4 && parts[3] !== 'config') throw new BotError('PLUGIN_NOT_FOUND','Unknown plugin route')
      if (req.method === 'GET') { this.json(res,200,id ? registry.configuration(id) : registry.list()); return }
      if (req.method !== 'PATCH' || !id || parts.length !== 3) throw new BotError('PLUGIN_METHOD_DENIED','Unsupported plugin operation')
      if (req.headers.origin !== origin || !req.headers['content-type']?.startsWith('application/json')) throw new BotError('ORIGIN_DENIED','Plugin mutation requires same-origin JSON')
      this.json(res,200,registry.change(id,await this.body(req))); this.application.story?.tick(); return
    }
    if (/^\/api\/tools(?:\/|$)/.test(url.pathname)) {
      if (!this.application) throw new BotError('TOOLS_UNAVAILABLE', 'Tools are unavailable')
      const registry = toolsFor(this.application.store)
      const parts = url.pathname.split('/').filter(Boolean), id = parts[2]
      if (parts.length > 4 || parts.length === 4 && parts[3] !== 'config') throw new BotError('TOOL_NOT_FOUND','Unknown tool route')
      if (req.method === 'GET') { this.json(res,200,id ? registry.configuration(id) : registry.list()); return }
      if (req.method !== 'PATCH' || !id) throw new BotError('TOOL_METHOD_DENIED','Unsupported tool operation')
      if (req.headers.origin !== origin || !req.headers['content-type']?.startsWith('application/json')) throw new BotError('ORIGIN_DENIED','Tool mutation requires same-origin JSON')
      this.json(res,200,registry.change(id,await this.body(req))); return
    }
    if (url.pathname.startsWith('/api/adapters')) {
      if (!['GET','HEAD'].includes(req.method ?? '') && (req.headers.origin !== origin || !req.headers['content-type']?.startsWith('application/json')))
        throw new BotError('ORIGIN_DENIED', 'Adapter mutation requires same-origin JSON')
      await this.handleAdapters(req, res, url); return
    }
    if (url.pathname.startsWith('/api/companion/')) {
      if (req.method === 'POST' && (req.headers.origin !== origin || !req.headers['content-type']?.startsWith('application/json')))
        throw new BotError('ORIGIN_DENIED', 'Companion mutation requires same-origin JSON')
      await this.handleCompanion(req, res, url)
      return
    }
    if (req.method === 'GET' && url.pathname === '/' && this.assets.has('/dashboard')) {
      res.writeHead(302, { location: '/dashboard' }); res.end(); return
    }
    if (/^\/(?:api\/)?(?:tasks?|releases?|approvals?|approve|revoke|supervis(?:or|ion)|analy[sz]e|evolution|plugins?|napcat|docker|runtime|rollback|login|logout)(?:\/|$)/.test(url.pathname)) {
      this.json(res, 410, { error: 'EVOLUTION_RETIRED' }); return
    }
    if (/^\/old(?:\/|$)/.test(url.pathname)) { this.json(res, 404, { error: 'NOT_FOUND' }); return }
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const asset = this.assets.get(url.pathname)
      if (!asset) { this.json(res, 404, { error: 'NOT_FOUND' }); return }
      res.writeHead(200, { 'content-type': asset.mime, 'cache-control': 'no-store' }); res.end(asset.bytes); return
    }
    if (req.method === 'POST') {
      if (req.headers.origin !== origin || !req.headers['content-type']?.startsWith('application/json'))
        throw new BotError('ORIGIN_DENIED', 'Mutations require the console origin and JSON')
    }
    if (req.method === 'GET' && url.pathname === '/api/calls') {
      const query = z.object({ offset: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict()
        .parse(Object.fromEntries(url.searchParams))
      this.json(res, 200, await this.remote.calls(query)); return
    }
    if (req.method === 'GET' && url.pathname === '/api/call') {
      const id = z.string().min(1).max(256).parse(url.searchParams.get('id'))
      res.setHeader('content-disposition', `attachment; filename="model-call.json"`)
      this.json(res, 200, await this.remote.call(id)); return
    }
    if(req.method==='GET'&&url.pathname==='/api/persona-memory'){
      z.object({}).strict().parse(Object.fromEntries(url.searchParams))
      if(!this.application)throw new BotError('PERSONA_UNAVAILABLE','Persona runtime is unavailable')
      this.json(res,200,new PersonaMemory(this.application.store).status());return
    }
    if (req.method === 'GET' && url.pathname === '/api/chat-settings') { this.json(res, 200, await this.remote.chatSettings()); return }
    if (req.method === 'GET' && url.pathname === '/api/layer-monitor') {
      z.object({}).strict().parse(Object.fromEntries(url.searchParams))
      this.json(res, 200, await this.remote.layerMonitor()); return
    }
    if (req.method === 'GET' && url.pathname === '/api/model-settings') { this.json(res, 200, await this.remote.modelSettings()); return }
    if (req.method === 'GET' && url.pathname === '/api/conversations') { this.json(res, 200, await this.remote.conversations(conversationListSchema.parse(Object.fromEntries(url.searchParams)))); return }
    if (req.method === 'GET' && url.pathname.startsWith('/api/conversations/')) {
      const parts = url.pathname.split('/').map(decodeURIComponent), id = parts[3]!, operation = parts[4]
      if (parts.length !== 5) { this.json(res, 404, { error: 'NOT_FOUND' }); return }
      if (operation === 'history') {
        const query = z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).strict().parse(Object.fromEntries(url.searchParams))
        this.json(res, 200, await this.remote.history(id, query.before, query.limit)); return
      }
      if (operation === 'context') { this.json(res, 200, await this.remote.conversationContext(id)); return }
      if (operation === 'attachment') {
        const item = await this.remote.attachment(id, z.uuid().parse(url.searchParams.get('id')))
        res.writeHead(200, { 'content-type': /^image\/(png|jpeg|webp|gif)$/.test(item.mime) ? item.mime : 'application/octet-stream',
          'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(item.name)}`, 'cache-control': 'no-store' })
        res.end(item.bytes); return
      }
      this.json(res, 404, { error: 'NOT_FOUND' }); return
    }
    if (req.method === 'GET' && url.pathname === '/api/usage') {
      const query: Record<string, string | number> = Object.fromEntries(url.searchParams)
      for (const key of ['from', 'to', 'offset', 'limit']) if (typeof query[key] === 'string') query[key] = Number(query[key])
      this.json(res, 200, await this.remote.usage(usageQuerySchema.parse(query))); return
    }
    if (req.method === 'GET' && url.pathname === '/api/context') { this.json(res, 200, await this.remote.context(url.searchParams.get('conversation') ?? '')); return }
    if (req.method === 'GET' && url.pathname === '/api/image') {
      const image = await this.remote.image(url.searchParams.get('conversation') ?? '', url.searchParams.get('id') ?? '')
      res.writeHead(200, { 'content-type': image.mime, 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin' })
      res.end(image.bytes); return
    }
    if (req.method === 'POST') {
      const value = await this.body(req)
      switch (url.pathname) {
        case '/api/chat-settings/preview': this.json(res, 200, previewChatPrompts(value)); return
        case '/api/chat-settings': this.json(res, 200, await this.remote.saveChatSettings(chatSettingsWriteSchema.parse(value))); return
        case '/api/model-settings': await this.remote.saveModelSettings(z.object({ revision: z.number().int().nonnegative(), value: modelSettingsSchema }).strict().parse(value)); break
        case '/api/model-presets': this.json(res, 200, await this.remote.modelPresets(presetWriteSchema.parse(value))); return
        case '/api/channels/save': await this.remote.apiChannel(apiChannelInputSchema.parse(value)); break
        case '/api/channels/models': await this.remote.apiModels(z.object({ id: z.uuid(), revision: z.number().int().positive(),
          models: z.array(z.string().min(1).max(512)).max(2000) }).strict().parse(value)); break
        case '/api/channels/refresh': await this.remote.apiRefresh(z.object({ id: z.uuid() }).strict().parse(value).id); break
        case '/api/channels/remove': await this.remote.apiRemove(z.object({ id: z.uuid(), revision: z.number().int().positive() }).strict().parse(value)); break
        case '/api/feedback': await this.remote.feedback(z.object({ conversation: z.string(), messageId: z.string(), text: z.string() }).strict().parse(value)); break
        default: this.json(res, 404, { error: 'NOT_FOUND' }); return
      }
      this.json(res, 200, { ok: true }); return
    }
    this.json(res, 404, { error: 'NOT_FOUND' })
  }
  private async handleCompanion(req: IncomingMessage, res: ServerResponse, url: URL, selected?: ConversationService, operation?: string): Promise<void> {
    const service = selected ?? this.companion?.()
    if (!service) { this.json(res, 503, { error: 'COMPANION_UNAVAILABLE' }); return }
    const path = operation ?? url.pathname.slice('/api/companion/'.length)
    if (req.method === 'GET' && path === 'status') { this.json(res, 200, service.status()); return }
    if (req.method === 'GET' && path === 'history') {
      const before = url.searchParams.has('before') ? z.coerce.number().int().positive().parse(url.searchParams.get('before')) : undefined
      const limit = url.searchParams.has('limit') ? z.coerce.number().int().min(1).max(500).parse(url.searchParams.get('limit')) : undefined
      this.json(res, 200, service.history(before, limit)); return
    }
    if (req.method === 'GET' && path === 'attachment') {
      const item = await service.download(z.uuid().parse(url.searchParams.get('id')))
      const image = item.mime.startsWith('image/') || item.mime === 'audio/wav'
      res.writeHead(200, { 'content-type': image ? item.mime : 'application/octet-stream', 'cache-control': 'no-store',
        'cross-origin-resource-policy': 'same-origin',
        'content-disposition': `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(item.name)}` })
      res.end(item.bytes); return
    }
    if (req.method === 'GET' && path === 'events') {
      let cursor = z.coerce.number().int().nonnegative().parse(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0)
      const latest = service.status().cursor
      if (cursor > latest) cursor = 0
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.flushHeaders()
      let signature = ''
      const publish = () => {
        if (res.destroyed) return
        try {
          if (res.writableLength > this.maxBodyBytes) { res.destroy(); return }
          for (const event of service.events(cursor)) {
            cursor = Number(event.seq)
            res.write(`id: ${cursor}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`)
          }
          const status = service.status(), encoded = JSON.stringify(status)
          if (encoded !== signature) { signature = encoded; res.write(`event: status\ndata: ${encoded}\n\n`) }
          else res.write(': heartbeat\n\n')
        } catch (error) {
          res.end(`event: failure\ndata: ${JSON.stringify({ ...(error instanceof BotError && error.code === 'PRESET_IN_USE' ? { references: error.message.split(', ') } : {}), error: error instanceof BotError ? error.code : 'COMPANION_STREAM_FAILED' })}\n\n`)
        }
      }
      publish()
      const timer = setInterval(publish, service.config.eventPollMs)
      res.once('close', () => clearInterval(timer))
      return
    }
    if (req.method === 'POST') {
      const input = await this.body(req)
      if (service.status().adapter === 'qq' && ['send','upload','clear'].includes(path))
        throw new BotError('CHAT_ACCESS_DENIED', 'QQ conversation management is read-only')
      if (path === 'send') { this.json(res, 200, service.send(input)); return }
      if (path === 'upload') { this.json(res, 200, await service.upload(input)); return }
      if (path === 'cancel') { z.object({}).strict().parse(input); await service.cancel(); this.json(res, 200, { ok: true }); return }
    }
    this.json(res, 404, { error: 'NOT_FOUND' })
  }
  private async handleAdapters(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const registry = this.adapters
    if (!registry) { this.json(res, 503, { error: 'ADAPTERS_UNAVAILABLE' }); return }
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const id = parts[2]
    if (req.method === 'GET' && !id) { this.json(res, 200, registry.list()); return }
    if (!id) throw new BotError('ADAPTER_NOT_FOUND', 'Select an adapter')
    if (parts[3] === 'config') {
      if (req.method === 'GET') {
        const plugin = registry.list().find(plugin => plugin.id === id)
        if (!plugin) throw new BotError('ADAPTER_NOT_FOUND', 'Adapter does not exist')
        this.json(res, 200, plugin); return
      }
      if (req.method === 'PATCH') {
        const input = z.object({ enabled: z.boolean(), config: z.unknown().optional() }).strict().parse(await this.body(req))
        await registry.setEnabled(id, input.enabled, input.config); this.json(res, 200, registry.list()); return
      }
    }
    if (parts[3] === 'conversations') {
      const conversation = parts[4]
      if (!conversation && req.method === 'GET') { this.json(res, 200, registry.conversations(id)); return }
      if (!conversation && req.method === 'POST') { this.json(res, 201, registry.create(id, await this.body(req))); return }
      if (conversation && req.method === 'DELETE' && parts.length === 5) {
        z.object({}).strict().parse(await this.body(req)); this.json(res, 202, registry.remove(id, conversation)); return
      }
      if (conversation && req.method === 'GET' && parts[5] === 'deletion') { this.json(res, 200, registry.deletion(conversation, id)); return }
      if (conversation && parts[5]) { await this.handleCompanion(req, res, url, registry.conversation(id, conversation), parts[5]); return }
    }
    this.json(res, 404, { error: 'NOT_FOUND' })
  }
  /** Drain local HTTP resources and await their owned connections. */
  close(): Promise<void> {
    this.stopping = true
    return this.closing ??= (async () => {
      if (this.server.listening) {
        this.server.closeAllConnections()
        await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()))
      }
      await Promise.all(this.pending)
    })()
  }
}
