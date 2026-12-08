/** Local reply references and person notes are inserted only after semantic admission. */
import type { FrozenSettings } from './config.ts'
import type { EmotionCapture } from './chat-emotion.ts'
import { BotError, digest } from './config.ts'
import type { Store, ConversationMessage } from './store.ts'
import { PersonMemories } from './person-memory.ts'
import { renderPrompt } from './functional-prompts.ts'
import { conversationMessageSchema, windowSourceMessages, type WindowEntry } from './window-entries.ts'
import type { NativeMessage } from './conversation-context.ts'

/** The clock, cutoff and selection are captured by the reply owner before asynchronous work. */
export interface WindowAugmentation {
  access?: {namespace:string;identities:number;deletions:number}|null
  personaSnapshot?: {id:string;projection:NativeMessage}|null
  emotion?: EmotionCapture
  asyncRefresh?: boolean
  maximumRequestBytes?: number
  readOnly?: boolean
  freezeWindow?: boolean
  /** Story entry retains history but excludes the ordinary active tail. */
  omitActive?: boolean
  freezeFrame?: { prefix: NativeMessage[]; suffix: NativeMessage[] }
  now: number
  targets: readonly string[]
  proactive: boolean
  settings: FrozenSettings
}

/** Read an exact local reference without crossing the frozen receipt cutoff.
 * @param store - Controller message store.
 * @param conversation - Reference-owning conversation.
 * @param id - Platform message identity supplied by a stored reply segment.
 * @param cutoff - Frozen receipt sequence.
 * @returns Authoritative local body, if still stored.
 */
export function localReference(store: Store, conversation: string, id: string, cutoff: number): { seq: number; message: ConversationMessage } | null {
  const row = store.db.prepare('SELECT seq,body FROM context_messages WHERE conversation=? AND id=? AND seq<=?').get(conversation, id, cutoff)
  return row ? { seq: Number(row.seq), message: conversationMessageSchema.parse(JSON.parse(String(row.body))) } : null
}
/** Exact direct references never recursively nominate additional person memories.
 * @param message - Original incoming message.
 * @returns Distinct referenced message identities in segment order.
 */
export function replyReferences(message: ConversationMessage): string[] {
  return [...new Set(message.segments.filter(segment => segment.type === 'reply').map(segment => String(segment.data.id ?? '')).filter(Boolean))]
}
/** Insert one counted historical block per missing direct reference and stop after its immediate references.
 * @param store - Local message store.
 * @param conversation - Current conversation.
 * @param entries - Candidate original and retained supplementary entries.
 * @param cutoff - Frozen receipt cutoff.
 * @param input - Frozen admission and age policy.
 * @param restored - References already restored during this preparation, including blocks subsequently retained out.
 * @returns Ordered entries with unprojected historical quote blocks.
 */
export function addQuoteEntries(store: Store, conversation: string, entries: readonly WindowEntry[], cutoff: number,
  input: WindowAugmentation, restored = new Set<string>()): WindowEntry[] {
  if (!input.settings.quoteContext.enabled) return [...entries]
  const config = input.settings.quoteContext, seen = new Set(windowSourceMessages(entries).map(message => message.id))
  const eligible = (message: ConversationMessage) => message.time <= input.now && message.time >= input.now - config.maximumAgeMs
  const result: WindowEntry[] = []
  for (const entry of entries) {
    if (entry.kind === 'message' && input.targets.includes(entry.message.id)) for (const id of replyReferences(entry.message)) {
      if (seen.has(id) || restored.has(id)) continue
      const root = localReference(store, conversation, id, cutoff)
      if (!root || !eligible(root.message)) continue
      const before = store.db.prepare('SELECT body FROM context_messages WHERE conversation=? AND seq<? AND seq<=? ORDER BY seq DESC LIMIT ?')
        .all(conversation, root.seq, cutoff, config.before).reverse()
      const after = store.db.prepare('SELECT body FROM context_messages WHERE conversation=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?')
        .all(conversation, root.seq, cutoff, config.after)
      const neighborhood = [...before.map(row => conversationMessageSchema.parse(JSON.parse(String(row.body)))), root.message,
        ...after.map(row => conversationMessageSchema.parse(JSON.parse(String(row.body))))]
      const messages: ConversationMessage[] = []
      const include = (message: ConversationMessage) => {
        if (seen.has(message.id) || !eligible(message)) return
        seen.add(message.id); messages.push(message)
      }
      for (const message of neighborhood) include(message)
      for (const message of neighborhood.filter(eligible)) for (const nested of replyReferences(message)) {
        const target = localReference(store, conversation, nested, cutoff)
        if (target) include(target.message)
      }
      if (messages.length) {
        restored.add(id)
        result.push({ kind: 'quote', anchor: entry.message.id, id: digest({ anchor: entry.message.id, root: id }), messages })
      }
    }
    result.push(entry)
  }
  return result
}

/** Filter explicitly deleted, detached or owner-bound person notes without changing ordinary revisions.
 * @param store - Current identity and person state.
 * @param entries - Retained notes and messages.
 * @param conversation - Conversation supplying the current isolated namespace.
 * @returns Entries still valid for a new reply.
 */
export function activePersonEntries(store: Store, entries: readonly WindowEntry[], conversation: string): WindowEntry[] {
  const people = new PersonMemories(store)
  const namespace = store.db.prepare('SELECT namespace FROM memory_contexts WHERE conversation=?').get(conversation)?.namespace
  return entries.filter(item => {
    if (item.kind !== 'person') return true
    if (item.namespace !== namespace) return false
    const account = people.account(item.namespace, item.platform, item.account)
    if (!account || account.owner) return false
    if (people.canonical(item.namespace, item.person) !== account.person) return false
    const current = people.get(item.namespace, account.person)
    return current !== null && !current.deleted && item.revision > current.invalidatedRevision
  })
}

/** Insert the latest available notes before selected messages, retaining earlier in-window snapshots.
 * @param store - Current canonical account and memory state.
 * @param conversation - Registered scene.
 * @param entries - Final counted window after threshold summaries and retention.
 * @param cutoff - Frozen receipt cutoff for author lookup.
 * @param input - Captured reply selection and prompt settings.
 * @returns Window containing at most one new note per canonical person.
 */
export function addPersonEntries(store: Store, conversation: string, entries: readonly WindowEntry[], cutoff: number,
  input: WindowAugmentation): WindowEntry[] {
  if (!input.settings.personMemory.enabled || input.settings.personaMemory.enabled) return entries.filter(item => item.kind !== 'person')
  const context = store.db.prepare('SELECT namespace,platform,kind,peer FROM memory_contexts WHERE conversation=?').get(conversation)
  if (!context) return [...entries]
  const people = new PersonMemories(store), namespace = String(context.namespace), platform = String(context.platform)
  const result = activePersonEntries(store, entries, conversation), seen = new Set(result.flatMap(item => {
    if (item.kind !== 'person') return []
    const account = people.account(namespace, item.platform, item.account)
    return account ? [account.person] : []
  }))
  const targets = new Set(input.targets)
  const proactiveAnchor = input.proactive && context.kind === 'private'
    ? result.findLast(item => item.kind === 'message') : undefined
  return result.flatMap((entry): WindowEntry[] => {
    if (entry.kind !== 'message' || !targets.has(entry.message.id) && entry !== proactiveAnchor) return [entry]
    const authors = entry === proactiveAnchor ? [String(context.peer)] : [entry.message.sender,
      ...replyReferences(entry.message).flatMap(id => {
        const reference = localReference(store, conversation, id, cutoff)
        return reference && reference.message.direction === 'in' ? [reference.message.sender] : []
      })]
    const notes: WindowEntry[] = []
    for (const author of authors) {
      if (author === entry.message.selfId) continue
      const account = people.account(namespace, platform, author)
      if (!account || account.owner || seen.has(account.person)) continue
      const memory = people.get(namespace, account.person)
      if (!memory || memory.deleted) continue
      seen.add(account.person)
      notes.push({ kind: 'person', anchor: entry.message.id, namespace, person: account.person, revision: memory.revision,
        platform, account: author, content: { description: memory.description, impression: memory.impression, recentChange: memory.recentChange },
        projection: { role: 'system', content: renderPrompt('person-material', {
          memory: JSON.stringify({ person: account.person, account: { platform, id: author }, revision: memory.revision,
            updatedAt: memory.updatedAt, description: memory.description, impression: memory.impression, recentChange: memory.recentChange }),
        }, input.settings.functionalPrompts) } })
    }
    return [...notes, entry]
  })
}

/** Explain current alias mappings without replacing any retained person note.
 * @param store - Authoritative account mappings.
 * @param conversation - Current isolated scene.
 * @param window - Original messages in the prepared window.
 * @param cutoff - Frozen receipt cutoff for direct-reference author lookup.
 * @param settings - Captured person and prompt settings.
 * @returns An active identity message only when a relevant person has linked accounts.
 */
export function personIdentityMessages(store: Store, conversation: string, window: readonly ConversationMessage[], cutoff: number,
  settings: FrozenSettings): NativeMessage[] {
  if (!settings.personMemory.enabled || settings.personaMemory.enabled) return []
  const context = store.db.prepare('SELECT namespace,platform,kind,peer FROM memory_contexts WHERE conversation=?').get(conversation)
  if (!context) return []
  const people = new PersonMemories(store), namespace = String(context.namespace), platform = String(context.platform)
  const authors = new Set(window.filter(message => message.direction === 'in').flatMap(message => [message.sender,
    ...replyReferences(message).flatMap(id => {
      const referenced = localReference(store, conversation, id, cutoff)
      return referenced?.message.direction === 'in' ? [referenced.message.sender] : []
    })]))
  if (context.kind === 'private') authors.add(String(context.peer))
  const persons = new Set([...authors].flatMap(author => {
    const account = people.account(namespace, platform, author)
    return account && !account.owner ? [account.person] : []
  }))
  const identities = [...persons].flatMap(person => {
    const accounts = store.db.prepare('SELECT platform,account FROM memory_accounts WHERE namespace=? AND person=? ORDER BY platform,account')
      .all(namespace, person).map(account => ({ platform: String(account.platform), id: String(account.account) }))
    return accounts.length > 1 ? [{ person, accounts }] : []
  })
  return identities.length ? [{ role: 'system', content: renderPrompt('person-identities', { identities: JSON.stringify(identities) }, settings.functionalPrompts) }] : []
}

/** Capture identity and destructive-memory revisions for restoring immutable replies.
 * @param store - Controller state.
 * @param conversation - Registered scene.
 * @returns Policy values, or null for a legacy unregistered scene.
 */
export function windowAccess(store: Store, conversation: string): { namespace: string; identities: number; deletions: number } | null {
  const row = store.db.prepare('SELECT namespace FROM memory_contexts WHERE conversation=?').get(conversation)
  if (!row) return null
  const namespace = String(row.namespace)
  return { namespace, identities: store.getMeta<number>(`memory.access.${namespace}`, 0), deletions: new PersonMemories(store).accessRevision(namespace) }
}
/** Reject a frozen request after an account remap or explicit person-memory deletion.
 * @param store - Current controller state.
 * @param conversation - Frozen conversation.
 * @param captured - Persisted access generations.
 */
export function authorizeWindowAccess(store: Store, conversation: string, captured: ReturnType<typeof windowAccess>): void {
  if (digest(windowAccess(store, conversation)) !== digest(captured))
    throw new BotError('PERSON_MEMORY_ACCESS_CHANGED', 'Account mapping or person memory was removed; start a new reply')
}
