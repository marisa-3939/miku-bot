/** Shared lifecycle and revisioned configuration for application-delivered plugins. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError } from './config.ts'

export interface ManagedPlugin {
  readonly id: string
  readonly version: number
  readonly name: string
  readonly summary: string
  readonly description: string
  readonly configuration: z.ZodObject
  readonly information?: Readonly<Record<string, string>>
  readonly defaults: Record<string, unknown>
  readonly enabledByDefault?: boolean
  readonly fields: readonly { key: string; label: string; type: 'string' | 'number' | 'boolean' | 'scenes' | 'conversations'; secret?: boolean; min?: number; max?: number; step?: number }[]
  activate?(config: Record<string, unknown>): Promise<void>
  deactivate?(): Promise<void>
}
const savedSchema = z
  .object({ revision: z.number().int().nonnegative(), enabled: z.boolean(), config: z.record(z.string(), z.unknown()) })
  .strict()
export type PluginEntry<P extends ManagedPlugin> = {
  plugin: P
  active: number
  state: 'running' | 'stopped' | 'starting' | 'stopping' | 'failed'
  transition: Promise<void>
  drain?: () => void
}

/** Registry settings survive restart; stopping prevents admission before draining executions. */
export class PluginRegistry<P extends ManagedPlugin> {
  protected entries = new Map<string, PluginEntry<P>>()
  constructor(protected store: Store, private namespace = 'tool', private code = 'TOOL') {}
  /** Register an application-owned plugin; duplicate IDs fail at composition time. */
  register(plugin: P): () => void {
    if (this.entries.has(plugin.id)) throw new BotError(`${this.code}_DUPLICATE`, plugin.id)
    const config = plugin.configuration.parse(plugin.defaults)
    if (this.store.getMeta(`${this.namespace}.plugin.${plugin.id}`, null) === null)
      this.store.setMeta(`${this.namespace}.plugin.${plugin.id}`, { revision: 0, enabled: plugin.enabledByDefault ?? true, config })
    this.entries.set(plugin.id, { plugin, active: 0, state: 'stopped', transition: Promise.resolve() })
    return () => {
      const entry = this.entry(plugin.id)
      if (entry.active || entry.state !== 'stopped') throw new BotError(`${this.code}_NOT_DRAINED`, plugin.id)
      this.entries.delete(plugin.id)
    }
  }
  protected entry(id: string): PluginEntry<P> {
    const entry = this.entries.get(id)
    if (!entry) throw new BotError(`${this.code}_NOT_FOUND`, id)
    return entry
  }
  protected saved(id: string) {
    return savedSchema.parse(this.store.getMeta(`${this.namespace}.plugin.${id}`, null))
  }
  /** Start all enabled installed plugins, retaining failures for management inspection. */
  async start(): Promise<void> {
    for (const id of this.entries.keys()) await this.reconcile(id)
  }
  private reconcile(id: string): Promise<void> {
    const entry = this.entry(id)
    entry.transition = entry.transition.then(async () => {
      try {
        if (entry.active) {
          entry.state = 'stopping'
          await new Promise<void>((resolve) => {
            entry.drain = resolve
          })
        }
        if (entry.state !== 'stopped') await entry.plugin.deactivate?.()
        const saved = this.saved(id)
        entry.state = saved.enabled ? 'starting' : 'stopped'
        if (saved.enabled) {
          await entry.plugin.activate?.(entry.plugin.configuration.parse(saved.config))
          entry.state = 'running'
        }
      } catch (error) {
        entry.state = 'failed'
        this.store.audit(`${this.namespace}_lifecycle_failed`, { id, error: error instanceof Error ? error.name : 'TOOL_LIFECYCLE_FAILED' })
      }
    })
    return entry.transition
  }
  /** List public metadata without exposing configuration or secrets. */
  list() {
    return [...this.entries.values()]
      .sort((a, b) => a.plugin.id.localeCompare(b.plugin.id))
      .map(({ plugin, state }) => ({
        id: plugin.id,
        version: plugin.version,
        name: plugin.name,
        summary: plugin.summary,
        state,
        revision: this.saved(plugin.id).revision,
        enabled: this.saved(plugin.id).enabled,
        configurable: plugin.fields.length > 0
      }))
  }
  /** Read redacted configuration and its declarative editor fields. */
  configuration(id: string) {
    const entry = this.entry(id),
      saved = this.saved(id)
    return {
      ...saved,
      config: Object.fromEntries(
        Object.entries(saved.config).filter(
          ([key]) => !entry.plugin.fields.some((field) => field.key === key && field.secret)
        )
      ),
      information: entry.plugin.information ?? {},
      fields: entry.plugin.fields
    }
  }
  /** Validate and commit a revisioned change before starting its serialized transition. */
  change(id: string, raw: unknown) {
    const input = z
      .object({
        revision: z.number().int(),
        enabled: z.boolean().optional(),
        config: z.record(z.string(), z.unknown()).optional()
      })
      .strict()
      .parse(raw)
    const entry = this.entry(id),
      saved = this.saved(id)
    if (input.revision !== saved.revision) throw new BotError(`${this.code}_SETTINGS_CONFLICT`, 'Reload tool settings')
    const config = entry.plugin.configuration.parse(
      input.config === undefined ? saved.config : { ...saved.config, ...input.config }
    )
    this.store.setMeta(`${this.namespace}.plugin.${id}`, {
      revision: saved.revision + 1,
      enabled: input.enabled ?? saved.enabled,
      config
    })
    entry.state = 'stopping'
    void this.reconcile(id)
    return this.list().find((item) => item.id === id)!
  }
  /** Drain every active invocation before application storage closes. */
  async close(): Promise<void> {
    for (const entry of this.entries.values()) {
      entry.state = 'stopping'
      await entry.transition
      if (entry.active)
        await new Promise<void>((resolve) => {
          entry.drain = resolve
        })
      await entry.plugin.deactivate?.()
      entry.state = 'stopped'
    }
  }
}