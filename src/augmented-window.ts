import { storyPaused } from './story-state.ts'
import { PersonaMemory } from './persona-memory.ts'
/** Counted quote blocks and anchored person notes share the ordinary durable reply window. */
import { windowRefreshFor } from './window-refresh.ts'
import { ChatEmotion } from './chat-emotion.ts'
import { z } from 'zod'
import { BotError, digest, type Settings } from './config.ts'
import type { Store, ConversationMessage } from './store.ts'
import type { NativeMessage } from './conversation-context.ts'
import type { ChatProjectionBudget, ChatWindowSnapshot } from './chat-window.ts'
import { chatBudgetKey } from './chat-window.ts'
import { readChatMemory, projectChatMemory, chatMemorySchema } from './chat-memory.ts'
import { renderPrompt } from './functional-prompts.ts'
import { nativeMessageSchema, conversationMessageSchema, windowEntrySchema, windowEntryCount, readWindowEntries,
  retainWindowEntries, retainRealWindowEntries, windowSourceMessages, projectWindowEntries, type WindowEntry } from './window-entries.ts'
import { addQuoteEntries, addPersonEntries, activePersonEntries, windowAccess, authorizeWindowAccess, type WindowAugmentation } from './window-augmentation.ts'

const budgetSchema = z.object({ files: z.number().int().nonnegative(), segmentInput: z.number().int().nonnegative(), segmentOutput: z.number().int().nonnegative() }).strict()
const savedSchema = z.object({ sequences: z.array(z.number()), prefix: z.array(nativeMessageSchema), suffix: z.array(nativeMessageSchema),
  reason: z.enum(['initial', 'threshold', 'configuration', 'append']), fingerprint: z.string(), entries: z.array(windowEntrySchema),
  access: z.object({ namespace: z.string(), identities: z.number(), deletions: z.number() }).nullable(), now: z.number() }).strict()
type Project = (added: readonly ConversationMessage[], window: readonly ConversationMessage[], budget: ChatProjectionBudget) => Promise<NativeMessage[]>

/** Prepare a versioned entry window; old frozen turns continue through the legacy reader.
 * @param store - Transactional controller state.
 * @param input - Frozen reply selection, cutoff and configuration.
 * @param project - Existing media-aware original-message projector.
 * @param surround - Static and active request framing.
 * @returns An immutable reply snapshot with counted entry metadata.
 */
export async function prepareAugmentedWindow(store: Store, input: { id: string; conversation: string; epoch: number; cutoff: number;
  fingerprint: string; config: Settings['chatContext']; augmentation: WindowAugmentation }, project: Project,
surround: (window: readonly ConversationMessage[]) => { prefix: NativeMessage[]; suffix: NativeMessage[] }): Promise<ChatWindowSnapshot> {
  const access = input.augmentation.access===undefined?windowAccess(store,input.conversation):input.augmentation.access
  const authorize = () => {
    if(!input.augmentation.readOnly&&!input.augmentation.freezeWindow&&storyPaused(store,input.conversation)) throw new BotError('STORY_MODE_CHANGED','Story mode owns the retained window')
    if (store.contextEpoch(input.conversation) !== input.epoch) throw new BotError('CHAT_CONTEXT_CLEARED', 'Conversation was cleared during window preparation')
    authorizeWindowAccess(store, input.conversation, access)
  }
  authorize()
  const restore = (): ChatWindowSnapshot | null => {
    const row = store.db.prepare('SELECT * FROM chat_turns WHERE id=?').get(input.id)
    if (!row) return null
    if (row.conversation !== input.conversation || Number(row.epoch) !== input.epoch) throw new BotError('CHAT_TURN_CHANGED', 'Reply belongs to a different conversation generation')
    const saved = savedSchema.parse(JSON.parse(String(row.body)))
    authorizeWindowAccess(store, input.conversation, saved.access)
    return { messages: [...saved.prefix, ...projectWindowEntries(saved.entries), ...saved.suffix], window: windowSourceMessages(saved.entries),
      entries: saved.entries, count: windowEntryCount(saved.entries), generation: Number(row.generation), reason: saved.reason, fingerprint: saved.fingerprint }
  }
  const recovered = restore()
  if (recovered) return recovered
  const retain=input.augmentation.asyncRefresh?retainRealWindowEntries:retainWindowEntries
  const personaSnapshot=input.augmentation.personaSnapshot===undefined&&input.augmentation.settings.personaMemory.enabled
    ?new PersonaMemory(store).projection(input.conversation,input.augmentation.now,input.cutoff):input.augmentation.personaSnapshot
  const previous = store.db.prepare('SELECT * FROM chat_windows WHERE conversation=?').get(input.conversation)
  if (previous && Number(previous.through_seq) > input.cutoff) throw new BotError('CHAT_WINDOW_CUTOFF', 'A newer reply advanced this conversation')
  const fingerprint = digest({ version: 2, configuration: input.fingerprint, window: input.config,
    ...(input.augmentation.settings.personaMemory.enabled?{persona:input.augmentation.settings.personaMemory,personaAccess:access}:{}), quotes: input.augmentation.settings.quoteContext })
  let reason: ChatWindowSnapshot['reason'] = !previous ? 'initial' : input.augmentation.freezeWindow ? 'append' : previous.fingerprint !== fingerprint ? 'configuration' : 'append'
  let generation = Number(previous?.generation ?? 0)
  const emotion = new ChatEmotion(store)
  const oldEntries = (readWindowEntries(store, input.conversation)
    ?? (previous ? store.db.prepare('SELECT seq,body,projection FROM chat_projections WHERE conversation=? AND generation=? ORDER BY seq')
      .all(input.conversation, generation).map((row): WindowEntry => ({ kind: 'message', seq: Number(row.seq),
        message: conversationMessageSchema.parse(JSON.parse(String(row.body))), projection: nativeMessageSchema.parse(JSON.parse(String(row.projection))) })) : []))
    .filter(entry => entry.kind !== 'emotion' || emotion.published(entry.id))
  const firstOld = oldEntries.find(entry=>entry.kind==='message')
  const span = firstOld?.kind==='message' ? Number(store.db.prepare(`SELECT count(*) n FROM
    (SELECT seq FROM context_messages WHERE conversation=? AND seq>=? AND seq<=?
      AND NOT EXISTS(SELECT 1 FROM json_each(body,'$.segments') WHERE json_extract(value,'$.type')='system') LIMIT ?)`)
    .get(input.conversation,firstOld.seq,input.cutoff,input.config.refreshAtMessages+1)!.n) : 0
  const receiptSliding=!input.augmentation.freezeWindow&&input.augmentation.asyncRefresh===true&&span>=input.config.refreshAtMessages
  if(receiptSliding)reason='threshold'
  const readRows = (after: number, cutoff: number): WindowEntry[] => store.db.prepare('SELECT seq,body FROM context_messages WHERE conversation=? AND seq>? AND seq<=? ORDER BY seq')
    .all(input.conversation, after, cutoff).map((row): WindowEntry => ({ kind: 'message', seq: Number(row.seq), message: conversationMessageSchema.parse(JSON.parse(String(row.body))) }))
  let pending = reason === 'append' ? [...activePersonEntries(store, oldEntries, input.conversation), ...readRows(Number(previous!.through_seq), input.cutoff)] : (() => {
    const rows = store.db.prepare('SELECT seq,body FROM context_messages WHERE conversation=? AND seq<=? ORDER BY seq DESC LIMIT ?')
      .all(input.conversation, input.cutoff, input.config.retainedMessages).reverse()
    const raw = rows.map((row): WindowEntry => ({ kind: 'message', seq: Number(row.seq), message: conversationMessageSchema.parse(JSON.parse(String(row.body))) }))
    const ids = new Set(raw.flatMap(item => item.kind === 'message' ? [item.message.id] : []))
    const keep = activePersonEntries(store, oldEntries, input.conversation).filter(item => item.kind !== 'message' && item.kind !== 'emotion' && item.kind !== 'persona' && ids.has(item.anchor))
    return raw.flatMap(item => item.kind === 'message' ? [...keep.filter(extra => extra.kind !== 'message' && extra.kind !== 'emotion' && extra.kind !== 'persona' && extra.anchor === item.message.id), item] : [item])
  })()
  const restoredReferences = new Set<string>()
  pending = addQuoteEntries(store, input.conversation, pending, input.cutoff, input.augmentation, restoredReferences)
  let budget = reason === 'append' ? budgetSchema.parse(store.getMeta(chatBudgetKey(input.conversation), { files: 0, segmentInput: 0, segmentOutput: 0 }))
    : { files: 0, segmentInput: 0, segmentOutput: 0 }
  const asynchronous = input.augmentation.asyncRefresh === true
  if(!input.augmentation.freezeWindow&&asynchronous&&input.augmentation.settings.personaMemory.enabled&&Buffer.byteLength(JSON.stringify(pending.filter(entry=>entry.kind==='persona')))>input.augmentation.settings.personaMemory.journalBytes){
    pending=retain(pending,input.config.retainedMessages)
    reason='threshold';budget={files:0,segmentInput:0,segmentOutput:0}
  }
  const refresh = asynchronous ? store.db.prepare("SELECT id,state,cutoff,json_extract(body,'$.input.from') from_seq FROM window_refresh_groups WHERE conversation=? AND epoch=? AND applied_at IS NULL AND state<>'cancelled' ORDER BY created_at LIMIT 1").get(input.conversation,input.epoch) : undefined
  const rolloverGaps: {from:number;through:number;reason:string}[]=[]
  const switching = !input.augmentation.freezeWindow && !input.augmentation.readOnly && !!refresh && (receiptSliding || reason === 'configuration')
  const pinned = previous ? store.db.prepare('SELECT body FROM chat_window_memories WHERE conversation=? AND generation=?').get(input.conversation,generation) : undefined
  let memory = asynchronous && pinned && !switching && reason==='append' ? chatMemorySchema.parse(JSON.parse(String(pinned.body))) : readChatMemory(store, input.conversation)
  if(receiptSliding&&span>input.config.refreshAtMessages){
    const first=pending.find(entry=>entry.kind==='message')
    if(firstOld?.kind==='message'&&first?.kind==='message'&&firstOld.seq<first.seq){
      const gap={from:firstOld.seq,through:first.seq-1,reason:'PARTICIPATION_WINDOW_JUMP'}
      memory.gaps.push(gap);rolloverGaps.push(gap)
    }
  }
  if (switching) {
    if (!['ready','frozen'].includes(String(refresh.state))&&reason==='configuration') windowRefreshFor(store)?.freeze(String(refresh.id),'WINDOW_CONFIGURATION_CHANGED')
    pending = retain(pending,input.config.retainedMessages)
    reason = 'threshold'
    budget = { files:0,segmentInput:0,segmentOutput:0 }
    const first = pending.find(item=>item.kind==='message')
    if (first?.kind==='message' && first.seq > Number(refresh.cutoff)+1 && store.db.prepare('SELECT 1 FROM context_messages WHERE conversation=? AND seq>? AND seq<? LIMIT 1').get(input.conversation,Number(refresh.cutoff),first.seq)) {
      const gap = {from:Number(refresh.cutoff)+1,through:first.seq-1,reason:'WINDOW_REFRESH_SKIPPED'}
      memory.gaps.push(gap);rolloverGaps.push(gap)
      if (!input.augmentation.readOnly) store.audit('window_refresh_gap',{conversation:input.conversation,...gap})
    }
    if (refresh.state === 'frozen' && !memory.recent.some(pack=>pack.through>=Number(refresh.cutoff))) {const gap={from:Number(refresh.from_seq),through:Number(refresh.cutoff),reason:'REFRESH_GROUP_FROZEN'};memory.gaps.push(gap);rolloverGaps.push(gap)}
  }
  const projectEntries = async (entries: WindowEntry[]): Promise<void> => {
    const visible = windowSourceMessages(entries)
    const fresh = entries.filter((item): item is Extract<WindowEntry, { kind: 'message' }> => item.kind === 'message' && !item.projection)
    const projections = await project(fresh.map(item => item.message), visible, budget)
    if (projections.length !== fresh.length) throw new BotError('CHAT_PROJECTION_COUNT', 'Each original message needs one projection')
    for (const [index, item] of fresh.entries()) item.projection = projections[index]!
    for (const entry of entries) if (entry.kind === 'quote' && !entry.projection) {
      const source = await project(entry.messages, visible, budget)
      const parts: Record<string, unknown>[] = [{ type: 'text', text: renderPrompt('quote-material', { anchor: entry.anchor }, input.augmentation.settings.functionalPrompts) }]
      for (const message of source) {
        if (typeof message.content === 'string') parts.push({ type: 'text', text: message.content })
        else if (Array.isArray(message.content)) parts.push(...message.content)
      }
      entry.projection = { role: 'user', content: parts }
    }
    authorize()
  }
  const stride = input.config.refreshAtMessages - input.config.retainedMessages
  if (!asynchronous && reason === 'append' && windowEntryCount(pending) >= input.config.refreshAtMessages) reason = 'threshold'
  if (!asynchronous && !input.augmentation.readOnly && reason === 'threshold') while (windowEntryCount(pending) >= input.config.refreshAtMessages) {
    pending = retainWindowEntries(pending, windowEntryCount(pending) - stride)
    pending = addQuoteEntries(store, input.conversation, pending, input.cutoff, input.augmentation, restoredReferences)
    budget = { files: 0, segmentInput: 0, segmentOutput: 0 }
  }
  if (reason !== 'append') generation++
  pending = addPersonEntries(store, input.conversation, pending, input.cutoff, input.augmentation)
  if(!input.augmentation.freezeWindow&&input.augmentation.settings.personaMemory.enabled){
    const guide=personaSnapshot
    if(reason!=='append')pending=pending.filter(entry=>entry.kind!=='persona')
    if(guide&&!pending.some(entry=>entry.kind==='persona'&&entry.id===guide.id))pending.push({kind:'persona',...guide})
  }
  await projectEntries(pending)
  if (!input.augmentation.freezeWindow && asynchronous && !input.augmentation.readOnly && Buffer.byteLength(JSON.stringify(projectWindowEntries(pending))) > (input.augmentation.maximumRequestBytes ?? 16777216)*.85) {
    if (refresh && !input.augmentation.readOnly) windowRefreshFor(store)?.freeze(String(refresh.id),'MODEL_INPUT_LIMIT')
    memory=readChatMemory(store,input.conversation)
    const before=pending.filter(item=>item.kind==='message')
    pending=retain(pending,input.config.retainedMessages)
    const first=pending.find(item=>item.kind==='message')
    if (before[0]?.kind==='message' && first?.kind==='message' && before[0].seq<first.seq) {const gap={from:before[0].seq,through:first.seq-1,reason:'MODEL_INPUT_LIMIT'};memory.gaps.push(gap);rolloverGaps.push(gap)}
    if (reason==='append') generation++
    reason='threshold'
  }
  const capture = input.augmentation.emotion
  if (capture && !pending.some(entry => entry.kind === 'emotion' && entry.id === capture.snapshot.id)) {
    if (capture.append) pending.push(capture.snapshot)
    else pending.unshift(capture.snapshot)
  }
  const raw = pending.filter(item => item.kind === 'message'), framing = input.augmentation.freezeFrame
    ? structuredClone(input.augmentation.freezeFrame) : surround(raw.map(item => item.message))
  if (!input.augmentation.freezeFrame) framing.prefix = [...framing.prefix, ...projectChatMemory(memory)]
  if (input.augmentation.omitActive) framing.suffix = []
  if (input.augmentation.readOnly) return { messages: [...framing.prefix, ...projectWindowEntries(pending), ...framing.suffix],
    window: windowSourceMessages(pending), entries: pending, count: windowEntryCount(pending), generation, reason, fingerprint }
  store.transaction(() => {
    authorize()
    const current = store.db.prepare('SELECT * FROM chat_windows WHERE conversation=?').get(input.conversation)
    if (digest(current ?? null) !== digest(previous ?? null))
      throw new BotError('CHAT_WINDOW_CONFLICT', 'Another owner changed the window during preparation')
    for (const entry of raw) store.db.prepare('INSERT OR IGNORE INTO chat_projections VALUES(?,?,?,?,?)')
      .run(input.conversation, generation, entry.seq, JSON.stringify(entry.message), JSON.stringify(entry.projection))
    if (asynchronous) {
      const latestMemory=readChatMemory(store,input.conversation)
      const additions=memory.gaps.filter(gap=>!latestMemory.gaps.some(old=>old.from===gap.from&&old.through===gap.through&&old.reason===gap.reason))
      if(additions.length){latestMemory.gaps.push(...additions);store.db.prepare('INSERT INTO chat_memory VALUES(?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET revision=chat_memory.revision+1,body=excluded.body').run(input.conversation,input.epoch,1,JSON.stringify(latestMemory))}
      store.db.prepare('INSERT OR IGNORE INTO chat_window_memories VALUES(?,?,?)').run(input.conversation,generation,JSON.stringify(memory))
      if (refresh && (switching || reason==='threshold')) store.db.prepare("UPDATE window_refresh_groups SET applied_at=?,body=json_set(body,'$.gaps',json(?)) WHERE id=?").run(Date.now(),JSON.stringify(rolloverGaps),String(refresh.id))
    }
    store.db.prepare(`INSERT INTO chat_windows VALUES(?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET
      generation=excluded.generation,fingerprint=excluded.fingerprint,through_seq=excluded.through_seq`).run(input.conversation, generation, fingerprint, input.cutoff)
    store.db.prepare('INSERT INTO chat_window_entries VALUES(?,?) ON CONFLICT(conversation) DO UPDATE SET body=excluded.body').run(input.conversation, JSON.stringify(pending))
    store.db.prepare('INSERT INTO chat_window_frames VALUES(?,?) ON CONFLICT(conversation) DO UPDATE SET body=excluded.body').run(input.conversation,JSON.stringify(framing))
    store.setMeta(chatBudgetKey(input.conversation), budget)
    store.db.prepare('INSERT INTO chat_turns VALUES(?,?,?,?,?)').run(input.id, input.conversation, input.epoch, generation,
      JSON.stringify({ sequences: raw.map(item => item.seq), ...framing, reason, fingerprint, entries: pending, access, now: input.augmentation.now }))
  })
  const result = restore()
  if (!result) throw new Error('Committed window is missing')
  return result
}
