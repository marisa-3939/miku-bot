/** Application-delivered tools share admission, configuration and drain ownership. */
import { PluginRegistry, type ManagedPlugin } from './plugin-registry.ts'
import type { Store } from './store.ts'
import { BotError } from './config.ts'
import type { ChatToolContext } from './chat-tools.ts'
import type { ControlledTool } from './tool-batches.ts'

/** A bounded result-dependent transition to another tool batch. */
export interface ToolContinuation {
  readonly tools: readonly string[]
  readonly maximum: number
  readonly allowed: () => boolean
}
/** Plugins own their metadata, configuration and conversation-scoped implementation. */
export interface ToolPlugin extends ManagedPlugin {
  readonly bind?: (context: ChatToolContext) => ControlledTool | undefined
}
/** Tool invocations add per-effect authorization to the shared plugin lifecycle. */
export class ToolRegistry extends PluginRegistry<ToolPlugin> {
  /** Bind installed implementations to a frozen conversation without name branches in Chat. */
  bind(context: ChatToolContext): ControlledTool[] {
    return this.admit(
      [...this.entries.values()].flatMap((entry) => {
        const tool = entry.plugin.bind?.(context)
        return tool ? [tool] : []
      })
    )
  }
  /** Snapshot only enabled, running tools admitted by the conversation owner. */
  admit(definitions: readonly ControlledTool[]): ControlledTool[] {
    return definitions
      .filter(
        (tool) =>
          this.entries.has(tool.name) && this.saved(tool.name).enabled && this.entry(tool.name).state === 'running'
      )
      .map((tool) => {
        const revision = this.saved(tool.name).revision,
          entry = this.entry(tool.name)
        const authorize = (args: unknown) => {
          if (
            !this.saved(tool.name).enabled ||
            this.saved(tool.name).revision !== revision ||
            entry.state !== 'running'
          )
            throw new BotError('TOOL_STOPPED', tool.name)
          tool.authorize(args)
        }
        return {
          ...tool,
          description: entry.plugin.description,
          authorize,
          execute: async (args, invocation) => {
            authorize(args)
            entry.active++
            try {
              return await tool.execute(args, invocation)
            } finally {
              entry.active--
              if (!entry.active) {
                entry.drain?.()
                delete entry.drain
              }
            }
          }
        }
      })
  }
  /** Return trusted metadata for the frozen catalog and on-demand documentation. */
  describe(id: string): ToolPlugin {
    return this.entry(id).plugin
  }

}
const registries = new WeakMap<Store, ToolRegistry>()
/** Resolve the one tool registry owned by an open controller database. */
export function toolsFor(store: Store): ToolRegistry {
  let registry = registries.get(store)
  if (!registry) {
    registry = new ToolRegistry(store)
    registries.set(store, registry)
  }
  return registry
}
