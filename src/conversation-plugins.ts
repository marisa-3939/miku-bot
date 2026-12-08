/** Controller-owned command admission shared by application-delivered conversation plugins. */
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Store, ConversationMessage, Segment } from './store.ts'
import { PluginRegistry, type ManagedPlugin } from './plugin-registry.ts'

export interface CommandContext { message: ConversationMessage; enabled: boolean; config: Record<string, unknown> }
export interface ConversationPlugin extends ManagedPlugin {
  readonly commands: readonly string[]
  intercept(context: CommandContext, command: string): { notice: string }
}
/** Only literal standalone text and an optional mention of this bot can invoke a command. */
export function commandText(segments: readonly Segment[], bot: string): string | null {
  if (segments.some(segment => segment.type !== 'text' && !(segment.type === 'at' && String(segment.data.qq) === bot))) return null
  return segments.filter(segment => segment.type === 'text').map(segment => String(segment.data.text ?? '')).join('').trim()
}
export class ConversationPlugins extends PluginRegistry<ConversationPlugin> {
  constructor(store: Store) { super(store, 'conversation', 'PLUGIN') }
  override register(plugin: ConversationPlugin): () => void {
    for (const command of plugin.commands) {
      z.string().regex(/^\/[^\s/]+$/u).parse(command)
      if ([...this.entries.values()].some(entry => entry.plugin.commands.includes(command))) throw new BotError('PLUGIN_COMMAND_CONFLICT', command)
    }
    if (new Set(plugin.commands).size !== plugin.commands.length) throw new BotError('PLUGIN_COMMAND_CONFLICT', plugin.id)
    return super.register(plugin)
  }
  matches(segments: readonly Segment[], bot: string): boolean {
    const text = commandText(segments, bot)
    return text !== null && [...this.entries.values()].some(entry => entry.plugin.commands.includes(text))
  }
  /** Called in the incoming message transaction. Fixed feedback uses normal durable delivery. */
  consume(message: ConversationMessage): { notice: string } | null {
    const text = commandText(message.segments, message.selfId)
    const entry = [...this.entries.values()].find(entry => text !== null && entry.plugin.commands.includes(text))
    if (!entry || text === null) return null
    const old = this.store.db.prepare('SELECT result FROM conversation_plugin_commands WHERE conversation=? AND message=?').get(message.conversation, message.id)
    if (old) return z.object({ notice: z.string() }).strict().parse(JSON.parse(String(old.result)))
    const saved = this.saved(entry.plugin.id)
    const result = entry.plugin.intercept({ message, enabled: saved.enabled && entry.state === 'running', config: saved.config }, text)
    this.store.db.prepare('INSERT INTO conversation_plugin_commands VALUES(?,?,?,?,?)').run(message.conversation, message.id, entry.plugin.id, this.store.contextEpoch(message.conversation), JSON.stringify(result))
    this.store.db.prepare("INSERT INTO plugin_hidden_messages VALUES(?,?,NULL,'command')").run(message.conversation, message.id)
    return result
  }
}
const owners = new WeakMap<Store, ConversationPlugins>()
export function pluginsFor(store: Store): ConversationPlugins {
  let value = owners.get(store)
  if (!value) { value = new ConversationPlugins(store); owners.set(store, value) }
  return value
}
