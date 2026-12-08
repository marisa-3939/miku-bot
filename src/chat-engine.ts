import { pluginsFor } from './conversation-plugins.ts'
import { storyFor } from './story-runtime.ts'
import { currentStory } from './story-state.ts'
/** Platform-independent serialized chat scheduling over durable messages and reply batches. */
import { z } from 'zod'
import { deliveredReplySchema, silentReplySchema, type ReplyDelivery } from './speech.ts'
import { KnownToolFailure, ToolOutcomeUnknown } from './tool-batches.ts'
import { behaviorFor } from './behavior.ts'
import { BotError, type Settings } from './config.ts'
import { ChatEmotion } from './chat-emotion.ts'
import type { PlatformMessage, ParticipantId } from './chat-platform.ts'
import type { PrepareChatStatic } from './chat-static.ts'
import type { Store, Segment } from './store.ts'
import { RoleWaiting } from './role-dispatcher.ts'
import { deliverChatBatch, chatDeliverySchema, type ChatDeliveryProvider } from './chat-delivery.ts'
import { generatedGroupReplySchema, generatedReplySchema, replySegments, type GeneratedGroupReply, type RichReply } from './qq-output.ts'
import { resolveChatScene } from './memory-identities.ts'
import { EventMemory } from './event-memory.ts'
/** Counted inference receives a fixed conversation and dispatch identity. */
export type ChatGenerator = ((conversation: string, signal: AbortSignal, dispatchId: string, delivery?: ReplyDelivery) => Promise<string | (string | RichReply)[] | GeneratedGroupReply | z.infer<typeof deliveredReplySchema> | z.infer<typeof silentReplySchema>>) & {
  /** Finish asynchronous prerequisites while incoming messages can still revise the batch. */
  beforeFreeze?: (conversation: string, signal: AbortSignal, dispatchId: string, cutoff: number) => Promise<void>
  /** Assemble the ordinary static catalog without starting a reply or mood capture. */
  staticMessages?: PrepareChatStatic
}
/** Routing metadata is opaque to the chat scheduler; the input owner controls admission. */
export interface ChatRoute { target: string; type: string; mention: boolean; event?: 'quote' | 'proactiveReply' }
/** Platform policy is supplied by the input owner rather than inferred from conversation IDs. */
export interface ChatAccess {
  allowed(conversation: string, settings: Settings, route: ChatRoute): boolean
  beforeReply?(conversation: string, settings: Settings, route: ChatRoute, dispatch: string): Promise<'skipped' | 'cancelled' | undefined>
}
/** One scheduler serializes generation and delivery for each admitted conversation. */
export class ConversationChat {
  /** Wake an admitted receipt after its owning transaction commits. */
  wake(conversation: string): void { this.schedule(conversation) }
  /** Maintenance must not reset a running conversation or its coalescing deadline. */
  wakePending(conversation: string): void { if(!this.timers.has(conversation)&&!this.running.has(conversation))this.schedule(conversation) }
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private running = new Map<string, Promise<void>>()
  protected lifetime = new AbortController()
  protected receptions = new Set<Promise<void>>()
  private conversationSignals = new Map<string, AbortController>()
  private activeTargets = new Map<string, Set<string>>()
  private activeDispatches = new Map<string, string>()
  private unsubscribeClear: () => void
  constructor(protected store: Store, private generate: ChatGenerator, private transport: ChatDeliveryProvider,
    private access: ChatAccess) {
    this.unsubscribeClear = store.onContextCleared(conversation => this.conversationSignals.get(conversation)?.abort())
  }
  /** Whether admitted work is queued, running or being accepted. */
  get busy(): boolean { return this.timers.size > 0 || this.running.size > 0 || this.receptions.size > 0 }
  /** Cancel replies triggered by one recalled message without cancelling unrelated queued input.
   * @param conversation - Owning conversation.
   * @param message - Recalled platform message identity.
   * @returns Settlement of a matching active batch.
   */
  async recall(conversation: string, message: string): Promise<void> {
    behaviorFor(this.store)?.recallOwnerMessage(conversation, message)
    const rows = this.store.db.prepare("SELECT id,body,result FROM tasks WHERE conversation=? AND state IN ('queued','generating','delivering','waiting_model','sending')").all(conversation)
    const matched = rows.filter(row => z.object({ messageIds: z.array(z.string()).default([]) }).loose()
      .parse(JSON.parse(String(row.body))).messageIds.includes(message))
    if(behaviorFor(this.store)?.incomingTurns.settling(conversation)) {
      for(const row of matched)this.store.db.prepare("UPDATE tasks SET state='cancelled',error='QQ_MESSAGE_RECALLED' WHERE id=?").run(String(row.id))
      return
    }
    const activeDispatch = this.activeDispatches.get(conversation)
    const frozenTrigger = matched.length > 0 && activeDispatch !== undefined && !!this.store.db.prepare(`SELECT 1 FROM chat_turns t,
      json_each(t.body,'$.sequences') s JOIN messages m ON m.seq=CAST(s.value AS INTEGER)
      WHERE t.id=? AND m.conversation=? AND m.id=?`).get(activeDispatch, conversation, message)
    const active = (this.activeTargets.get(conversation)?.has(message) ?? false) || frozenTrigger
    const dispatches = new Set(matched.map(row => row.result ? z.object({ dispatchId: z.string().optional() }).loose()
      .parse(JSON.parse(String(row.result))).dispatchId ?? String(row.id) : String(row.id)))
    if (active && activeDispatch) dispatches.add(activeDispatch)
    this.store.transaction(() => {
      for (const row of rows) {
        const dispatch = row.result ? z.object({ dispatchId: z.string().optional() }).loose()
          .parse(JSON.parse(String(row.result))).dispatchId : undefined
        if (!matched.includes(row) && (!dispatch || !dispatches.has(dispatch))) continue
        this.store.db.prepare("UPDATE tasks SET state='cancelled',error='QQ_MESSAGE_RECALLED' WHERE id=?").run(String(row.id))
      }
      for (const dispatch of dispatches) {
        this.store.db.prepare("UPDATE chat_deliveries SET state='cancelled' WHERE id=? AND state IN ('ready','waiting')").run(dispatch)
        this.store.db.prepare("UPDATE chat_jobs SET state='cancelled' WHERE id LIKE ? AND state NOT IN ('completed','failed')").run(`${dispatch}:%`)
      }
    })
    if (active) {
      this.conversationSignals.get(conversation)?.abort(new BotError('QQ_MESSAGE_RECALLED', 'Reply target was recalled'))
      await this.running.get(conversation)
    }
  }
  /** Persist an adapter-validated input inside its caller-owned receipt transaction.
   * @param message - Platform identity, role, content and time admitted by the adapter.
   * @param bot - Companion identity for the stored message projection.
   * @param route - Adapter-owned delivery metadata.
   * @returns Whether a new input and queued task were inserted; scheduling follows the receipt commit.
   */
  admit(message: PlatformMessage & { role: 'user' }, bot: ParticipantId, route: ChatRoute, meaningful=true): boolean {
    if (!this.access.allowed(message.conversation, this.store.settings(), route)) throw new BotError('CHAT_ACCESS_DENIED', 'Conversation input is disabled')
    storyFor(this.store)?.beforeInput(message.conversation)
    if (!this.store.append({ id: message.id, conversation: message.conversation, selfId: bot, sender: message.participant,
      name: message.name, time: message.time, direction: 'in', segments: message.segments })) return false
    const stored = { id: message.id, conversation: message.conversation, selfId: bot, sender: message.participant,
      name: message.name, time: message.time, direction: 'in' as const, segments: message.segments }
    const command = pluginsFor(this.store).consume(stored)
    const story = command ? null : storyFor(this.store)?.admitted(stored)
    this.store.db.prepare('INSERT INTO tasks(id,conversation,state,selected,body) VALUES(?,?,?,?,?)').run(
      `${message.conversation}:${message.id}`, message.conversation, 'queued', 1,
      JSON.stringify({ ...route, messageIds: [message.id], ...(command ? { control: command.notice } : {}), ...(story ? { story } : {}) }))
    if (!command && !story && !currentStory(this.store, message.conversation)) {
      if (!message.conversation.startsWith('qq:') && message.segments.some(segment => ['text','image','file','record'].includes(segment.type)))
        behaviorFor(this.store)?.ownerMessage(message.conversation, message.id, Date.now())
      behaviorFor(this.store)?.incoming(message.conversation,route,meaningful,message.id)
    }
    return true
  }
  /** Cancel only the active batch; later queued inputs retain their history and admission. */
  async cancel(conversation: string): Promise<void> {
    let ids = this.store.db.prepare("SELECT id FROM tasks WHERE conversation=? AND state IN ('generating','delivering','waiting_model')").all(conversation)
    if (!ids.length && !this.running.has(conversation)) {
      ids = this.store.db.prepare("SELECT id FROM tasks WHERE conversation=? AND state='queued'").all(conversation)
      const timer = this.timers.get(conversation)
      if (timer) clearTimeout(timer)
      this.timers.delete(conversation)
    }
    this.store.transaction(() => {
      for (const row of ids) {
        const dispatch = this.store.db.prepare('SELECT result FROM tasks WHERE id=?').get(String(row.id))
        const value = dispatch?.result ? z.object({ dispatchId: z.string().optional() }).loose().parse(JSON.parse(String(dispatch.result))) : null
        const id = value?.dispatchId ?? String(row.id)
        this.store.db.prepare("UPDATE chat_deliveries SET state='cancelled' WHERE id=? AND state IN ('ready','waiting')").run(id)
        this.store.db.prepare("UPDATE chat_jobs SET state='cancelled' WHERE id LIKE ? AND state NOT IN ('completed','failed')").run(`${id}:%`)
        this.store.db.prepare("UPDATE tasks SET state='cancelled',error='CHAT_CANCELLED' WHERE id=?").run(String(row.id))
      }
    })
    this.conversationSignals.get(conversation)?.abort(new BotError('CHAT_CANCELLED', 'The current reply was cancelled'))
    await this.running.get(conversation)
    if (this.store.db.prepare("SELECT id FROM tasks WHERE conversation=? AND state='queued'").get(conversation)) this.schedule(conversation)
  }
  protected schedule(conversation: string): void {
    if (!currentStory(this.store,conversation) && this.store.db.prepare("SELECT id FROM tasks WHERE conversation=? AND state='waiting_model'").get(conversation)) return
    const old = this.timers.get(conversation)
    if (old) clearTimeout(old)
    this.timers.set(
      conversation,
      setTimeout(() => {
        this.timers.delete(conversation)
        if (this.store.db.prepare("SELECT id FROM tasks WHERE conversation=? AND state='evaluating'").get(conversation)) return
        if (this.running.has(conversation)) return
        const controller = new AbortController()
        this.conversationSignals.set(conversation, controller)
        const signal = AbortSignal.any([this.lifetime.signal, controller.signal])
        const pending = this.store.db.prepare("SELECT id FROM chat_deliveries WHERE conversation=? AND state IN ('ready','waiting') ORDER BY rowid LIMIT 1").get(conversation)
        if (pending) {
          const targets = this.store.db.prepare('SELECT body FROM chat_deliveries WHERE id=?').get(String(pending.id))
          const batch = chatDeliverySchema.parse(JSON.parse(String(targets?.body)))
          this.activeDispatches.set(conversation, String(pending.id))
          this.activeTargets.set(conversation, new Set(batch.ids.flatMap(id => {
            const row = this.store.db.prepare('SELECT body FROM tasks WHERE id=?').get(id)
            return row ? z.object({ messageIds: z.array(z.string()).default([]) }).loose().parse(JSON.parse(String(row.body))).messageIds : []
          })))
        }
        const work = (pending ? deliverChatBatch(this.store, this.transport, String(pending.id), signal) : this.reply(conversation, signal))
          .catch((error: unknown) => {
            this.store.audit('chat_failed', {
              conversation,
              message: error instanceof Error ? error.message : String(error),
            })
          })
          .finally(() => {
            this.running.delete(conversation)
            this.conversationSignals.delete(conversation)
            this.activeTargets.delete(conversation)
            this.activeDispatches.delete(conversation)
            if (pending && !this.lifetime.signal.aborted) this.store.closeChatTurn(String(pending.id))
            const mode=currentStory(this.store,conversation)
            const waitingTransition=!!mode&&['entering','closing'].includes(mode.state)&&!storyFor(this.store)?.needsWake(conversation)
            if (
              !waitingTransition && !this.lifetime.signal.aborted &&
              (storyFor(this.store)?.needsWake(conversation) || this.store.db.prepare("SELECT id FROM tasks WHERE conversation=? AND state='queued'").get(conversation) ||
                this.store.db.prepare("SELECT id FROM chat_deliveries WHERE conversation=? AND state IN ('ready','waiting')").get(conversation))
            )
              this.schedule(conversation)
          })
        this.running.set(conversation, work)
      }, !currentStory(this.store,conversation) && behaviorFor(this.store) && resolveChatScene(this.store,conversation)!=='social'?0:this.store.settings().coalesceMs),
    )
  }
  private async reply(conversation: string, signal: AbortSignal): Promise<void> {
    if (await this.control(conversation, signal)) return
    if (await storyFor(this.store)?.prepareMode(conversation, signal, this.generate.staticMessages, this.transport.audioOutput === true) === false) return

    let rows = this.store.db
      .prepare("SELECT id,body,result FROM tasks WHERE conversation=? AND state='queued' ORDER BY rowid")
      .all(conversation)
    const mode = rows[0] ? JSON.parse(String(rows[0].body)).story ?? null : null
    rows = rows.filter(row => !JSON.parse(String(row.body)).control && (JSON.parse(String(row.body)).story ?? null) === mode)
    const recovered = rows[0]?.result ? z.object({ dispatchId: z.string().optional() }).loose()
      .parse(JSON.parse(String(rows[0].result))).dispatchId : undefined
    if (recovered) rows = rows.filter(row => row.result !== null &&
      z.object({ dispatchId: z.string().optional() }).loose().parse(JSON.parse(String(row.result))).dispatchId === recovered)
    if (rows[0] && JSON.parse(String(rows[0].body)).behavior) rows = rows.slice(0,1)
    else rows = rows.filter(row => !JSON.parse(String(row.body)).behavior)
    const runtime=behaviorFor(this.store)
    let admission:Awaited<ReturnType<NonNullable<typeof runtime>['incomingTurns']['prepare']>>|undefined
    if(!mode && runtime && rows[0] && !JSON.parse(String(rows[0].body)).behavior && resolveChatScene(this.store,conversation)!=='social') {
      try {
        const savedTurn=recovered?runtime.incomingTurns.read(recovered):null
        const resumePreparation=savedTurn!==null&&['admitted','judging','quiet'].includes(savedTurn.state)
          &&this.store.getMeta(`chat.dispatch.v2.${recovered}`,null)===null
        if(resumePreparation || !recovered && !this.store.db.prepare('SELECT 1 FROM behavior_decisions WHERE id=?').get(String(rows[0].id))) {
          admission=resumePreparation&&savedTurn?.state==='admitted'?{
            dispatch:savedTurn.dispatch,taskIds:savedTurn.taskIds,messageIds:savedTurn.acceptedMessageIds,cutoff:savedTurn.cutoff}
            :await runtime.incomingTurns.prepare(conversation,signal)
          while(admission) {
            await this.generate.beforeFreeze?.(conversation,signal,admission.dispatch,admission.cutoff)
            signal.throwIfAborted()
            if(!runtime.incomingTurns.reopen(conversation,admission.dispatch))break
            admission=await runtime.incomingTurns.prepare(conversation,signal)
          }
        }
      }
      catch(error) {
        if(!signal.aborted)this.store.transaction(()=>{
          if(error instanceof RoleWaiting){
            this.store.db.prepare("UPDATE tasks SET state='waiting_model',result=?,error=? WHERE conversation=? AND state='queued' AND json_extract(body,'$.behavior') IS NULL")
              .run(JSON.stringify({model:error.model,runId:error.runId,reason:error.reason,dispatchId:admission?.dispatch??recovered??String(rows[0]!.id)}),error.message,conversation)
            return
          }
          const code=error instanceof BotError?error.code:'AIR_READING_FAILED'
          this.store.db.prepare("UPDATE tasks SET state='failed',error=? WHERE conversation=? AND state='queued' AND json_extract(body,'$.behavior') IS NULL").run(code,conversation)
          this.store.setMeta('behavior.degraded',{active:true,error:code,time:Date.now()})
        })
        throw error
      }
      if(admission===null)return
      if(admission){
        const selected=new Set(admission.taskIds)
        rows=this.store.db.prepare("SELECT id,body,result FROM tasks WHERE conversation=? AND state='queued' ORDER BY rowid").all(conversation).filter(row=>selected.has(String(row.id)))
      }
    }
    const first = rows[0],
      last = rows.at(-1)
    if (!first || !last) return
    const dispatch=recovered??admission?.dispatch??String(first.id)
    const ids = rows.map(row => String(row.id))
    this.activeDispatches.set(conversation, dispatch)
    this.activeTargets.set(conversation, new Set(rows.flatMap(row =>
      z.object({ messageIds: z.array(z.string()).default([]) }).loose().parse(JSON.parse(String(row.body))).messageIds)))
    const task = z
      .object({ target: z.string(), type: z.string(), mention: z.boolean() })
      .loose()
      .parse(JSON.parse(String(last.body)))
    task.mention = rows.some(row => z.object({ mention: z.boolean() }).loose().parse(JSON.parse(String(row.body))).mention)
    const mark = (state: string, result?: unknown, error?: string): void => {
      this.store.transaction(() => {
        for (const id of ids)
          this.store.db
            .prepare('UPDATE tasks SET state=?,result=?,error=? WHERE id=?')
            .run(state, result === undefined ? null : JSON.stringify(result), error ?? null, id)
      })
    }
    const settings = this.store.settings()
    const epoch = this.store.contextEpoch(conversation)
    if (!this.access.allowed(conversation, settings, task)) {
      mark('skipped')
      return
    }
    mark('generating', { dispatchId: dispatch })
    try {
      const semantic = mode || admission?undefined:await behaviorFor(this.store)?.beforeReply(conversation,dispatch,signal,[...this.activeTargets.get(conversation)!])
      if (semantic) { mark(semantic); return }
      const decision = mode ? undefined : await this.access.beforeReply?.(conversation, settings, task, dispatch)
      if (decision) { mark(decision); return }
      const hasVisibleReply = () => !!this.store.db.prepare(`SELECT 1 FROM chat_deliveries d,json_each(d.body,'$.items') i
        WHERE d.conversation=? AND json_extract(d.body,'$.dispatchId')=? AND json_extract(i.value,'$.state')='sent' LIMIT 1`).get(conversation,dispatch)
      const groupMessages = (group: GeneratedGroupReply): Segment[][] => {
        if (!/^qq:\d+:group:\d+$/.test(conversation)) throw new BotError('CHAT_REPLY_INVALID', 'Group output requires its owning QQ group')
        const messages = group.messages.map(replySegments)
        if (!hasVisibleReply() && group.replyToTrigger && group.replyTarget) messages[0] = [
          {type:'reply',data:{id:group.replyTarget.messageId}}, {type:'at',data:{qq:group.replyTarget.senderId}},
          {type:'text',data:{text:' '}}, ...messages[0]!,
        ]
        return messages
      }
      const deliver = async (messages: Segment[][], deliveryId: string, groupReply = false, intermediate = false) => {
        const failurePrefix = intermediate ? 'CHAT_TEXT' : 'VOICE'
        const previous = this.store.db.prepare('SELECT state FROM chat_deliveries WHERE id=?').get(deliveryId)?.state
        if (previous === 'sent') return { delivered: true as const, deliveryId }
        if (previous === 'unknown' || previous === 'sending') throw new ToolOutcomeUnknown(deliveryId)
        if (previous === 'failed' || previous === 'cancelled') throw new KnownToolFailure(`${failurePrefix}_DELIVERY_FAILED`)
        const route = behaviorFor(this.store)?.route(conversation,dispatch,task)
        if (route) { task.type=route.type; task.target=route.target; task.mention=route.mention }
        try { await this.transport.validate?.(conversation, messages) }
        catch (error) { throw new KnownToolFailure(error instanceof BotError ? error.code : `${failurePrefix}_VALIDATION_FAILED`) }
      const cutoff = this.store.db.prepare(`SELECT max(CAST(s.value AS INTEGER)) cutoff FROM chat_turns t,
        json_each(t.body,'$.sequences') s WHERE t.id=?`).get(dispatch)?.cutoff
      if (!runtime?.incomingTurns.read(dispatch) && cutoff !== null && cutoff !== undefined) {
        const admitted = this.store.db.prepare(`SELECT t.id,t.body FROM tasks t JOIN messages m
          ON t.id=m.conversation||':'||m.id WHERE t.conversation=? AND t.state='queued' AND m.seq<=? ORDER BY m.seq`)
          .all(conversation, Number(cutoff))
        this.store.transaction(() => {
          for (const row of admitted) {
            ids.push(String(row.id))
            task.mention ||= z.object({ mention: z.boolean() }).loose().parse(JSON.parse(String(row.body))).mention
            this.store.db.prepare("UPDATE tasks SET state='generating',result=? WHERE id=? AND state='queued'")
              .run(JSON.stringify({ dispatchId: dispatch }), String(row.id))
          }
        })
      }
      const latest = this.store.settings()
      const stillAllowed = this.access.allowed(conversation, latest, task)
      const stillOwned = ids.every(id => this.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(id)?.state === 'generating')
      if (signal.aborted || !stillAllowed || !stillOwned || this.store.contextEpoch(conversation) !== epoch) {
        mark('cancelled')
        throw new KnownToolFailure(`${failurePrefix}_DELIVERY_CANCELLED`)
      }
        const delivery = chatDeliverySchema.parse({ dispatchId: dispatch, ...(mode ? {story:mode} : {}), concludesTurn: !intermediate && deliveryId !== dispatch,
          ...(intermediate ? {intermediate:true} : {}), ids, target: task.target, type: task.type,
          mention: groupReply || hasVisibleReply() ? false : task.mention, version: null, ...settings.chatDelivery,
          items: messages.map(segments => ({ text: segments.filter(part => part.type === 'text').map(part => part.data.text).join(''),
            segments, state: 'pending', nextAt: null, messageId: null })) })
        if (!previous) this.store.transaction(() => {
          this.store.db.prepare('INSERT INTO chat_deliveries VALUES(?,?,?,?,?)').run(deliveryId, conversation, epoch, 'ready', JSON.stringify(delivery))
          for (const id of ids) this.store.db.prepare("UPDATE tasks SET state='delivering',result=?,error=NULL WHERE id=?")
            .run(JSON.stringify({ dispatchId: dispatch, deliveryId }), id)
        })
        try { await deliverChatBatch(this.store, this.transport, deliveryId, signal) }
        catch (error) {
          const state = this.store.db.prepare('SELECT state FROM chat_deliveries WHERE id=?').get(deliveryId)?.state
          if (state === 'failed') {
            mark('generating', { dispatchId: dispatch })
            throw new KnownToolFailure(error instanceof BotError ? error.code : `${failurePrefix}_DELIVERY_FAILED`)
          }
          throw error
        }
        const state = this.store.db.prepare('SELECT state FROM chat_deliveries WHERE id=?').get(deliveryId)?.state
        if (state !== 'sent') throw new ToolOutcomeUnknown(deliveryId)
        return { delivered: true as const, deliveryId }
      }
      const generator = mode ? storyFor(this.store)?.generate : this.generate
      if (!generator) throw new BotError('STORY_UNAVAILABLE','Story runtime is unavailable')
      const generated = await generator(conversation, signal, dispatch, {
        audioOutput: this.transport.audioOutput === true,
        checkAudio: async () => {
          if (!this.transport.audioOutput || !this.transport.checkAudio) throw new BotError('AUDIO_UNAVAILABLE','Audio delivery is unavailable')
          await this.transport.checkAudio()
        },
        deliver: (segments, callId) => deliver([segments], `${dispatch}:tool:${callId}`),
        intermediate: (reply, responseId) => {
          const messages = Array.isArray(reply) ? z.array(generatedReplySchema).min(1).parse(reply).map(replySegments)
            : groupMessages(generatedGroupReplySchema.parse(reply))
          return deliver(messages, `${dispatch}:text:${responseId}`, !Array.isArray(reply), true)
        },
      })
      if (deliveredReplySchema.safeParse(generated).success) return
      if (silentReplySchema.safeParse(generated).success) {
        this.store.transaction(() => {
          const delivered = hasVisibleReply()
          mark(delivered ? 'sent' : 'skipped', {silent:true,dispatchId:dispatch})
          if (!mode && !signal.aborted && this.store.contextEpoch(conversation) === epoch && this.access.allowed(conversation, this.store.settings(), task))
            new ChatEmotion(this.store).settle(conversation, dispatch, 'silent')
          if (delivered) { new EventMemory(this.store).delivered(dispatch); behaviorFor(this.store)?.delivered(conversation,dispatch) }
        })
        return
      }
      if (typeof generated === 'object' && !Array.isArray(generated)) {
        const group = generatedGroupReplySchema.parse(generated)
        const messages = groupMessages(group)
        await deliver(messages, dispatch, true)
        return
      }
      const messages = z.array(generatedReplySchema).min(1).parse(typeof generated === 'string' ? [generated] : generated)
      await deliver(messages.map(replySegments), dispatch)
    } catch (error) {
      if (this.lifetime.signal.aborted || this.store.db.prepare('SELECT id FROM chat_deliveries WHERE id=?').get(dispatch)) throw error
      const state = this.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(dispatch)?.state
      if (state === 'sent') { this.store.audit('chat_cleanup_after_delivery_failed',{dispatchId:dispatch}); throw error }
      mark(
        state === 'sending' || state === 'unknown' || error instanceof ToolOutcomeUnknown || error instanceof BotError && /UNKNOWN/.test(error.code)
          ? 'unknown' : state === 'cancelled' || this.store.contextEpoch(conversation) !== epoch ? 'cancelled'
          : error instanceof RoleWaiting ? 'waiting_model' : 'failed',
        error instanceof RoleWaiting && state !== 'cancelled' && this.store.contextEpoch(conversation) === epoch
          ? { model: error.model, runId: error.runId, reason: error.reason, dispatchId:dispatch } : undefined,
        error instanceof Error ? error.message : String(error),
      )
      throw error
    } finally {
      if (!this.lifetime.signal.aborted && this.store.db.prepare('SELECT state FROM tasks WHERE id=?').get(dispatch)?.state !== 'waiting_model')
        this.store.closeChatTurn(dispatch)
    }
  }
  private async control(conversation: string, signal: AbortSignal): Promise<boolean> {
    const row = this.store.db.prepare("SELECT id,body FROM tasks WHERE conversation=? AND state='queued' AND json_extract(body,'$.control') IS NOT NULL ORDER BY rowid LIMIT 1").get(conversation)
    if (!row) return false
    const value = z.object({control:z.string(),target:z.string(),type:z.string(),mention:z.boolean()}).loose().parse(JSON.parse(String(row.body)))
    const id = String(row.id)
    const body = chatDeliverySchema.parse({ target:value.target,type:value.type,mention:value.mention, control: true, ids:[id], version:null, minimumDelayMs:0, maximumDelayMs:0,
      items:[{text:value.control,state:'pending',nextAt:null,messageId:null}] })
    this.store.db.prepare('INSERT OR IGNORE INTO chat_deliveries VALUES(?,?,?,?,?)').run(id,conversation,this.store.contextEpoch(conversation),'ready',JSON.stringify(body))
    await deliverChatBatch(this.store,this.transport,id,signal)
    return true
  }
  /** Resume only tasks that were never dispatched; unknown sends remain stopped. */
  resume(): void {
    for (const row of this.store.db.prepare("SELECT conversation FROM story_sessions WHERE state IN ('entering','closing')").all())
      if (storyFor(this.store)?.needsWake(String(row.conversation)) && this.transport.owns(String(row.conversation)) && this.access.allowed(String(row.conversation),this.store.settings(),{target:String(row.conversation),type:'private',mention:false})) this.schedule(String(row.conversation))
    for (const row of this.store.db.prepare("SELECT id,conversation FROM tasks WHERE state='evaluating'").all())
      if (this.transport.owns(String(row.conversation))) this.store.db.prepare("UPDATE tasks SET state='interrupted',error='POLICY_RESTART_INSPECTION' WHERE id=?").run(String(row.id))
    for (const row of this.store.db.prepare("SELECT DISTINCT conversation FROM tasks WHERE state='queued'").all())
      if (this.transport.owns(String(row.conversation))) this.schedule(String(row.conversation))
    for (const row of this.store.db.prepare("SELECT DISTINCT conversation FROM chat_deliveries WHERE state IN ('ready','waiting')").all())
      if (this.transport.owns(String(row.conversation))) this.schedule(String(row.conversation))
  }
  /** Requeue only the captured model when its provider permits admission; sampling is retained.
   * @param eligible - Controller model/gateway admission check without a probe inference.
   */
  resumeWaiting(eligible: (model: string) => boolean): void {
    const conversations = new Set<string>()
    this.store.transaction(() => {
      for (const row of this.store.db.prepare("SELECT id,conversation,result FROM tasks WHERE state='waiting_model'").all()) {
        if (!this.transport.owns(String(row.conversation))) continue
        const result = z.object({ model: z.string(), runId: z.string(), reason: z.string(), dispatchId:z.string().optional() }).strict().parse(JSON.parse(String(row.result)))
        if (!eligible(result.model)) continue
        this.store.db.prepare("UPDATE tasks SET state='queued',error=NULL WHERE id=? AND state='waiting_model'").run(String(row.id))
        conversations.add(String(row.conversation))
      }
    })
    for (const conversation of conversations) this.schedule(conversation)
  }
  /** Cancel model work, remove timers and await reply settlement. */
  async close(): Promise<void> {
    this.unsubscribeClear()
    this.lifetime.abort()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    await Promise.allSettled(this.receptions)
    await Promise.allSettled(this.running.values())
  }
}
