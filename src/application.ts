import { StoryRuntime } from './story-runtime.ts'
import { pluginsFor } from './conversation-plugins.ts'
import { storyPaused } from './story-state.ts'
/** The native controller owns internal chat, durable state and model credentials. */
import { join, isAbsolute } from 'node:path'
import { z } from 'zod'
import { Store } from './store.ts'
import { SqliteMetadata } from './metadata.ts'
import { availabilityConfigSchema } from './model-state.ts'
import { ModelScheduler } from './scheduler.ts'
import { gatewayClientConfigSchema } from './gateway-client.ts'
import { CountedInference } from './counted-inference.ts'
import { ApiChannels } from './api-channels.ts'
import { ChannelAvailability, ChannelDiscovery } from './channel-runtime.ts'
import { AgentRunner, agentConfigSchema } from './agent-runner.ts'
import { RoleDispatcher } from './role-dispatcher.ts'
import { AttachmentStore } from './attachments.ts'
import { type ConversationService, companionConfigSchema } from './companion.ts'
import { createChatGenerator } from './chat-agent.ts'
import { BotError } from './config.ts'
import { AdapterRegistry, InternalAdapterPlugin } from './adapter-registry.ts'
import { PersonaRuntime } from './persona-runtime.ts'
import { WindowRefresh, windowRefreshFor } from './window-refresh.ts'
import { reportMaintenanceFailure } from './maintenance-report.ts'
import { MemoryRuntime } from './memory-runtime.ts'
import { BehaviorRuntime } from './behavior.ts'
import { ManagedServices, servicesConfigSchema } from './managed-services.ts'
import { toolsFor } from './tool-registry.ts'
import { installChatTools } from './chat-tools.ts'
import { QqAdapter } from './qq-adapter.ts'
import { StickerCache, StickerRuntime } from './stickers.ts'

/** Only the internal adapter and native Chat runtime can be selected. */
export const applicationConfigSchema = z.object({
  dataDirectory: z.string().refine(isAbsolute), database: z.string().refine(isAbsolute),
  databaseBusyTimeoutMs: z.number().int().min(0).max(60000).default(5000),
  adapter: z.literal('internal').default('internal'),
  companion: companionConfigSchema.prefault({}),
  services: servicesConfigSchema.prefault({}),
  gateway: gatewayClientConfigSchema.omit({ apiKey: true }), availability: availabilityConfigSchema,
  agent: agentConfigSchema,
  legacySessionRoots: z.array(z.string().refine(isAbsolute)).default([]),
  maxToolCalls: z.number().int().min(1).max(8), maintenanceMs: z.number().int().positive(),
}).strict()

/** One application owns one Chat dispatcher and no autonomous code execution services. */
export class Application {
  readonly store: Store
  readonly metadata: SqliteMetadata
  readonly availability: ChannelAvailability
  readonly apiChannels: ApiChannels
  readonly scheduler: ModelScheduler
  readonly inference: CountedInference
  readonly adapters: AdapterRegistry
  readonly services: ManagedServices
  memory: MemoryRuntime | undefined
  qq: QqAdapter | undefined
  stickers: StickerRuntime | undefined
  /** Current main conversation provider, including after plugin restart. */
  get companion(): ConversationService | undefined { return this.adapters.main }
  private unregister: (() => void)[] = []
  private discovery: ChannelDiscovery
  private config: z.infer<typeof applicationConfigSchema>
  private dispatcher: RoleDispatcher | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private maintenance: Promise<void> | undefined
  private memoryMaintenance: Promise<void> | undefined
  private started = false
  private stopped = false
  private closing: Promise<void> | undefined

  constructor(config: z.input<typeof applicationConfigSchema>, credentials: { gatewayKey: string },
    private releaseInstance?: () => Promise<void>) {
    this.config = applicationConfigSchema.parse(config)
    z.string().min(1).parse(credentials.gatewayKey)
    this.store = new Store(this.config.database, this.config.databaseBusyTimeoutMs)
    this.services = new ManagedServices(this.store, this.config.services)
    this.adapters = new AdapterRegistry(this.store, [join(this.config.dataDirectory, 'attachments'), ...this.config.legacySessionRoots],
      conversation => this.stickers?.cancelConversation(conversation) ?? Promise.resolve())
    this.metadata = new SqliteMetadata(this.store.db)
    this.store.setMeta('role.local-runtime', this.config.agent.runtimeVersion)
    const settings = this.store.settings()
    const configuredModels = [...new Set(Object.values(settings.chatInference).map(choice => choice.model ?? settings.chatInference.chat.model).filter((model): model is string => model !== null))]
    this.apiChannels = new ApiChannels(this.metadata, this.config.gateway,
      { baseURL: this.config.gateway.gatewayURL, apiKey: credentials.gatewayKey, models: configuredModels })
    this.availability = new ChannelAvailability(this.metadata, this.apiChannels, configuredModels, this.config.availability)
    this.scheduler = new ModelScheduler(this.availability)
    this.inference = new CountedInference(this.scheduler, { ...this.config.gateway, apiKey: credentials.gatewayKey }, this.apiChannels)
    this.discovery = new ChannelDiscovery(this.apiChannels, this.availability,
      () => this.scheduler.busy || this.adapters.busy)
  }

  /** Start local Chat and background model availability discovery.
 * @returns Zero; the internal adapter has no external listener.
   */
  story: StoryRuntime | undefined
  persona: PersonaRuntime | undefined
  behavior: BehaviorRuntime | undefined
  async start(): Promise<number> {
    if (this.started || this.stopped) throw new BotError('APP_LIFECYCLE', 'Controller cannot start twice')
    this.started = true
    try {
      await installChatTools(this.store)
      this.dispatcher = new RoleDispatcher(this.availability,
        new AgentRunner(this.metadata, this.inference, this.config.agent),
        Array.from({length:5}, () => new AgentRunner(this.metadata, this.inference, this.config.agent)))
      const attachments = new AttachmentStore(this.store, join(this.config.dataDirectory, 'attachments'))
      const stickerCache = new StickerCache(this.store, this.services)
      this.stickers = new StickerRuntime(this.store, this.metadata, attachments, this.dispatcher,
        conversation => this.adapters.allowed(conversation))
      this.memory = new MemoryRuntime(this.store, this.metadata, this.dispatcher,
        conversation => this.adapters.allowed(conversation) && this.store.settings().enabled && !storyPaused(this.store,conversation))
      new WindowRefresh(this.store,this.metadata,this.dispatcher,id=>this.adapters.allowed(id)&&this.store.settings().enabled&&!storyPaused(this.store,id),this.memory,this.config.gateway.maxRequestBytes)
      this.persona = new PersonaRuntime(this.store,this.metadata,this.dispatcher,id=>this.adapters.allowed(id)&&this.store.settings().enabled&&!storyPaused(this.store,id))
      this.story = new StoryRuntime(this.store,this.metadata,attachments,this.dispatcher,id=>this.adapters.allowed(id),id=>this.adapters.wakeConversation(id))
      await pluginsFor(this.store).start()
      const generate = createChatGenerator(this.store, this.metadata, attachments, this.dispatcher, this.config.maxToolCalls,
        conversation => this.adapters.allowed(conversation) && this.store.settings().enabled, this.memory, this.services, this.services)
      this.unregister.push(this.adapters.register(new InternalAdapterPlugin(this.store, attachments, generate, this.config.companion)))
      this.qq = new QqAdapter(this.store, attachments, generate, this.services, this.memory, stickerCache)
      this.unregister.push(this.adapters.register(this.qq))
      this.memory.notify = (platform, account, text) => this.qq!.notify(platform, account, text)
      this.behavior = new BehaviorRuntime(this.store,this.services,id => this.adapters.allowed(id),() => this.adapters.wakeBehavior())
      await this.services.start()
      this.memory.syncContexts()
      this.persona.bootstrap()
      await this.adapters.start()
      this.memory.syncContexts()
      this.persona.bootstrap()
      await this.discovery.poll()
      this.behavior.start()
      this.timer = setInterval(() => this.tick(), this.config.maintenanceMs)
      this.store.audit('controller_started', { adapter: 'internal', runtime: this.config.agent.runtimeVersion })
      return 0
    } catch (error) { await this.close(); throw error }
  }

  private tick(): void {
    if (this.stopped || this.maintenance) return
    this.maintenance = (async () => {
      await this.services.poll()
      this.story?.tick()
      this.stickers?.tick()
      this.persona?.tick()
      windowRefreshFor(this.store)?.tick()
      await this.behavior?.tick()
      await this.qq?.syncOnline(this.behavior?.status().sleep.state === 'sleeping')
      if (this.memory && !this.memoryMaintenance) {
        const memory = this.memory
        this.memoryMaintenance = (async () => { await memory.tick(); await this.services.index(memory.events) })()
          .catch(error => { reportMaintenanceFailure(this.store, error instanceof BotError ? error.code : 'MEMORY_MAINTENANCE_FAILED') })
          .finally(() => { this.memoryMaintenance = undefined })
      }
      await this.discovery.poll()
      this.adapters.resumeWaiting(model => {
        try { this.availability.check(model); return true }
        catch (error) { if (error instanceof Error) return false; throw error }
      })
    })().catch((error: unknown) => {
      reportMaintenanceFailure(this.store, error instanceof BotError ? error.code : 'MAINTENANCE_FAILED')
    }).finally(() => { this.maintenance = undefined })
  }

  /** Browser-safe application state; no retired execution service is instantiated. */
  get status() {
    return { connected: this.store.getMeta<{ connected: boolean }>('qq.connection', { connected: false }).connected, onebotPort: null, enabled: this.store.settings().enabled,
      maintenanceActive: this.maintenance !== undefined || this.memoryMaintenance !== undefined, adapter: 'internal' }
  }

  /** Retired API callers cannot reactivate code execution through stored settings. */
  requireEvolution(): never { throw new BotError('EVOLUTION_RETIRED', '自演化功能已退役') }

  /** Stop admission, cancel work and wait for owned processes before closing SQLite. */
  close(): Promise<void> { return this.closing ??= this.stop() }

  private async stop(): Promise<void> {
    this.stopped = true
    this.adapters.stopAdmission()
    if (this.timer) clearInterval(this.timer)
    this.memory?.close()
    const personaDrain = this.persona?.close()
    const refreshDrain = windowRefreshFor(this.store)?.close()
    const errors: unknown[] = []
    const drains = await Promise.allSettled([() => this.stickers?.close(), () => this.adapters.close(), () => this.behavior?.close()].map(async close => close()))
    for (const result of drains) if (result.status === 'rejected') errors.push(result.reason)
    for (const operation of [() => personaDrain, () => refreshDrain, () => this.maintenance, () => this.memoryMaintenance, () => this.discovery.close(),
      () => this.dispatcher?.close(), () => toolsFor(this.store).close(), () => pluginsFor(this.store).close(), () => this.services.close(), () => this.scheduler.close(),
      () => { for (const dispose of this.unregister) dispose() }]) {
      try { await operation() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Native Chat shutdown requires inspection')
    this.store.close()
    await this.releaseInstance?.()
  }
}
