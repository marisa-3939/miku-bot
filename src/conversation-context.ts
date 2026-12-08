/** The controller rebuilds a bounded conversation window instead of inheriting DSH's session history. */
import { resolveChatScene } from './memory-identities.ts'
import { captureMasterTemplate } from './master-template.ts'
import { Store, type ConversationMessage } from './store.ts'
import { renderPrompt, promptPolicy, type FunctionalPrompts } from './functional-prompts.ts'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { BotError, digest } from './config.ts'
import { prepareChatWindow, type ChatWindowSnapshot, type ChatProjectionBudget } from './chat-window.ts'
import { readWindowEntries } from './window-entries.ts'
import { personIdentityMessages, localReference } from './window-augmentation.ts'
import type { ModelLease } from './counted-inference.ts'
import { activeChatPreset, chatPresetLayers, cleanChatReply, type SelectedChatPreset } from './chat-presets.ts'

/** Resolve image display metadata without exposing private cache paths.
 * @param message - Owning conversation message.
 * @param index - Original segment position.
 * @returns Display filename or a stable fallback filename.
 */
export function imageDisplayName(message: ConversationMessage, index: number): string {
  const data = message.segments[index]?.data
  if (typeof data?.name === 'string' && data.name.trim() && data.name !== 'image')
    return data.name.replaceAll('\\', '/').split('/').at(-1) || `image-${message.id}-${index + 1}.png`
  const extension = data?.mime === 'image/jpeg' ? 'jpg' : data?.mime === 'image/gif' ? 'gif' : data?.mime === 'image/webp' ? 'webp' : 'png'
  return `image-${message.id}-${index + 1}.${extension}`
}

/** Media access must enforce the requested conversation and return an authorized image data URL. */
export interface ConversationMedia {
  /** Read an image only after checking its conversation ownership.
   * @param conversation - Isolated conversation conversation identity.
   * @param id - Controller-issued attachment handle.
   * @returns An authorized image data URL; unavailable images reject.
   */
  image(conversation: string, id: string): Promise<string>
}

/** A wire message prepared by the controller; tool messages remain distinct from conversation messages. */
export interface NativeMessage {
  readonly role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  readonly content: string | Record<string, unknown>[] | null
  /** Provider-owned reasoning is replayed verbatim within this tool execution, never delivered as text. */
  readonly reasoning_content?: string | null | undefined
  readonly tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] | undefined
  readonly tool_call_id?: string | undefined
  readonly name?: string | undefined
}

/** Project message segments without reading file bodies or converting audio.
 * @param message - One stored conversation message, regardless of segment count.
 * @param images - Image occurrences included in this request.
 * @param files - Validated file and unsupported-segment text, keyed by original message and segment.
 * @returns Message body with attachment metadata and media placeholders; identities are projected separately.
 */
export function messageText(message: ConversationMessage, images: ReadonlySet<string>, files: ReadonlyMap<string, string> = new Map()): string {
  return message.segments.map((segment, index) => {
    if (segment.type === 'system') return String(segment.data.text ?? '')
    if (segment.type === 'text') return message.direction === 'out' ? cleanChatReply(String(segment.data.text ?? '')) : String(segment.data.text ?? '')
    if (segment.type === 'record') return `[语音消息${segment.data.language ? `，${segment.data.language}` : ''}：${
      segment.data.status === 'ready' ? String(segment.data.text ?? '') : segment.data.status === 'empty' ? '未识别到语音内容'
        : `语音无法识别${segment.data.error ? `（${segment.data.error}）` : ''}`}]`
    if (segment.type === 'qq_file') return String(segment.data.text ?? '[文本文件无法读取]')
    if (segment.type === 'face') return `[QQ表情：${segment.data.name ?? `ID ${segment.data.id ?? '未知'}`}]`
    if (segment.type === 'poke') return `[戳一戳：${segment.data.user ?? message.sender} 戳了 ${segment.data.target ?? '未知目标'}]`
    if (segment.type === 'unsupported') return String(segment.data.text ?? `[${segment.data.originalType ?? '未知'}消息无法读取：${segment.data.error ?? '暂不处理'}]`)
    if (segment.type === 'image' && message.direction === 'out') return `[已发送图片：${imageDisplayName(message, index)}]`
    if (segment.type === 'image' && segment.data.stickerProjection === 'description' && typeof segment.data.stickerDescription === 'string')
      return `\n[表情包，已转换为文字描述；attachmentId=${String(segment.data.attachmentId)}] ${segment.data.stickerDescription}\n`
    if (segment.type === 'image') return `\n[图片] ${imageDisplayName(message, index)}${images.has(`${message.id}:${index}`)
      ? '' : '（图片不可用）'}\n`
    if (segment.type === 'file') return `[文件 ${JSON.stringify({ id: segment.data.attachmentId ?? null,
      name: segment.data.name ?? '', mime: segment.data.mime ?? '', bytes: segment.data.bytes ?? segment.data.size ?? 0 })}]${files.get(`${message.id}:${index}`) ?? ''}`
    if (segment.type === 'at' || segment.type === 'reply') return ''
    return files.get(`${message.id}:${index}`) ?? `[${segment.type}消息]`
  }).join('')
}

/** Render a timestamp with the host's timezone offset at the original instant. */
function localTimestamp(time: number): string {
  const offset = -new Date(time).getTimezoneOffset(), minutes = Math.abs(offset)
  return new Date(time + offset * 60000).toISOString().slice(0, -1) +
    `${offset >= 0 ? '+' : '-'}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}
/** Presentation controls identity instructions without changing retained-window behavior. */
export interface ChatPresentation {
  history(window: readonly ConversationMessage[], images?: ReadonlySet<string>, files?: ReadonlyMap<string, string>,
    referenceAuthors?: ReadonlyMap<string, string>): NativeMessage[]
  active(window: readonly ConversationMessage[]): NativeMessage[]
}
/** Project platform-neutral author and reply metadata from authoritative stored records.
 * @param window - Ordered records from one admitted conversation.
 * @param images - Included image occurrences.
 * @param files - Authorized attachment text.
 * @param referenceAuthors - Confirmed local authors whose quoted bodies are not in this window.
 * @returns Context instructions followed by native user and assistant messages.
 */
export function projectConversationHistory(window: readonly ConversationMessage[], images: ReadonlySet<string> = new Set(),
  files: ReadonlyMap<string, string> = new Map(), referenceAuthors: ReadonlyMap<string, string> = new Map()): NativeMessage[] {
  if (!window.length) return []
  const byId = new Map(window.map(message => [message.id, message]))
  return [{ role: 'system', content: renderPrompt('history-identity', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) },
  ...window.map((message): NativeMessage => ({ role: message.segments.some(s => s.type === 'system') ? 'system' : message.direction === 'out' ? 'assistant' : 'user',
    content: JSON.stringify({ message_id: message.id, timestamp: localTimestamp(message.time),
      speaker: { id: message.direction === 'out' ? message.selfId : message.sender, name: message.name,
        kind: message.direction === 'out' ? 'bot' : 'participant' },
      reply_to: message.segments.filter(segment => segment.type === 'reply').map(segment => {
        const id = String(segment.data.id ?? ''), owner = byId.get(id)
        return { message_id: id, participant_id: owner ? owner.sender : referenceAuthors.get(id) ?? null, in_window: owner !== undefined }
      }), ...(message.conversation.startsWith('qq:') ? { mentions: message.segments.filter(segment => segment.type === 'at')
        .map(segment => String(segment.data.qq ?? '')) } : {}), body: messageText(message, images, files) }) }))]
}
/** Keep the latest selected incoming message after the stable retained prefix.
 * @param window - Frozen admitted conversation records.
 * @returns Active reply-target instruction, when an incoming message exists.
 */
export function activeConversationContext(window: readonly ConversationMessage[]): NativeMessage[] {
  const latest = window.findLast(message => message.direction === 'in' && !message.segments.some(segment => segment.type === 'system'))
  return latest ? [{ role: 'system', content: renderPrompt('reply-target', { target: JSON.stringify({
    latest_message_id: latest.id, reply_target_id: latest.sender, timestamp: localTimestamp(latest.time) }) }) }] : []
}
/** Default presentation has no platform-specific identity or transport assumptions. */
export const conversationPresentation: ChatPresentation = { history: projectConversationHistory, active: activeConversationContext }

/** Capture controller-owned substitutions for static functions.
 * @param store - Registered participant records.
 * @param conversation - Current isolated conversation.
 * @returns Timezone and optional participant mapping; text never supplies these values.
 */
export function staticRuntimeContext(store: Store, conversation: string): { timeZone: string; identities?: string } {
  const registered = store.db.prepare('SELECT body FROM companion_conversations WHERE id=?').get(conversation)
  if (!registered) return { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  const participants = z.object({ participants: z.array(z.object({ id: z.string(),
    external: z.array(z.object({ adapter: z.string(), id: z.string() }).strict()) }).strict()) }).loose()
    .parse(JSON.parse(String(registered.body))).participants
  return { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, identities: JSON.stringify(participants) }
}

/** Project only new records; image bytes remain attached to their original user messages. */
export async function projectNewMessages(media: ConversationMedia, conversation: string, added: readonly ConversationMessage[],
  window: readonly ConversationMessage[], projectFiles: ((window: readonly ConversationMessage[]) => Promise<ReadonlyMap<string, string>>) | undefined,
  presentation: ChatPresentation, referenceAuthors: ReadonlyMap<string, string> = new Map()): Promise<NativeMessage[]> {
  const files = projectFiles ? await projectFiles(added) : new Map<string, string>()
  const selected = new Set<string>(), images = new Map<string, Record<string, unknown>[]>()
  for (const message of added) {
    if (message.direction !== 'in') continue
    const parts: Record<string, unknown>[] = []
    for (const [index, segment] of message.segments.entries()) {
      if (segment.type !== 'image' || typeof segment.data.attachmentId !== 'string' || segment.data.stickerProjection === 'description') continue
      let url: string
      try { url = await media.image(conversation, typeof segment.data.previewId === 'string' ? segment.data.previewId : segment.data.attachmentId) }
      catch (error) {
        if (!(error instanceof BotError) && !(error instanceof Error && 'code' in error &&
          ['ENOENT', 'EACCES', 'EPERM', 'EIO'].includes(String(error.code)))) throw error
        continue /* This message retains its explicit unavailable-image marker for this window generation. */
      }
      selected.add(`${message.id}:${index}`)
      parts.push({ type: 'text', text: `[图片] ${imageDisplayName(message, index)}${conversation.startsWith('qq:') ? ` (attachmentId=${segment.data.attachmentId})` : ''}` }, { type: 'image_url', image_url: { url } })
    }
    if (parts.length) images.set(message.id, parts)
  }
  const byId = new Map(window.map(message => [message.id, message]))
  return added.map(message => {
    // Include earlier retained records when resolving a newly received reply reference.
    const related = message.segments.filter(segment => segment.type === 'reply')
      .flatMap(segment => { const item = byId.get(String(segment.data.id)); return item ? [item] : [] })
    const projection = presentation.history([...related, message], selected, files, referenceAuthors).at(-1)
    if (!projection || typeof projection.content !== 'string') throw new Error('conversation text projection is missing')
    const parts = images.get(message.id)
    return parts ? { ...projection, content: [{ type: 'text', text: projection.content }, ...parts] } : projection
  })
}

/** Read one fresh reply context while retaining the conversation's append-only window.
 * @param store - Authoritative controller state.
 * @param media - Conversation-authorized image reader.
 * @param conversation - Isolated conversation conversation.
 * @param tools - Complete admitted native tool history.
 * @param policies - Frozen global functional policies.
 * @param preset - Frozen selected prompt layout.
 * @param projectFiles - Bounded projection of newly admitted records.
 * @returns Static, retained and active messages, followed by native tool history.
 */
export async function buildConversationContext(store: Store, media: ConversationMedia, conversation: string,
  tools: readonly NativeMessage[] = [], policies?: FunctionalPrompts, preset?: SelectedChatPreset,
  projectFiles?: (window: readonly ConversationMessage[]) => Promise<ReadonlyMap<string, string>>,
  presentation: ChatPresentation = conversationPresentation): Promise<NativeMessage[]> {
  const id = `inspect:${randomUUID()}`
  try {
    const prepare = chatPreparation(store, media, conversation, () => tools, policies, preset, projectFiles,
      { id, cutoff: store.messageSequence(conversation), epoch: store.contextEpoch(conversation),
        ...(readWindowEntries(store, conversation) ? { augmentation: { now: Date.now(), targets: [], proactive: false, readOnly: true, asyncRefresh:!!store.db.prepare('SELECT 1 FROM chat_window_memories WHERE conversation=? LIMIT 1').get(conversation), settings: store.settings() } } : {}) }, undefined, presentation)
    const result = await prepare({ model: store.settings().chatInference.chat.model, messages: [] })
    return result.messages.map(message => ({ ...message, content: message.content ?? null }))
  } finally { store.closeChatTurn(id) }
}

/** Freeze each reply once and restore the same history across tool calls and model waits.
 * @param store - Protected message and snapshot store.
 * @param media - Conversation-authorized image reader.
 * @param conversation - conversation conversation selected by the reply owner.
 * @param toolHistory - Complete controller-owned tool results for this run.
 * @param policies - Frozen global functional policies.
 * @param preset - Detached ordered prompt layout.
 * @param projectFiles - Bounded projection of newly retained messages.
 * @param turn - Durable reply identity and pre-async receipt cutoff; omitted for local callers.
 * @param observe - Record window diagnostics without changing the model-visible messages.
 * @returns Request preparation discarding all worker-supplied history.
 */
export function chatPreparation(store: Store, media: ConversationMedia, conversation: string,
  toolHistory: () => readonly NativeMessage[], policies?: FunctionalPrompts, preset?: SelectedChatPreset,
  projectFiles?: (window: readonly ConversationMessage[], budget: ChatProjectionBudget) => Promise<ReadonlyMap<string, string>>,
  turn: { id: string; cutoff: number; epoch: number; config?: ReturnType<Store['settings']>['chatContext']; implementation?: string; master?: string | null; targets?:string[];
    augmentation?: import('./window-augmentation.ts').WindowAugmentation } =
    { id: randomUUID(), cutoff: store.messageSequence(conversation), epoch: store.contextEpoch(conversation) },
  observe?: (value: { generation: number; reason: string; messages: number; fingerprint: string }) => void,
  presentation: ChatPresentation = conversationPresentation, extraStatic: readonly NativeMessage[] = []): ModelLease['prepare'] {
  const settings = store.settings(), layout = preset ?? activeChatPreset(settings.chatPresets, resolveChatScene(store, conversation)), functionalPrompts = policies ?? settings.functionalPrompts
  const runtime = staticRuntimeContext(store, conversation)
  const master = turn.master === undefined ? captureMasterTemplate(store, conversation, layout) : turn.master
  const variables = { ...runtime, ...(master === null ? {} : { Master: master }) }
  const modelPreset = 'scene' in layout ? { scene: layout.scene, ...chatPresetLayers(layout, variables) } : layout
  let snapshot: Promise<ChatWindowSnapshot> | undefined
  return async body => {
    if (store.contextEpoch(conversation) !== turn.epoch) throw new BotError('CHAT_CONTEXT_CLEARED', 'The conversation was cleared')
    snapshot ??= prepareChatWindow(store, { ...turn, conversation, config: turn.config ?? settings.chatContext,
      fingerprint: digest({ version: 5, extraStatic, implementation: turn.implementation ?? 'initial',
        ...('scene' in layout ? {} : { functionalPrompts }), preset: modelPreset, timeZone: runtime.timeZone }) },
    (added, window, budget) => {
      const authors = new Map<string, string>()
      if (turn.augmentation) for (const message of added) for (const segment of message.segments) if (segment.type === 'reply') {
        const id = String(segment.data.id ?? ''), reference = localReference(store, conversation, id, turn.cutoff)
        if (reference) authors.set(id, reference.message.direction === 'out' ? reference.message.selfId : reference.message.sender)
      }
      return projectNewMessages(media, conversation, added, window,
        projectFiles ? messages => projectFiles(messages, budget) : undefined, presentation, authors)
    }, window => {
      const instructions = 'scene' in layout ? [] : presentation.history(window).slice(0, 1)
      if (runtime.identities !== undefined && presentation === conversationPresentation && !('scene' in layout)) {
        instructions.push({ role: 'system', content: renderPrompt('participant-mapping', { identities: runtime.identities }) })
      }
      const layers = chatPresetLayers(layout, { ...(window.length ? { timeZone: runtime.timeZone } : {}),
        ...(runtime.identities === undefined ? {} : { identities: runtime.identities }), ...(master === null ? {} : { Master: master }) })
      const recalls = store.db.prepare('SELECT message,operator,time FROM qq_recalls WHERE conversation=? AND epoch=? ORDER BY seq')
        .all(conversation, turn.epoch)
      return { prefix: [...layers.static, ...extraStatic, ...('scene' in layout ? [] : [{ role: 'system' as const, content: promptPolicy('files', functionalPrompts) },
        { role: 'system' as const, content: renderPrompt('attachment-safety') }]), ...instructions], suffix: [...layers.active, ...presentation.active(turn.targets?window.filter(message=>turn.targets!.includes(message.id)):window),
        ...(turn.augmentation ? personIdentityMessages(store, conversation, window, turn.cutoff, turn.augmentation.settings) : []),
        ...(recalls.length ? [{ role: 'system' as const, content: renderPrompt('recalls', { recalls: JSON.stringify(recalls) }) }] : [])] }
    })
    const frozen = await snapshot
    observe?.({ generation: frozen.generation, reason: frozen.reason, messages: frozen.window.length, fingerprint: frozen.fingerprint })
    return { ...body, messages: [...frozen.messages, ...toolHistory()].map(message => ({ ...message })) }
  }
}
