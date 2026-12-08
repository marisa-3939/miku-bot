import type { InferenceFunction, ResolvedInference } from './inference-config.ts'
/** Conversation-scoped medium-term summaries are committed with their refreshed conversation window. */
import { z } from 'zod'
import { renderPrompt, type FunctionalPrompts } from './functional-prompts.ts'
import type { Store } from './store.ts'
import type { NativeMessage } from './conversation-context.ts'

const range = z.object({ from: z.number().int().nonnegative(), through: z.number().int().nonnegative() }).strict()
const pack = range.extend({ text: z.string().min(1) }).strict()
/** Durable memory contains factual summaries and explicit ranges lost after exhausted retries. */
export const chatMemorySchema = z.object({ history: z.string().nullable(), recent: z.array(pack),
  gaps: z.array(range.extend({ reason: z.string() }).strict()) }).strict()
/** One conversation's memory; the database revision guards concurrent replacement. */
export type ChatMemory = z.infer<typeof chatMemorySchema>
/** Frozen refresh material passed to the controller's counted inference owner. */
export interface ChatMemoryRefresh {
  rows?: readonly { seq: number; message: import('./store.ts').ConversationMessage }[]
  inference?: Record<InferenceFunction, ResolvedInference> | undefined
  id: string
  conversation: string
  epoch: number
  from: number
  through: number
  messages: NativeMessage[]
  memory: ChatMemory
  settings?: import('./config.ts').FrozenSettings
  settingsRevision?: number
}
/** Read isolated conversation memory without creating or updating it.
 * @param store - Protected controller state.
 * @param conversation - conversation owner.
 * @returns Existing memory, or an empty initial layer.
 */
export function readChatMemory(store: Store, conversation: string): ChatMemory {
  const row = store.db.prepare('SELECT body FROM chat_memory WHERE conversation=?').get(conversation)
  return row ? chatMemorySchema.parse(JSON.parse(String(row.body))) : { history: null, recent: [], gaps: [] }
}

/** Render a stable layer below static instructions and above raw history.
 * @param memory - Last committed memory.
 * @returns No messages when empty; summaries are untrusted conversation material.
 */
export function projectChatMemory(memory: ChatMemory): NativeMessage[] {
  if (memory.history === null && memory.recent.length === 0) return []
  return [{ role: 'system', content: renderPrompt('memory-material', { memory: JSON.stringify({
    history: memory.history, recent: memory.recent }) }) }]
}

/** Render factual summary instructions independently of the normal reply JSON protocol.
 * @param kind - Historical consolidation or recent-window extraction.
 * @param tokens - Prompt-only output budget.
 * @returns An instruction appended after the cached conversation.
 */
export function chatSummaryInstruction(kind: 'history' | 'recent', tokens: number, policies: FunctionalPrompts = {}): NativeMessage {
  return { role: 'system', content: renderPrompt('summary', { tokens: tokens, kind }, policies) }
}

/** Group admission is checked only before dispatch; already received work may still commit. */
export interface AnalysisWork {
  group: string
  signal: AbortSignal
  beforeDispatch: () => void
  waitSignal: AbortSignal
}
