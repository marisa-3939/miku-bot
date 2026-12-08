/** Story sessions reuse counted Chat jobs and ordinary delivery while owning a frozen context. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { BotError, digest } from './config.ts'
import type { Store, ConversationMessage } from './store.ts'
import type { MetadataStore } from './model-state.ts'
import type { RoleDispatcher } from './role-dispatcher.ts'
import type { ChatGenerator } from './chat-engine.ts'
import type { ConversationMedia, NativeMessage } from './conversation-context.ts'
import { chatPreparation, projectNewMessages, conversationPresentation } from './conversation-context.ts'
import type { PrepareChatStatic } from './chat-static.ts'
import { ChatEmotion } from './chat-emotion.ts'
import { conversationMessageSchema, nativeMessageSchema } from './window-entries.ts'
import { resolveChatScene } from './memory-identities.ts'
import { activeChatPreset } from './chat-presets.ts'
import { resolvedInferenceSchema } from './inference-config.ts'
import { captureInference } from './inference.ts'
import { GatewayFailure } from './scheduler.ts'
import { RoleRun } from './run-owner.ts'
import { ToolCoordinator } from './tool-coordinator.ts'
import { ToolBatchOwner } from './tool-batches.ts'
import { runChatJob, saveChatJob } from './chat-jobs.ts'
import { renderPrompt, promptPolicy } from './functional-prompts.ts'
import { validateOutput } from './inference-failure.ts'
import { pluginsFor } from './conversation-plugins.ts'
import { toolsFor } from './tool-registry.ts'
import { windowAccess, authorizeWindowAccess } from './window-augmentation.ts'
import { currentStory, readStory, hideStoryMessage, storyBodySchema, storyConfigSchema, type StorySession } from './story-state.ts'

export const storyIdleMs = 600000
export const failedStoryDiary = '刚才进行了一段故事模式对话，但本次总结生成失败。'
const replySchema = z.object({ brief: z.string(), messages: z.array(z.string().trim().min(1)).min(1) }).strict()
const diaryResultSchema = z.object({ diary: z.string().trim().min(1), emotionDelta: z.unknown().optional() }).strict()
const frameSchema = z.object({ prefix: z.array(nativeMessageSchema), suffix: z.array(nativeMessageSchema) }).strict()
/** Providers can report a definite context rejection under a generic HTTP error code. */
function inputLimit(error: unknown): boolean {
  const code = error instanceof BotError || error instanceof GatewayFailure ? error.code : ''
  if (/INPUT_LIMIT|CONTEXT_LIMIT|context_(?:length|window)|max_context|request_too_large|image_limit/i.test(code)) return true
  if (!(error instanceof GatewayFailure) || ![400,413,422].includes(error.httpStatus ?? 0)) return false
  const response = z.object({error:z.object({message:z.string()}).loose()}).loose().safeParse(error.response)
  return response.success && /(?:context|input|prompt|sequence).{0,80}(?:length|limit|window|too long|exceed)|(?:maximum|max).{0,30}(?:context|sequence)/i.test(response.data.error.message)
}
const owners = new WeakMap<Store, StoryRuntime>()
export function storyFor(store: Store): StoryRuntime | undefined { return owners.get(store) }

export class StoryRuntime {
  constructor(private store: Store, private metadata: MetadataStore, private media: ConversationMedia,
    private runtime: Pick<RoleDispatcher, 'execute'>, private allowed: (conversation: string) => boolean, private wake: (conversation: string) => void = () => {}) {
    owners.set(store, this)
    pluginsFor(store).register({ id: 'story-mode', version: 1, name: '故事模式', summary: '冻结当前上下文，共同创作故事并在结束时留下 Miku 的日记。',
      description: 'Conversation-scoped story mode with a frozen context and a private diary.', configuration: storyConfigSchema,
      defaults: { scenes: { owner_private: false, other_private: false, group: false, social: false }, conversations: [] }, enabledByDefault: false,
      fields: [{ key: 'scenes', label: 'Scenes', type: 'scenes' }, { key: 'conversations', label: 'Conversations', type: 'conversations' }],
      commands: ['/故事模式','/结束故事模式'], intercept: (context, command) => {
        const { message } = context, config = storyConfigSchema.parse(context.config), active = currentStory(store, message.conversation)
        if (command === '/结束故事模式') {
          if (!active) return { notice: '当前没有正在进行的故事模式。' }
          this.end(message.conversation, 'command')
          return { notice: '故事模式正在结束，Miku 会整理这次故事的日记。' }
        }
        if (active) return { notice: active.state === 'closing' ? '故事模式正在结束，请稍候。' : '当前会话已经进入故事模式。' }
        if (!context.enabled || !config.scenes[resolveChatScene(store, message.conversation)] || !config.conversations.includes(message.conversation))
          return { notice: '当前会话尚未开放故事模式。' }
        const now = Date.now(), id = randomUUID(), seq = Number(store.db.prepare('SELECT seq FROM messages WHERE conversation=? AND id=?').get(message.conversation, message.id)!.seq)
        const body = storyBodySchema.parse({ version: 2, before: seq - 1, selfId:message.selfId, access:windowAccess(store,message.conversation), prompt: promptPolicy('story-mode', store.settings().functionalPrompts), settings: store.settings() })
        store.db.prepare("INSERT INTO story_sessions VALUES(?,?,?,'entering',?,?,NULL,NULL,?)").run(id, message.conversation, store.contextEpoch(message.conversation), now, now, JSON.stringify(body))
        this.retireQueued(message.conversation)
        return { notice: '已进入故事模式。发送 /结束故事模式 可结束；10 分钟没有新消息也会自动结束。' }
      } })
  }
  private retireQueued(conversation: string): void {
    this.store.db.prepare("UPDATE chat_deliveries SET state='cancelled' WHERE conversation=? AND state IN ('ready','waiting') AND coalesce(json_extract(body,'$.control'),0)=0").run(conversation)
    this.store.db.prepare("UPDATE tasks SET state='cancelled',error='STORY_MODE_BOUNDARY' WHERE conversation=? AND state IN ('queued','evaluating','waiting_model') AND json_extract(body,'$.control') IS NULL").run(conversation)
  }
  beforeInput(conversation: string, now = Date.now()): void {
    const session = currentStory(this.store, conversation)
    if (session && session.state !== 'closing' && now - session.lastActivity >= storyIdleMs) this.end(conversation, 'idle')
  }
  receipt(conversation: string, message: string, meaningful: boolean, now = Date.now()): void {
    this.beforeInput(conversation, now)
    const session = currentStory(this.store, conversation)
    if (!session || session.state === 'closing') return
    hideStoryMessage(this.store, conversation, message, session.id, 'story')
    if (meaningful) this.store.db.prepare('UPDATE story_sessions SET last_activity=? WHERE id=?').run(now,session.id)
  }
  admitted(message: ConversationMessage): string | null {
    const prior = this.store.db.prepare("SELECT story FROM plugin_hidden_messages WHERE conversation=? AND message=? AND kind='story'").get(message.conversation,message.id)
    if (typeof prior?.story === 'string') return prior.story
    const session = currentStory(this.store, message.conversation)
    if (!session || session.state === 'closing') return null
    hideStoryMessage(this.store, message.conversation, message.id, session.id, 'story')
    if (message.segments.some(segment => ['text','image','file','record'].includes(segment.type)))
      this.store.db.prepare('UPDATE story_sessions SET last_activity=? WHERE id=?').run(Date.now(), session.id)
    return session.id
  }
  end(conversation: string, reason: string): void {
    const session = currentStory(this.store, conversation)
    if (!session || session.state === 'closing') return
    this.store.db.prepare("UPDATE story_sessions SET state='closing',reason=? WHERE id=?").run(reason, session.id)
    this.retireQueued(conversation)
  }
  tick(now = Date.now()): void {
    const entry = pluginsFor(this.store).list().find(plugin => plugin.id === 'story-mode')
    const config = storyConfigSchema.parse(pluginsFor(this.store).configuration('story-mode').config)
    for (const row of this.store.db.prepare("SELECT conversation FROM story_sessions WHERE state IN ('entering','active','closing')").all()) {
      const conversation = String(row.conversation)
      if (!entry?.enabled || !config.scenes[resolveChatScene(this.store, conversation)] || !config.conversations.includes(conversation)) this.end(conversation, 'disabled')
      this.beforeInput(conversation, now)
      this.store.db.prepare("UPDATE behavior_opportunities SET state='expired',body=json_set(body,'$.endReason','story_mode') WHERE conversation=? AND due<=? AND state='pending'").run(conversation, now)
      this.store.db.prepare("UPDATE tasks SET state='skipped',error='STORY_MODE' WHERE conversation=? AND state='queued' AND json_extract(body,'$.behavior') IS NOT NULL").run(conversation)
      if(this.needsWake(conversation))this.wake(conversation)
    }
  }
  status() {
    return this.store.db.prepare('SELECT id,conversation,state,entered_at enteredAt,last_activity lastActivity,ended_at endedAt,reason,json_extract(body,\'$.error\') error FROM story_sessions ORDER BY entered_at DESC LIMIT 200').all()
  }
  private assert(session: StorySession, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (this.store.contextEpoch(session.conversation) !== session.epoch || !readStory(this.store, session.id)) throw new BotError('CHAT_CONTEXT_CLEARED', 'Story context was cleared')
    authorizeWindowAccess(this.store,session.conversation,session.body.access)
    if (!this.store.settings().enabled || !this.allowed(session.conversation)) throw new BotError('CHAT_ACCESS_DENIED', 'Story conversation is disabled')
  }
  private save(session: StorySession): void {
    this.store.db.prepare('UPDATE story_sessions SET body=? WHERE id=? AND epoch=?').run(JSON.stringify(storyBodySchema.parse(session.body)), session.id, session.epoch)
  }
  private async freeze(session: StorySession, signal: AbortSignal, staticMessages?: PrepareChatStatic, audioOutput = false): Promise<void> {
    if (session.body.base) return
    this.assert(session, signal)
    const settings = session.body.settings, row = this.store.db.prepare('SELECT body FROM chat_window_frames WHERE conversation=?').get(session.conversation)
    const frame = row ? frameSchema.parse(JSON.parse(String(row.body))) : undefined
    const catalog = toolsFor(this.store).list().filter(tool => tool.enabled && tool.state === 'running').map(tool => `${tool.id}: ${tool.summary}`).join('\n')
    let extra: NativeMessage[] = [{ role: 'system', content: renderPrompt('emotion-rules') },
      { role: 'system', content: renderPrompt('tool-selector-text', { catalog }) }]
    if (session.body.version === 2) {
      if (!frame && !staticMessages) throw new BotError('STORY_STATIC_UNAVAILABLE', 'Ordinary static framing is unavailable')
      extra = frame ? [] : await staticMessages!(session.conversation, signal, settings, audioOutput)
    }
    const prepare = chatPreparation(this.store, this.media, session.conversation, () => [], settings.functionalPrompts,
      activeChatPreset(settings.chatPresets, resolveChatScene(this.store, session.conversation)), undefined,
      { id: `story-base:${session.id}`, cutoff: session.body.before, epoch: session.epoch, config: settings.chatContext,
        augmentation: { now: session.enteredAt, targets: [], proactive: false, settings, readOnly: true, asyncRefresh: true,
          freezeWindow: true, ...(session.body.version === 2 ? { omitActive: true } : {}), ...(frame ? { freezeFrame: frame } : {}), personaSnapshot: null } }, undefined, undefined, extra)
    const request = await prepare({ model: settings.chatInference.chat.model, messages: [] })
    this.assert(session, signal)
    session.body.base = request.messages.map(message => nativeMessageSchema.parse(message))
    this.save(session)
  }
  private async transcript(session: StorySession, signal: AbortSignal, cutoff = Number.MAX_SAFE_INTEGER): Promise<NativeMessage[]> {
    const rows = this.store.db.prepare(`SELECT m.body FROM messages m JOIN plugin_hidden_messages h ON h.conversation=m.conversation AND h.message=m.id
      WHERE h.story=? AND h.kind='story' AND m.seq<=? ORDER BY m.seq`).all(session.id,cutoff)
    const messages = rows.map(row => conversationMessageSchema.parse(JSON.parse(String(row.body))))
    const known = new Map(session.body.projections.map(item => [item.id, item.projection]))
    const fresh = messages.filter(message => !known.has(message.id))
    const added = await projectNewMessages(this.media, session.conversation, fresh, messages, undefined, conversationPresentation)
    this.assert(session, signal)
    for (const [index, message] of fresh.entries()) session.body.projections.push({ id: message.id, projection: added[index]! })
    this.save(session)
    const all = new Map(session.body.projections.map(item => [item.id, item.projection]))
    return messages.map(message => all.get(message.id)!)
  }
  private taskPrompt(session: StorySession, target: unknown): NativeMessage {
    return { role: 'system', content: renderPrompt('story-mode-task', { target: JSON.stringify(target) }, { ...session.body.settings.functionalPrompts, 'story-mode': session.body.prompt }) }
  }
  /** Story replies also carry the short explicit-content reinforcement; the closing diary does not. */
  private modePrompt(session: StorySession, target: unknown): NativeMessage[] {
    return [this.taskPrompt(session, target),
      { role: 'system', content: promptPolicy('story-explicit', session.body.settings.functionalPrompts) }]
  }
  /** Runs in the conversation's normal serialization barrier, including command-only sessions. */
  needsWake(conversation: string): boolean {
    const session = currentStory(this.store,conversation)
    if (session) { try { authorizeWindowAccess(this.store,conversation,session.body.access) } catch { return false } }
    return this.store.settings().enabled && this.allowed(conversation) && !!session && ['entering','closing'].includes(session.state) && !this.pendingReceipts(session.id)
  }
  private pendingReceipts(id: string): boolean {
    return !!this.store.db.prepare("SELECT 1 FROM qq_receipts r JOIN plugin_hidden_messages h ON h.conversation=r.conversation AND h.message=r.id WHERE h.story=? AND r.state IN ('pending','preparing','prepared') LIMIT 1").get(id)
  }
  async prepareMode(conversation: string, signal: AbortSignal, staticMessages?: PrepareChatStatic, audioOutput = false): Promise<boolean> {
    const session = currentStory(this.store, conversation)
    if (!session) return true
    if (session.state === 'closing' && this.pendingReceipts(session.id)) return false
    try { await this.freeze(session, signal, staticMessages, audioOutput) }
    catch (error) {
      this.assert(session,signal)
      session.body.error=error instanceof BotError?error.code:'STORY_CONTEXT_FAILED'
      this.complete(session,failedStoryDiary,signal)
      return true
    }
    if (session.state === 'entering') this.store.db.prepare("UPDATE story_sessions SET state='active' WHERE id=? AND state='entering'").run(session.id)
    if (session.state === 'closing') await this.finish(session, signal)
    return true
  }
  readonly generate: ChatGenerator = async (conversation, signal, dispatch) => {
    const session = currentStory(this.store, conversation)
    if (!session || session.state !== 'active') throw new BotError('STORY_MODE_CHANGED', 'Story mode is no longer active')
    this.assert(session, signal)
    const key = `story.turn.${digest(dispatch)}`
    const old = this.metadata.read(key)
    let binding: { messages: NativeMessage[]; inference: ReturnType<typeof captureInference>['chat']; access: ReturnType<typeof windowAccess> }
    if (old !== null) binding = z.object({ messages: z.array(nativeMessageSchema), inference: resolvedInferenceSchema, access: z.object({namespace:z.string(),identities:z.number(),deletions:z.number()}).nullable() }).strict().parse(old)
    else {
      const cutoff = Number(this.store.db.prepare(`SELECT coalesce(max(m.seq),0) n FROM tasks t,json_each(t.body,'$.messageIds') ids JOIN messages m ON m.conversation=t.conversation AND m.id=ids.value
        WHERE t.id=? OR json_extract(t.result,'$.dispatchId')=?`).get(dispatch,dispatch)!.n)
      const transcript = await this.transcript(session, signal, cutoff || Number.MAX_SAFE_INTEGER)
      const latest = this.store.db.prepare("SELECT m.id,json_extract(m.body,'$.sender') sender FROM messages m JOIN plugin_hidden_messages h ON h.conversation=m.conversation AND h.message=m.id WHERE h.story=? AND m.seq<=? AND json_extract(m.body,'$.direction')='in' ORDER BY m.seq DESC LIMIT 1").get(session.id,cutoff || Number.MAX_SAFE_INTEGER)
      binding = { messages: [...session.body.base!, ...this.modePrompt(session, latest ?? null), ...transcript], inference: captureInference(this.store, session.body.settings).chat, access: windowAccess(this.store, conversation) }
      this.metadata.write(key, binding)
      this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key, conversation)
    }
    const authorize = () => {
      this.assert(session, signal); authorizeWindowAccess(this.store, conversation, binding.access)
      if (currentStory(this.store, conversation)?.state !== 'active') throw new BotError('STORY_MODE_CHANGED', 'Story mode is ending')
    }
    try {
      return replySchema.parse(JSON.parse(z.string().parse(await runChatJob(this.store, {
        id: `${dispatch}:reply`, conversation, epoch: session.epoch, kind: 'reply', model: binding.inference.model, binding,
        offsetsMs: session.body.settings.chatRetry.offsetsMs, signal, authorize,
      }, async job => {
        const run = job.body.runId ? RoleRun.recover(this.store, job.body.runId) : RoleRun.queuedChat(this.store, resolveChatScene(this.store, conversation) === 'owner_private' ? 4 : 3, conversation, undefined, binding.inference, 'scene-v1')
        job.body.runId = run.snapshot.id; saveChatJob(this.store, job)
        const coordinator = new ToolCoordinator(this.metadata, new ToolBatchOwner(this.metadata, 8, 'ordered'), run.snapshot.id, [])
        if (run.snapshot.state === 'completed') return run.snapshot.final
        if (run.snapshot.state !== 'ready' || job.body.retries) run.retryChat(coordinator)
        return this.runtime.execute(run, { coordinator, authorize, queuedChat: true,
          validateResult: raw => { replySchema.parse(JSON.parse(raw)) },
          prepare: body => ({ ...body, messages: binding.messages, tools: [], tool_choice: 'none' }) },
        { prompt: renderPrompt('story-reply-task'), text: renderPrompt('story-reply-task'), images: true }, signal)
      })))).messages
    } catch (error) {
      if (inputLimit(error)) { this.end(conversation, 'limit'); return { silent: true } }
      throw error
    }
  }
  private async finish(session: StorySession, signal: AbortSignal): Promise<void> {
    this.assert(session, signal)
    let diary = failedStoryDiary
    let emotion: { delta: unknown } | undefined
    try {
      if (!session.body.summary) {
        const transcript = await this.transcript(session, signal)
        session.body.summary = { version: session.body.version, messages: [...session.body.base!, this.taskPrompt(session, null), ...transcript,
          { role: 'system', content: session.body.version === 2
            ? renderPrompt('story-diary-result-task', { tokens: session.body.settings.chatMemory.recentTokens,
              range: JSON.stringify({ story: session.id, messages: session.body.projections.map(item => item.id) }) }, session.body.settings.functionalPrompts)
            : renderPrompt('story-diary-task', { tokens: session.body.settings.chatMemory.recentTokens }, session.body.settings.functionalPrompts) }],
          inference: captureInference(this.store).recentSummary }
        this.save(session)
      }
      const binding = session.body.summary
      const decode = (raw: unknown) => validateOutput(() => {
        const output = binding.version === 2 ? diaryResultSchema.parse(JSON.parse(z.string().parse(raw)))
          : { diary: z.string().trim().min(1).parse(raw) }
        if (/^(?:```|\{|\[)/.test(output.diary)) throw new BotError(binding.version === 2 ? 'STORY_DIARY_RESULT_INVALID' : 'STORY_DIARY_INVALID', 'Diary must be natural-language prose')
        return output
      })
      const result = await runChatJob(this.store, { id: `story:${session.id}:diary`, conversation: session.conversation, epoch: session.epoch,
        kind: 'storyDiary', model: binding.inference.model, binding, offsetsMs: session.body.settings.chatRetry.offsetsMs, signal, authorize: () => this.assert(session, signal) }, async job => {
        const run = job.body.runId ? RoleRun.recover(this.store, job.body.runId) : RoleRun.queuedChat(this.store, 1, session.conversation, undefined, binding.inference)
        job.body.runId = run.snapshot.id; saveChatJob(this.store, job)
        const coordinator = new ToolCoordinator(this.metadata, new ToolBatchOwner(this.metadata, 8, 'ordered'), run.snapshot.id, [])
        if (run.snapshot.state === 'completed') return z.string().parse(run.snapshot.final)
        if (run.snapshot.state !== 'ready' || job.body.retries) run.retryChat(coordinator)
        return this.runtime.execute(run, { coordinator, authorize: () => this.assert(session, signal), queuedChat: true,
          validateResult: raw => { decode(raw) }, prepare: body => ({ ...body, messages: binding.messages, tools: [], tool_choice: 'none' }) },
        { prompt: renderPrompt('summary-task'), text: renderPrompt('summary-task'), images: true }, signal)
      })
      const output = decode(result)
      diary = output.diary
      if (binding.version === 2) emotion = { delta: 'emotionDelta' in output ? output.emotionDelta : undefined }
    } catch (error) {
      this.assert(session, signal)
      session.body.error = error instanceof BotError ? error.code : 'STORY_DIARY_FAILED'
    }
    this.complete(session,diary,signal,emotion)
  }
  private complete(session: StorySession, diary: string, signal: AbortSignal, emotion?: { delta: unknown }): void {
    this.store.transaction(() => {
      this.assert(session, signal)
      if (readStory(this.store, session.id)?.state === 'completed') return
      const end = Number(this.store.db.prepare('SELECT coalesce(max(m.seq),?) n FROM messages m JOIN plugin_hidden_messages h ON h.conversation=m.conversation AND h.message=m.id WHERE h.story=?').get(session.body.before + 1, session.id)!.n)
      const id = `story-diary:${session.id}`, message: ConversationMessage = { id, conversation: session.conversation, selfId: session.body.selfId, sender: session.body.selfId, name: 'Miku', time: Date.now(), direction: 'out',
        segments: [{ type: 'text', data: { text: renderPrompt('story-diary-entry', { diary }) } }, { type: 'story_diary', data: { story: session.id } }] }
      this.store.db.prepare("UPDATE behavior_opportunities SET state='expired',body=json_set(body,'$.endReason','story_mode') WHERE conversation=? AND state='pending' AND due<=?").run(session.conversation,Date.now())
      this.store.db.prepare('INSERT OR IGNORE INTO context_overrides VALUES(?,?,?,?,?)').run(session.conversation, id, end, JSON.stringify(message), session.id)
      if (emotion) {
        const mood = new ChatEmotion(this.store), dispatch = `story:${session.id}:diary`
        mood.stage(session.conversation, dispatch, session.epoch, dispatch, emotion.delta)
        mood.settle(session.conversation, dispatch, dispatch)
      }
      this.store.db.prepare("UPDATE tasks SET state='cancelled',error='STORY_MODE_ENDED' WHERE conversation=? AND state='queued' AND json_extract(body,'$.story')=?").run(session.conversation,session.id)
      session.body.diary = diary
      this.save(session)
      this.store.db.prepare("UPDATE story_sessions SET state='completed',ended_at=? WHERE id=?").run(Date.now(), session.id)
    })
  }
}
