/** Built-in adapter plugins provide conversation services through one controller-owned registry. */
import { randomUUID } from 'node:crypto'
import { lstat, unlink, readdir, rmdir } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'
import { BotError } from './config.ts'
import { Companion, internalConversation, type CompanionConfig, type ConversationService } from './companion.ts'
import type { ConversationId } from './chat-platform.ts'
import type { Store } from './store.ts'
import type { AttachmentStore } from './attachments.ts'
import type { ChatGenerator } from './chat-engine.ts'
import { EventMemory } from './event-memory.ts'
import { behaviorFor } from './behavior.ts'

/** Display and capability declaration for an application-delivered adapter. */
export interface AdapterPlugin {
  readonly defaultEnabled?: boolean
  /** Start a provider's external listener after its registry state permits admission. */
  activate?(config: unknown, open: (conversation: ConversationId, name: string) => ConversationService): Promise<void>
  /** Stop external admission and settle listener-owned operations. */
  deactivate?(): Promise<void>
  readonly id: string
  readonly name: string
  readonly version: number
  readonly capabilities: { debugConversations: boolean; attachments: boolean; audioOutput?: boolean; stickerClassification: boolean }
  readonly configuration: z.ZodObject
  /** Resolve one conversation service with a live input-authorization callback.
   * @param conversation - Controller-issued conversation identity.
   * @param available - Rechecked before input and tool continuation.
   * @returns A fresh provider instance without dispatched work.
   */
  create(conversation: ConversationId, available: () => boolean): ConversationService
  /** Admit persisted work after plugin startup completes.
   * @param service - Provider instance owned by this plugin.
   */
  start(service: ConversationService): void
  /** Cancel queued work and drain the instance before plugin disposal.
   * @param service - Provider instance to stop.
   * @returns Confirmed settlement of all instance-owned operations.
   */
  stop(service: ConversationService): Promise<void>
}
/** The internal provider has no external listener or independently owned Chat storage. */
export class InternalAdapterPlugin implements AdapterPlugin {
  readonly id = 'internal'
  readonly name = 'internal'
  readonly version = 1
  readonly capabilities = { debugConversations: true, attachments: true, audioOutput: true, stickerClassification: false }
  readonly configuration = z.object({}).strict()
  constructor(private store: Store, private attachments: AttachmentStore, private generate: ChatGenerator,
    private config: CompanionConfig) {}
  start(service: ConversationService): void { service.resume() }
  stop(service: ConversationService): Promise<void> { return service.stop() }
  create(conversation: ConversationId, available: () => boolean): ConversationService {
    return new Companion(this.store, this.attachments, this.generate, this.config, conversation, available)
  }
}

/** Registry owns plugin enablement, conversation admission and resumable permanent debug deletion. */
export class AdapterRegistry {
  private plugins = new Map<string, AdapterPlugin>()
  private services = new Map<string, ConversationService>()
  private transitions = new Map<string, Promise<void>>()
  private deletions = new Map<string, Promise<void>>()
  private runtime = new Map<string, 'running' | 'stopped' | 'starting' | 'stopping' | 'failed'>()
  private stopping = false
  constructor(private store: Store, private storageRoots: readonly string[] = [],
    private stopAnalysis: (conversation: string) => Promise<void> = async () => {}) {}
  /** Register one built-in provider; the returned disposer belongs to application teardown. */
  register(plugin: AdapterPlugin): () => void {
    if (this.plugins.has(plugin.id)) throw new BotError('ADAPTER_DUPLICATE', 'Adapter is already registered')
    this.plugins.set(plugin.id, plugin)
    this.store.db.prepare('INSERT OR IGNORE INTO adapter_plugins VALUES(?,?,?)').run(plugin.id, Number(plugin.defaultEnabled ?? true), '{}')
    return () => { this.plugins.delete(plugin.id) }
  }
  private plugin(id: string): AdapterPlugin {
    const plugin = this.plugins.get(id)
    if (!plugin) throw new BotError('ADAPTER_NOT_FOUND', 'Adapter does not exist')
    return plugin
  }
  private enabled(id: string): boolean { return this.store.db.prepare('SELECT enabled FROM adapter_plugins WHERE id=?').get(id)?.enabled === 1 }
  /** Check live authorization for generation, tool continuations and adapter input. */
  allowed(conversation: string): boolean {
    if (this.stopping) return false
    const row = this.store.db.prepare('SELECT adapter,state FROM companion_conversations WHERE id=?').get(conversation)
    return !!row && row.state === 'active' && this.enabled(String(row.adapter)) && this.runtime.get(String(row.adapter)) === 'running'
  }
  /** The primary provider is stable by identity while plugin instances can restart. */
  get main(): ConversationService | undefined { return this.services.get(internalConversation) }
  /** Browser-safe plugin declarations and separately reported runtime state. */
  list() {
    return [...this.plugins.values()].map(plugin => ({ id: plugin.id, name: plugin.name, version: plugin.version,
      capabilities: plugin.capabilities, enabled: this.enabled(plugin.id), state: this.runtime.get(plugin.id) ?? 'stopped',
      config: plugin.configuration.parse(JSON.parse(String(this.store.db.prepare('SELECT config FROM adapter_plugins WHERE id=?').get(plugin.id)?.config))) }))
  }
  /** Initialize registered providers and recover deletion jobs without dispatching deleted inputs. */
  async start(): Promise<void> {
    const main = this.plugin('internal').create(internalConversation, () => this.allowed(internalConversation))
    this.services.set(internalConversation, main)
    await main.initialize()
    for (const plugin of this.plugins.values()) await this.setEnabled(plugin.id, this.enabled(plugin.id))
    for (const row of this.store.db.prepare("SELECT id FROM conversation_deletions WHERE state<>'completed'").all()) this.launchDeletion(String(row.id))
  }
  /** Persist desired configuration before enabling or draining the provider.
   * @param id - Registered adapter identity.
   * @param enabled - Desired state.
   * @param config - Validated provider configuration, omitted when unchanged.
   */
  async setEnabled(id: string, enabled: boolean, config?: unknown): Promise<void> {
    if (this.stopping) throw new BotError('ADAPTER_STOPPED','Adapter admission has stopped')
    const plugin = this.plugin(id)
    if (this.transitions.has(id)) throw new BotError('ADAPTER_BUSY', 'Adapter is changing state')
    const current = this.store.db.prepare('SELECT enabled,config FROM adapter_plugins WHERE id=?').get(id)
    if (!current) throw new BotError('ADAPTER_CONFIGURATION', 'Adapter configuration is missing')
    const parsed = plugin.configuration.parse(config === undefined ? JSON.parse(String(current.config)) : config)
    if (this.runtime.get(id) === (enabled ? 'running' : 'stopped') && current?.enabled === Number(enabled)
      && JSON.stringify(parsed) === current.config) return
    this.store.db.prepare('UPDATE adapter_plugins SET enabled=?,config=coalesce(?,config) WHERE id=?').run(Number(enabled), JSON.stringify(parsed), id)
    if(!enabled)for(const row of this.store.db.prepare('SELECT id FROM companion_conversations WHERE adapter=?').all(id))
      behaviorFor(this.store)?.invalidateTimers(String(row.id))
    const previousState = this.runtime.get(id)
    this.runtime.set(id, enabled ? 'starting' : 'stopping')
    const operation = (async () => {
      try {
        await plugin.deactivate?.()
        for (const row of this.store.db.prepare('SELECT id FROM companion_conversations WHERE adapter=?').all(id)) {
          const conversation = String(row.id)
          if (!enabled || previousState !== undefined) await this.stopAnalysis(conversation)
          const existing = this.services.get(conversation) ?? plugin.create(conversation as ConversationId, () => this.allowed(conversation))
          if (!enabled || previousState !== undefined) await plugin.stop(existing)
          const service = enabled && previousState === undefined ? existing : plugin.create(conversation as ConversationId, () => this.allowed(conversation))
          this.services.set(conversation, service)
        }
        this.runtime.set(id, enabled ? 'running' : 'stopped')
        if (enabled) await plugin.activate?.(parsed, (conversation, name) => this.openExternal(id, conversation, name))
        if (enabled) for (const [conversation, service] of this.services)
          if (this.allowed(conversation) && this.store.db.prepare('SELECT adapter FROM companion_conversations WHERE id=?').get(conversation)?.adapter === id) plugin.start(service)
      } catch (error) { this.runtime.set(id, 'failed'); throw error }
    })()
    this.transitions.set(id, operation)
    try { await operation } finally { this.transitions.delete(id) }
  }
  private openExternal(id: string, conversation: ConversationId, name: string): ConversationService {
    const plugin = this.plugin(id)
    let service = this.services.get(conversation)
    if (service) return service
    const row = this.store.db.prepare('SELECT adapter FROM companion_conversations WHERE id=?').get(conversation)
    if (row && row.adapter !== id) throw new BotError('CONVERSATION_DENIED', 'Conversation belongs to another adapter')
    service = plugin.create(conversation, () => this.allowed(conversation))
    this.store.db.prepare('INSERT OR IGNORE INTO companion_conversations VALUES(?,?,?,?,?,?,?)')
      .run(conversation, id, JSON.stringify(service.emptyRegistration()), 'main', name, Date.now(), 'active')
    this.services.set(conversation, service); plugin.start(service)
    return service
  }
  /** List only the requested adapter's persistent conversation metadata. */
  conversations(id: string) {
    this.plugin(id)
    return this.store.db.prepare('SELECT id,kind,name,created_at createdAt,state FROM companion_conversations WHERE adapter=? ORDER BY kind DESC,created_at,id').all(id)
      .map(row => ({ id: String(row.id), kind: String(row.kind), name: String(row.name), createdAt: Number(row.createdAt), state: String(row.state),
        busy: this.services.get(String(row.id))?.busy ?? false,
        deletion: row.state === 'deleting' ? this.deletion(String(row.id)) : null }))
  }
  /** Create an empty independent debug conversation with a server-issued identity. */
  create(id: string, raw: unknown) {
    const plugin = this.plugin(id)
    const input = z.object({ name: z.string().trim().min(1).max(100) }).strict().parse(raw)
    if (!plugin.capabilities.debugConversations) throw new BotError('ADAPTER_CAPABILITY', 'Adapter does not support debug conversations')
    const conversation = `${id}:debug:${randomUUID()}` as ConversationId, createdAt = Date.now()
    const service = plugin.create(conversation, () => this.allowed(conversation))
    this.store.db.prepare('INSERT INTO companion_conversations(id,adapter,body,kind,name,created_at,state) VALUES(?,?,?,?,?,?,?)')
      .run(conversation, id, JSON.stringify(service.emptyRegistration()), 'debug', input.name, createdAt, 'active')
    this.services.set(conversation, service)
    return { id: conversation, kind: 'debug', name: input.name, createdAt, state: 'active' }
  }
  /** Resolve only an active conversation belonging to the selected adapter. */
  conversation(id: string, conversation: string): ConversationService {
    this.plugin(id)
    const row = this.store.db.prepare('SELECT adapter,state FROM companion_conversations WHERE id=?').get(conversation)
    if (!row) throw new BotError('CONVERSATION_GONE', 'Conversation was deleted or does not exist')
    if (row.adapter !== id) throw new BotError('CONVERSATION_DENIED', 'Conversation belongs to another adapter')
    if (row.state !== 'active') throw new BotError('CONVERSATION_DELETING', 'Conversation is being permanently deleted')
    const service = this.services.get(conversation)
    if (!service) throw new BotError('ADAPTER_UNAVAILABLE', 'Adapter has not finished starting')
    return service
  }
  /** Begin or resume one idempotent permanent deletion; main conversations are always protected. */
  remove(id: string, conversation: string) {
    this.plugin(id)
    const existing = this.store.db.prepare('SELECT * FROM conversation_deletions WHERE id=?').get(conversation)
    if (existing && existing.adapter !== id) throw new BotError('CONVERSATION_DENIED', 'Deletion belongs to another adapter')
    if (!existing) {
      const row = this.store.db.prepare('SELECT adapter,kind FROM companion_conversations WHERE id=?').get(conversation)
      if (!row || row.adapter !== id) throw new BotError('CONVERSATION_GONE', 'Conversation does not exist')
      if (row.kind !== 'debug') throw new BotError('MAIN_CONVERSATION_PROTECTED', 'The main conversation cannot be deleted')
      this.store.transaction(() => {
        this.store.db.prepare("UPDATE companion_conversations SET state='deleting' WHERE id=?").run(conversation)
        this.store.db.prepare("INSERT INTO conversation_deletions VALUES(?,?,'pending',NULL,?,NULL)").run(conversation, id, Date.now())
      })
    }
    this.launchDeletion(conversation)
    return this.deletion(conversation)
  }
  /** Return durable deletion progress without retained message content. */
  deletion(conversation: string, adapter?: string) {
    const row = this.store.db.prepare('SELECT id,adapter,state,error FROM conversation_deletions WHERE id=?').get(conversation)
    if (!row) throw new BotError('DELETION_NOT_FOUND', 'Deletion does not exist')
    if (adapter !== undefined) {
      this.plugin(adapter)
      if (row.adapter !== adapter) throw new BotError('CONVERSATION_DENIED', 'Deletion belongs to another adapter')
    }
    return { id: String(row.id), state: String(row.state), error: row.error === null ? null : String(row.error) }
  }
  private launchDeletion(conversation: string): void {
    if (this.deletions.has(conversation) || this.deletion(conversation).state === 'completed') return
    const operation = this.purge(conversation).catch(error => {
      this.store.db.prepare("UPDATE conversation_deletions SET state='failed',error=? WHERE id=?")
        .run(error instanceof BotError ? error.code : 'DELETION_FAILED', conversation)
    }).finally(() => { this.deletions.delete(conversation) })
    this.deletions.set(conversation, operation)
  }
  private async purge(conversation: string): Promise<void> {
    await this.stopAnalysis(conversation)
    this.store.db.prepare("UPDATE conversation_deletions SET state='running',error=NULL WHERE id=?").run(conversation)
    await this.services.get(conversation)?.stop()
    for (const run of this.store.db.prepare('SELECT execution_id FROM conversation_runs WHERE conversation=?').all(conversation)) {
      const checkpoint = this.store.getMeta<{state:string} | null>(`role.execution.${String(run.execution_id)}`, null)
      if (checkpoint && !['completed','failed'].includes(checkpoint.state)) throw new BotError('DELETION_EXECUTION_UNKNOWN', 'Agent execution requires inspection')
      const process = this.store.getMeta<{ closed: boolean } | null>(`role.process.${String(run.execution_id)}`, null)
      if (process !== null && !process.closed) throw new BotError('DELETION_PROCESS_UNKNOWN', 'Execution shutdown requires inspection')
    }
    const files = this.store.db.prepare('SELECT path,root,directory FROM conversation_files WHERE conversation=?').all(conversation)
    for (const file of files) {
      const path = String(file.path), root = String(file.root), child = relative(resolve(root), resolve(path))
      if (!this.storageRoots.some(allowed => resolve(allowed) === resolve(root)))
        throw new BotError('DELETION_ROOT', 'Owned file root is not configured for this controller')
      const rootInfo = await lstat(root).catch(error => { if (error.code === 'ENOENT') return null; throw error })
      if (rootInfo?.isSymbolicLink()) throw new BotError('DELETION_LINK', 'Owned storage root is a link')
      if (!isAbsolute(path) || !isAbsolute(root) || !child || child.startsWith('..') || isAbsolute(child))
        throw new BotError('DELETION_PATH', 'Owned file escaped its declared storage directory')
      let current = resolve(root)
      for (const part of child.split(/[\\/]/).slice(0, -1)) {
        current = resolve(current, part)
        const info = await lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error })
        if (info?.isSymbolicLink()) throw new BotError('DELETION_LINK', 'Owned file traverses a link')
      }
      try {
        const info = await lstat(path)
        if (info.isSymbolicLink()) throw new BotError('DELETION_FILE', 'Owned file is a link')
        if (file.directory === 1 && info.isDirectory()) await removeOwnedDirectory(path)
        else if (info.isFile()) await unlink(path)
        else throw new BotError('DELETION_FILE', 'Owned file type changed')
      } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
    }
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE calls SET body='{\"contentDeleted\":true}' WHERE id IN (SELECT call_id FROM conversation_calls WHERE conversation=?)").run(conversation)
      this.store.db.prepare('UPDATE call_retry SET dirty=0 WHERE call_id IN (SELECT call_id FROM conversation_calls WHERE conversation=?)').run(conversation)
      this.store.db.prepare('UPDATE conversation_calls SET purged=1 WHERE conversation=?').run(conversation)
      this.store.db.prepare('DELETE FROM meta WHERE key IN (SELECT key FROM conversation_meta WHERE conversation=?)').run(conversation)
      for (const key of [`context.epoch.${conversation}`, `chat.seed.${conversation}`, `chat.projection-budget.v1.${conversation}`])
        this.store.db.prepare('DELETE FROM meta WHERE key=?').run(key)
      this.store.db.prepare('DELETE FROM sticker_variants WHERE namespace=?').run(`debug:${conversation}`)
      this.store.db.prepare('DELETE FROM sticker_fingerprints WHERE entry IN (SELECT id FROM sticker_entries WHERE namespace=?)').run(`debug:${conversation}`)
      this.store.db.prepare('DELETE FROM sticker_entries WHERE namespace=?').run(`debug:${conversation}`)
      this.store.db.prepare('DELETE FROM sticker_occurrences WHERE conversation=?').run(conversation)
      for (const table of ['behavior_decisions','behavior_opportunities','messages','tasks','attachments','chat_windows','chat_window_entries','chat_window_memories','window_refresh_groups','chat_projections','chat_turns','chat_jobs','chat_memory','chat_refreshes','chat_deliveries','companion_receipts','companion_events','conversation_runs','conversation_meta','conversation_files'])
        this.store.db.prepare(`DELETE FROM ${table} WHERE conversation=?`).run(conversation)
      this.store.db.prepare('DELETE FROM audit WHERE json_extract(body,\'$.conversation\')=?').run(conversation)
      for (const table of ['conversation_plugin_commands','story_sessions','plugin_hidden_messages','context_overrides','chat_window_frames']) this.store.db.prepare(`DELETE FROM ${table} WHERE conversation=?`).run(conversation)
      this.store.db.prepare('DELETE FROM companion_conversations WHERE id=?').run(conversation)
      new EventMemory(this.store).clearDebug(conversation)
      this.store.db.prepare('DELETE FROM memory_contexts WHERE conversation=?').run(conversation)
      this.store.db.prepare("UPDATE conversation_deletions SET state='completed',finished_at=? WHERE id=?").run(Date.now(), conversation)
      this.store.audit('debug_conversation_deleted', { id: conversation })
    })
    this.services.delete(conversation)
  }
  /** Resume only enabled active conversations while maintenance owns admission. */
  resumeWaiting(eligible: (model: string) => boolean): void {
    for (const [id, service] of this.services) if (this.allowed(id)) service.resumeWaiting(eligible)
  }
  /** Wake durable controller-created opportunities on admitted conversations. */
  /** Wake only one registered conversation for an owned mode transition. */
  wakeConversation(conversation:string):void { if(this.allowed(conversation))this.services.get(conversation)?.wakePending() }
  wakeBehavior(): void { for (const [id,service] of this.services) if (this.allowed(id)) service.resume() }
  /** Whether any provider owns admitted conversation work. */
  get busy(): boolean { return [...this.services.values()].some(service => service.busy) }
  /** Close input and execution authorization synchronously before waiting for cancellation. */
  stopAdmission(): void { this.stopping = true }
  /** Drain plugins and admitted deletions before SQLite closes. */
  async close(): Promise<void> {
    this.stopAdmission()
    await Promise.allSettled(this.transitions.values())
    await Promise.all([...this.plugins.values()].map(plugin => plugin.deactivate?.()))
    await Promise.all([...this.services.values()].map(service => service.close()))
    await Promise.all(this.deletions.values())
  }
}

/** Recursively remove an already validated, session-owned regular directory without following links. */
async function removeOwnedDirectory(path: string): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = resolve(path, entry.name)
    const info = await lstat(child)
    if (info.isSymbolicLink()) throw new BotError('DELETION_LINK', 'Session contains a link; inspect before deletion')
    if (info.isDirectory()) await removeOwnedDirectory(child)
    else if (info.isFile()) await unlink(child)
    else throw new BotError('DELETION_FILE', 'Session contains an unsupported file')
  }
  await rmdir(path)
}
