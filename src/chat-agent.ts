import { storyPaused } from './story-state.ts'
import { validateOutput } from './inference-failure.ts'
import { PersonaMemory } from './persona-memory.ts'
import { personaFor } from './persona-runtime.ts'
import { summaryMedia } from './chat-participation.ts'
import { nativeMessageSchema } from './window-entries.ts'
/** conversation replies reuse durable layered context through a controller-owned inference lease. */
import { ChatEmotion } from './chat-emotion.ts'
import { WindowRefresh, windowRefreshFor } from './window-refresh.ts'
import { deliveredReplySchema, silentReplySchema, type SpeechSynthesis } from './speech.ts'
import { captureInference } from './inference.ts'
import { inferenceSnapshotSchema } from './inference-config.ts'
import { markChatInference } from './chat-inference.ts'
import { z } from 'zod'
import { behaviorFor } from './behavior.ts'
import { timerChoiceSchema } from './timer-policy.ts'
import { renderPrompt } from './functional-prompts.ts'
import { readFrozenSettings } from './prompt-migration.ts'
import { AttachmentStore } from './attachments.ts'
import { Store } from './store.ts'
import type { MetadataStore } from './model-state.ts'
import { RoleRun } from './run-owner.ts'
import { ToolBatchOwner } from './tool-batches.ts'
import { ToolCoordinator } from './tool-coordinator.ts'
import { chatPreparation } from './conversation-context.ts'
import { chatStaticMessages } from './chat-static.ts'
import { RoleDispatcher } from './role-dispatcher.ts'
import type { ChatGenerator } from './chat-engine.ts'
import { BotError, digest } from './config.ts'
import { activeChatPreset, chatSceneSchema, chatRequestLimits } from './chat-presets.ts'
import { resolveChatScene } from './memory-identities.ts'
import { captureMasterTemplate } from './master-template.ts'
import { parseChatMessages } from './chat-output.ts'
import { runChatJob, saveChatJob, readChatJob } from './chat-jobs.ts'
import type { MemoryRuntime } from './memory-runtime.ts'
import { type MemoryVectorSearch } from './event-memory.ts'
import { KnownToolFailure } from './tool-batches.ts'
import { installChatTools } from './chat-tools.ts'
import { ToolTurn } from './tool-turn.ts'
import { toolsFor } from './tool-registry.ts'
import { parseQqReply, parseQqGroupReply, generatedGroupReplySchema, generatedReplySchema, qqReplyTargetSchema, type GeneratedGroupReply, type RichReply } from './qq-output.ts'
import { windowAccess, authorizeWindowAccess } from './window-augmentation.ts'

const behaviorActionsSchema=z.object({nextOpportunity:z.unknown().nullable().optional(),socialAction:z.enum(['post','reply']).optional(),nextTimer:timerChoiceSchema.optional()}).strict()

/** Connect replies and threshold summaries to counted, isolated Chat runs.
 * @param store - Protected settings, messages and counted requests.
 * @param metadata - Durable run and admitted-tool records.
 * @param attachments - Conversation-scoped local media and on-demand file extraction.
 * @param runtime - A controller-selected in-process agent lane.
 * @param maxToolCalls - Validated deployment limit for complete native batches.
 * @returns A generator using conversation memory, the retained conversation window and admitted tool results.
 */
export function createChatGenerator(store: Store, metadata: MetadataStore, attachments: AttachmentStore,
  runtime: Pick<RoleDispatcher, 'execute'>, maxToolCalls: number,
  access?: (conversation: string) => boolean, memoryRuntime?: MemoryRuntime, vectors?: MemoryVectorSearch, speech?: SpeechSynthesis): ChatGenerator {
  z.number().int().min(1).max(8).parse(maxToolCalls)
  const refresh = windowRefreshFor(store) ?? new WindowRefresh(store,metadata,runtime,access ?? (()=>true),memoryRuntime)
  summaryMedia(store,attachments)
  const beforeFreeze: NonNullable<ChatGenerator['beforeFreeze']> = async (conversation, signal, dispatchId, cutoff) => {
    signal.throwIfAborted()
    memoryRuntime?.syncContexts()
    if(storyPaused(store,conversation)) return
    if(metadata.read(`chat.dispatch.v2.${dispatchId}`)===null&&store.settings().personaMemory.enabled){
      const persona=personaFor(store)
      if(!persona)throw new BotError('PERSONA_UNAVAILABLE','Persona guidance admission is not running')
      await persona.beforeReply(conversation,dispatchId,cutoff)
    }
    signal.throwIfAborted()
  }
  const generate: ChatGenerator = async (conversation, signal, dispatchId, delivery) => {
    memoryRuntime?.syncContexts()
    if(storyPaused(store,conversation)) throw new BotError('STORY_MODE_CHANGED','Story mode owns this conversation')
    const key = `chat.dispatch.v2.${dispatchId}`
    const existing = metadata.read(key)
    if (existing === null && metadata.read(`chat.dispatch.${dispatchId}`) !== null)
      throw new BotError('CHAT_CONTEXT_POLICY_CHANGED', 'The queued legacy reply requires inspection before using layered context')
    if (existing === null) behaviorFor(store)?.timerNotice(conversation,dispatchId)
    const capturedScene = existing === null ? resolveChatScene(store, conversation) : undefined
    const currentSettings = store.settings()
    const master = existing === null ? captureMasterTemplate(store, conversation, activeChatPreset(currentSettings.chatPresets, capturedScene)) : null
    const initialInference = existing === null ? captureInference(store, currentSettings) : undefined
    const selectedTasks = existing === null ? store.db.prepare(`SELECT body FROM tasks WHERE conversation=? AND
      (id=? OR json_extract(result,'$.dispatchId')=?)`).all(conversation, dispatchId, dispatchId)
      .map(row => z.object({ messageIds: z.array(z.string()).default([]), behavior: z.object({ trigger: z.enum(['timer','plan','greeting','backlog']), opportunity: z.string() }).optional() }).loose().parse(JSON.parse(String(row.body))))
      .map(task => {
        if (task.behavior?.trigger !== 'backlog') return { ...task, proactive: task.behavior !== undefined }
        const deferred = store.db.prepare('SELECT body FROM behavior_opportunities WHERE id=?').get(task.behavior.opportunity)
        const source = z.object({ originTrigger: z.string().optional(), dispatch: z.string().optional() }).loose().parse(JSON.parse(String(deferred?.body ?? '{}')))
        const origin = source.originTrigger === 'incoming' && source.dispatch ? store.db.prepare('SELECT body FROM tasks WHERE id=?').get(source.dispatch) : undefined
        return { ...task, proactive: source.originTrigger !== 'incoming', messageIds: origin
          ? z.object({ messageIds: z.array(z.string()) }).loose().parse(JSON.parse(String(origin.body))).messageIds : task.messageIds }
      }) : []
    const proactive = selectedTasks.some(task => task.proactive)
    const incomingTurn = behaviorFor(store)?.incomingTurns.read(dispatchId)
    const accepted = incomingTurn?.acceptedMessageIds ?? selectedTasks.flatMap(task => task.messageIds)
    const cutoff = incomingTurn?.cutoff ?? store.messageSequence(conversation)
    const groupProtocol = existing === null && /^qq:\d+:group:\d+$/.test(conversation)
    // Actor-grouped accepted IDs are not chronological. Resolve the latest admitted record by seq.
    const groupSource = groupProtocol && !proactive && incomingTurn?.state === 'admitted'
      ? store.db.prepare(`SELECT id,body FROM context_messages WHERE conversation=? AND seq<=? AND id IN (SELECT value FROM json_each(?))
          AND json_extract(body,'$.direction')='in' ORDER BY seq DESC LIMIT 1`)
        .get(conversation, cutoff, JSON.stringify(incomingTurn.acceptedMessageIds)) : undefined
    const groupAuthor = groupSource ? z.object({ sender: z.string() }).loose().parse(JSON.parse(String(groupSource.body))).sender : undefined
    const target = qqReplyTargetSchema.safeParse(groupSource ? { messageId: String(groupSource.id), senderId: groupAuthor } : null)
    const groupReplyTarget = target.success ? target.data : null
    const fallback = store.db.prepare(`SELECT id FROM context_messages WHERE conversation=? AND json_extract(body,'$.direction')='in'
      AND NOT EXISTS(SELECT 1 FROM json_each(body,'$.segments') WHERE json_extract(value,'$.type')='system') ORDER BY seq DESC LIMIT 1`).get(conversation)
    await beforeFreeze(conversation,signal,dispatchId,cutoff)
    if(storyPaused(store,conversation)) throw new BotError('STORY_MODE_CHANGED','Story mode owns this conversation')
    const run = existing === null ? RoleRun.queuedChat(store, chatRequestLimits[capturedScene!], conversation, undefined, initialInference?.chat, 'scene-v1')
      : RoleRun.recover(store, z.object({ runId: z.uuid() }).loose().parse(existing).runId)
    const capturedNow=Date.now()
    const capturedPersona=existing===null&&currentSettings.personaMemory.enabled?new PersonaMemory(store).projection(conversation,capturedNow,cutoff):null
    if(existing===null&&currentSettings.personaMemory.enabled&&!new PersonaMemory(store).currentGuidance(conversation,capturedNow))
      throw new BotError('PERSONA_GUIDANCE_CHANGED','The authorized guidance changed before Chat could freeze it')
    const frozen = existing === null ? { conversation, runId: run.snapshot.id, epoch: store.contextEpoch(conversation),
      cutoff, inference: initialInference, settings: currentSettings, settingsRevision: store.settingsRevision(), scene: capturedScene, master,
      ...(groupProtocol ? { qqReplyProtocol: 2 as const, groupReplyTarget } : {}),
      emotionProtocol: 1 as const, contextPersona:capturedPersona, contextProtocol: 3 as const, contextNow: capturedNow, contextProactive: proactive,
      contextTargets: proactive ? [] : accepted.length ? accepted : selectedTasks.length ? [] : fallback ? [String(fallback.id)] : [], contextAccess: windowAccess(store, conversation),
      ...(behaviorFor(store) ? {timerProtocol:1 as const} : {}), planProtocol: 2, toolProtocol: true, toolTextProtocol: 1 as const, protocol: memoryRuntime && store.settings().eventMemory.enabled ? 'miku-memory-v1' as const : 'legacy' as const }
      : z.object({ conversation: z.literal(conversation), runId: z.uuid(), epoch: z.number().int().nonnegative(),
        cutoff: z.number().int().nonnegative(), inference: inferenceSnapshotSchema.optional(), settings: z.unknown().transform(readFrozenSettings), settingsRevision: z.number().int().nonnegative().optional(), scene: chatSceneSchema.optional(),
        emotionProtocol: z.literal(1).optional(), master: z.string().nullable().optional(), timerProtocol:z.literal(1).optional(), planProtocol: z.literal(2).optional(), toolProtocol: z.boolean().optional(), toolTextProtocol:z.literal(1).optional(), protocol: z.enum(['miku-memory-v1','legacy']).optional(),
        contextPersona:z.object({id:z.string(),projection:nativeMessageSchema}).strict().nullable().optional(),
        contextProtocol: z.union([z.literal(2),z.literal(3)]).optional(), contextNow: z.number().optional(), contextProactive: z.boolean().optional(), contextTargets: z.array(z.string()).optional(),
        qqReplyProtocol: z.literal(2).optional(), groupReplyTarget: qqReplyTargetSchema.nullable().optional(),
        contextAccess: z.object({ namespace: z.string(), identities: z.number(), deletions: z.number() }).nullable().optional() }).strict().superRefine((value, context) => {
          if (value.scene === undefined && value.settings.chatPresets.presets.some(preset => 'scenes' in preset))
            context.addIssue({ code: 'custom', path: ['scene'], message: 'A frozen four-scene reply requires its captured scene' })
          if (value.qqReplyProtocol === 2 && (value.groupReplyTarget === undefined || !/^qq:\d+:group:\d+$/.test(conversation)))
            context.addIssue({ code: 'custom', path: ['groupReplyTarget'], message: 'A frozen v2 group reply requires its captured target or null' })
        }).parse(existing)
    if (existing !== null && memoryRuntime && frozen.settings.eventMemory.enabled && frozen.protocol !== 'miku-memory-v1')
      throw new BotError('CHAT_CONTEXT_POLICY_CHANGED', 'Inspect the queued legacy reply before switching its response protocol')
    if (existing === null) metadata.write(key, frozen)
    const inference = frozen.inference ?? captureInference(store, frozen.settings)
    const epoch = frozen.epoch
    const emotion = new ChatEmotion(store)
    const settings = frozen.settings, preset = activeChatPreset(settings.chatPresets, frozen.scene)
    memoryRuntime?.syncContexts()
    const memory = settings.eventMemory.enabled ? memoryRuntime?.events : undefined
    const memoryNamespace = memory?.identities.context(conversation).namespace
    const policyKey = `chat.memory-policy.${dispatchId}`
    let policyRevision = memory && memoryNamespace ? metadata.read(policyKey) ?? memory.identities.policyRevision(memoryNamespace) : null
    if (memory && metadata.read(policyKey) === null) metadata.write(policyKey, policyRevision)
    const identityKey = `chat.identity-context.${dispatchId}`
    const identityContext = memory ? metadata.read(identityKey) ?? memory.identities.conversationBindings(conversation) : []
    if (memory && metadata.read(identityKey) === null) metadata.write(identityKey, identityContext)
    if (memory) for (const key of [policyKey, identityKey]) store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key, conversation)
    const authorize = () => {
      signal.throwIfAborted()
      if(storyPaused(store,conversation)) throw new BotError('STORY_MODE_CHANGED','Story mode has taken ownership of this conversation')
      if ((frozen.contextProtocol === 2 || frozen.contextProtocol === 3)) authorizeWindowAccess(store, conversation, frozen.contextAccess ?? null)
      if (memory && memoryNamespace && memory.identities.policyRevision(memoryNamespace) !== policyRevision)
        throw new BotError('MEMORY_POLICY_CHANGED', 'Account mapping changed; prior retrieved memory cannot continue this reply')
      if (store.contextEpoch(conversation) !== epoch) throw new BotError('CHAT_CONTEXT_CLEARED', 'The conversation was cleared; its prior tools and continuations cannot run')
      if (settings.enabled && !store.settings().enabled || access && !access(conversation))
        throw new BotError('CHAT_ACCESS_DENIED', 'Chat is disabled or the conversation is no longer allowed')
    }
    const entryPrompt = renderPrompt('reply-task')
    await installChatTools(store)
    const registry = toolsFor(store)
    const definitions = registry.bind({...(frozen.emotionProtocol === 1 ? {stageVoiceEmotion: (delta: unknown, callId: string) => {
      authorize(); emotion.stage(conversation,dispatchId,epoch,`${dispatchId}:tool:${callId}`,delta)
    }} : {}), store, attachments, conversation, dispatchId, authorize, ...(delivery ? {delivery} : {}), ...(speech ? {speech} : {}), signal,
      ...(frozen.timerProtocol === 1 ? {stageVoiceTimer: (choice: import('./timer-policy.ts').TimerChoice) => {
        const behavior = behaviorFor(store)
        if (!behavior) throw new BotError('BEHAVIOR_UNAVAILABLE','Timer owner is unavailable')
        behavior.stageTimer(conversation,dispatchId,choice,settings.behavior,frozen.settingsRevision ?? 0,epoch)
      }} : {}),
      memoryRuntime, vectors, metadata, policyKey, updateRevision: revision => { policyRevision = z.unknown().nullable().parse(revision) as typeof policyRevision }}).filter(tool => frozen.planProtocol === 2 || tool.name !== 'plan_opportunity')
    const modernTools = frozen.toolTextProtocol === 1
    if (modernTools && (!frozen.toolProtocol || !frozen.scene || run.snapshot.requestPolicy !== 'scene-v1' ||
      run.snapshot.maxRequests !== chatRequestLimits[frozen.scene]))
      throw new BotError('CHAT_CONTEXT_POLICY_CHANGED', 'The frozen Chat scene and request policy must agree')
    const turn = frozen.toolProtocol ? new ToolTurn(metadata, dispatchId, definitions, registry,
      () => (run.snapshot.maxRequests ?? 0) - run.snapshot.attempts + (modernTools ? 0 : (run.snapshot.retryRequests ?? 0) + Number(run.snapshot.retryPending === true)),
      (reply, final) => { parseReply(JSON.stringify({is_main_text:true,reply}), false, final ?? true) }, modernTools ? frozen.emotionProtocol === 1 ? 4 : 3 : 2) : undefined
    if (turn) store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(`chat.tool-turn.${dispatchId}`,conversation)
    const coordinator = new ToolCoordinator(metadata, new ToolBatchOwner(metadata, maxToolCalls, 'ordered'), run.snapshot.id, definitions,
      calls => {
        turn?.validate(calls)
        const searches = calls.filter(call => call.function.name === 'search_memory')
        if (searches.length > 1) throw new KnownToolFailure('MEMORY_ONE_SEARCH_PER_ROUND')
        if (!turn && memory && Number(store.db.prepare('SELECT count(*) n FROM memory_searches WHERE dispatch=?').get(dispatchId)?.n) >=
          (memory.identities.scene(conversation) === 'owner_private' ? 2 : 1)) throw new KnownToolFailure('MEMORY_FINAL_REQUIRED')
      })
    const parseContent = (raw: unknown): (string | RichReply)[] | GeneratedGroupReply => {
      if (frozen.qqReplyProtocol === 2) {
        const reply = parseQqGroupReply(raw, !('scene' in preset) && preset.output && 'maxBriefCharacters' in preset.output ? preset.output.maxBriefCharacters : undefined)
        if (turn?.textFallback && reply.messages.some(message => message.segments.some(segment => segment.type !== 'text')))
          throw new BotError('VOICE_TEXT_FALLBACK_REQUIRED','Reply with text after a failed voice tool')
        return { messages: reply.messages, replyToTrigger: reply.replyToTrigger, replyTarget: frozen.groupReplyTarget ?? null }
      }
      if (conversation.startsWith('qq:')) {
        try {
          const rich = parseQqReply(raw, !('scene' in preset) && preset.output && 'maxBriefCharacters' in preset.output ? preset.output.maxBriefCharacters : undefined)
          if (rich) {
            if (turn?.textFallback && rich.some(message => message.segments.some(segment => segment.type !== 'text')))
              throw new BotError('VOICE_TEXT_FALLBACK_REQUIRED','Reply with text after a failed voice tool')
            return rich
          }
        }
        catch (error) {
          if (error instanceof SyntaxError && !('scene' in preset) && (!preset.output || preset.output.format === 'plain')) return parseChatMessages(raw, preset)
          throw error
        }
      }
      return parseChatMessages(raw, preset)
    }
    const parseReply = (raw: unknown, commit = true, final = true): (string | RichReply)[] | GeneratedGroupReply => {
      let emotionDelta: unknown
      if (turn) {
        const envelope = z.object({is_main_text:z.literal(true),reply:z.union([z.string(),z.record(z.string(),z.unknown())]),tools:z.array(z.string()).max(0).optional(),
          ...(frozen.emotionProtocol === 1 ? {emotionDelta:z.unknown().optional()} : {})}).strict().parse(JSON.parse(z.string().parse(raw)))
        emotionDelta = 'emotionDelta' in envelope ? envelope.emotionDelta : undefined
        raw = typeof envelope.reply === 'string' ? envelope.reply : JSON.stringify(envelope.reply)
      }

      let actions: z.infer<typeof behaviorActionsSchema> | undefined
      if (behaviorFor(store) && typeof raw === 'string' && raw.trimStart().startsWith('{')) {
        const parsed = z.record(z.string(),z.unknown()).parse(JSON.parse(raw))
        actions = (frozen.timerProtocol===1 ? behaviorActionsSchema : behaviorActionsSchema.omit({nextTimer:true})).optional().parse(parsed.behaviorActions)
        if (frozen.planProtocol === 2 && actions?.nextOpportunity !== undefined) throw new BotError('PLAN_TOOL_REQUIRED','Use plan_opportunity')
        delete parsed.behaviorActions
        raw = JSON.stringify(parsed)
      }
      if(final && frozen.timerProtocol===1 && !actions?.nextTimer) throw new BotError('CHAT_TIMER_LABELS_REQUIRED','The final reply requires nextTimer interval and motivation labels')
      let messages:(string|RichReply)[] | GeneratedGroupReply
      const thaws:string[]=[]
      if(!memory) messages=parseContent(raw)
      else {
        const envelope = z.object({ version: z.literal('miku-memory-v1'), reply: z.union([z.string(), z.record(z.string(), z.unknown())]),
          memoryActions: z.object({ thaw: z.array(z.string()).max(6) }).strict() }).strict().parse(JSON.parse(z.string().parse(raw)))
        messages=parseContent(typeof envelope.reply==='string' ? envelope.reply : JSON.stringify(envelope.reply))
        thaws.push(...envelope.memoryActions.thaw)
      }
      memory?.validateThaws(dispatchId, thaws)
      if (commit) store.transaction(()=>{
        authorize()
        if (final && frozen.emotionProtocol === 1) emotion.stage(conversation,dispatchId,epoch,dispatchId,emotionDelta)
        if (final) memory?.stageThaws(dispatchId,conversation,thaws)
        behaviorFor(store)?.stage(dispatchId,actions?.nextOpportunity ?? null,actions?.socialAction)
        if(final && actions?.nextTimer) behaviorFor(store)?.stageTimer(conversation,dispatchId,actions.nextTimer,settings.behavior,frozen.settingsRevision ?? 0,epoch)
      })
      return messages
    }
    const finishReply = (raw: unknown) => {
      if (deliveredReplySchema.safeParse(raw).success) return deliveredReplySchema.parse(raw)
      if (modernTools) {
        const silent = z.object({is_main_text:z.literal(false),tools:z.array(z.string()).max(0).optional(),
          ...(frozen.emotionProtocol === 1 ? {emotionDelta:z.unknown().optional()} : {})}).strict()
          .safeParse(typeof raw === 'string' ? JSON.parse(raw) : raw)
        if (silent.success) {
          authorize()
          if (frozen.emotionProtocol === 1) emotion.stage(conversation,dispatchId,epoch,'silent',
            'emotionDelta' in silent.data ? silent.data.emotionDelta : undefined)
          return {silent:true as const}
        }
      }
      return parseReply(raw)
    }
    const flushReply = async () => {
      const output = turn?.pendingReply
      if (!output) return
      if (!delivery?.intermediate) throw new BotError('CHAT_DELIVERY_REQUIRED', 'Intermediate text requires its owning delivery provider')
      authorize()
      const reply = parseReply(JSON.stringify({is_main_text:true,reply:output.reply}), true, false)
      await delivery.intermediate(reply, String(output.sequence))
      authorize()
      // Delivery is already confirmed. Retry only this local acknowledgement write, never the send.
      try { turn!.acknowledgeReply() } catch { authorize(); turn!.acknowledgeReply() }
    }
    const emotionCapture = frozen.emotionProtocol === 1 ? emotion.capture(conversation,dispatchId,epoch,frozen.cutoff) : undefined
    const prepare = chatPreparation(store, attachments, conversation, () => turn ? [] : coordinator.history(), settings.functionalPrompts, preset, undefined,
      { id: dispatchId, cutoff: frozen.cutoff, epoch, config: frozen.settings.chatContext, master: frozen.master ?? null,
        ...((frozen.contextProtocol === 2 || frozen.contextProtocol === 3) ? { augmentation: { access:frozen.contextAccess??null, now: frozen.contextNow!, targets: frozen.contextTargets!,
          ...(frozen.contextPersona===undefined?{}:{personaSnapshot:frozen.contextPersona}), proactive: frozen.contextProactive!, settings, ...(emotionCapture ? {emotion:emotionCapture} : {}), ...(frozen.contextProtocol===3?{asyncRefresh:true,maximumRequestBytes:refresh.maximumRequestBytes}:{}) }, targets: frozen.contextTargets! } : {}),
        ...(behaviorFor(store)?.incomingTurns.read(dispatchId) ? {targets:behaviorFor(store)!.incomingTurns.read(dispatchId)!.acceptedMessageIds} : {}),
        ...(frozen.qqReplyProtocol === 2 ? { targets: [] } : {}),
        implementation: digest({ localRuntime: store.getMeta('role.local-runtime', 'test') }) },
      value => metadata.write(`chat.context.${run.snapshot.id}`, value), undefined, turn ? chatStaticMessages(conversation, {
        catalog: turn.catalog(), modernTools, emotion: frozen.emotionProtocol === 1, timer: frozen.timerProtocol === 1,
        memory: !!memory, ...(frozen.qqReplyProtocol === 2 ? { qqReplyProtocol: 2 } : {}), policies: settings.functionalPrompts,
      }) : [])
    // Freeze the request projection before taking the Chat lane; new analysis is published at its checkpoint.
    await prepare({ model: inference.chat.model, messages: [] })
    return z.union([z.array(generatedReplySchema).min(1),generatedGroupReplySchema,deliveredReplySchema,silentReplySchema]).parse(await runChatJob(store, {
      id: `${dispatchId}:reply`, conversation, epoch, kind: 'reply', model: inference.chat.model,
      binding: { dispatchId, frozen:existing ?? frozen }, offsetsMs: settings.chatRetry.offsetsMs, signal, authorize,
      ...(modernTools ? {retryAllowed:() => run.snapshot.attempts < (run.snapshot.maxRequests ?? 0)} : {}),
    }, async job => {
      job.body.runId = run.snapshot.id; saveChatJob(store, job)
      if (run.snapshot.state === 'completed') {
        try { return finishReply(run.snapshot.final) }
        catch (error) { if (job.body.error === null) throw error }
      }
      if (job.body.retries || run.snapshot.state !== 'ready') run.retryChat(coordinator)
      const final = await runtime.execute(run, {
      coordinator, authorize, requestPersisted:()=>{
        if (frozen.contextProtocol===3) {
          refresh.publish(dispatchId,settings,inference,frozen.settingsRevision??0,run.snapshot.activeCall??undefined)
          if(settings.personaMemory.enabled&&run.snapshot.activeCall)new PersonaMemory(store).recordInjection(conversation,run.snapshot.activeCall)
        }
        if (frozen.emotionProtocol===1) emotion.publish(dispatchId)
      }, inferenceStarted: () => { markChatInference(store, dispatchId) }, ...(turn ? { classifyResponse: (content: string | null, native: boolean, reasoningContent?: string | null) => turn.response(content,native,reasoningContent),
        ...(modernTools ? {validateResponse:(content:string|null,native:boolean)=>turn.validateResponse(content,native),beforeStep:flushReply} : {}) } : {}), queuedChat: true, prepare: async body => {
        authorize(); let request = await prepare(body); authorize()
        // Frozen requests created with the former active-tail notice retain their original input.
        const legacyTimerNotice = store.getMeta<string | null>(`behavior.timer-notice.${dispatchId}`,null)
        if (legacyTimerNotice && !store.db.prepare('SELECT 1 FROM context_messages WHERE conversation=? AND id=?').get(conversation,`behavior:timer-notice:${dispatchId}`))
          request = { ...request, messages: [...request.messages,{role:'system' as const,content:legacyTimerNotice}] }
        if (turn) {
          const phase = turn.prepare(coordinator)
          request = { ...request, tools: phase.tools.map(tool=>({type:'function' as const,function:tool})), messages:[...request.messages,...phase.history,{role:'system' as const,content:phase.hint}] }
        }
        if (!turn && conversation.startsWith('qq:')) request = { ...request, messages: [...request.messages, { role: 'system' as const,
          content: renderPrompt('qq-reply', {  }) }] }
        const behavior = behaviorFor(store)
        if (behavior) request = { ...request, messages: [...request.messages,{role:'system' as const,content:behavior.instruction(conversation,dispatchId,frozen.planProtocol !== 2)}] }
        if (frozen.qqReplyProtocol === 2) request = { ...request, messages: [...request.messages, { role: 'system' as const,
          content: renderPrompt('qq-group-reply-target', { target: JSON.stringify(frozen.groupReplyTarget
            ? { latest_message_id: frozen.groupReplyTarget.messageId, reply_target_id: frozen.groupReplyTarget.senderId } : null) }) }] }
        if (!memory) return request
        const scene = frozen.scene ?? memory.identities.scene(conversation)
        const used = Number(store.db.prepare('SELECT count(*) n FROM memory_searches WHERE dispatch=?').get(dispatchId)?.n)
        const final = used >= (scene === 'owner_private' ? 2 : 1)
        return { ...request, ...(!turn && final ? { tools: [], tool_choice: 'none' } : {}), messages: [...request.messages,
          { role: 'system' as const, content: turn ? renderPrompt('memory-state',{scene,searches:used,identityContext:JSON.stringify(identityContext)}) : renderPrompt('memory-reply', { scene: scene, searches: used, final: final ? renderPrompt('search-final') : '', identityContext: JSON.stringify(identityContext) }, settings.functionalPrompts) }] }
      },
      toolRoundCompleted: () => {
        job.body.retryState=readChatJob(store,job.id)?.body.retryState??job.body.retryState
        job.body.nextAt = null; job.body.error = null
        saveChatJob(store, job)
      },
      contextMetadata: () => z.object({ generation: z.number(), reason: z.string(), messages: z.number(), fingerprint: z.string() }).nullable()
        .parse(metadata.read(`chat.context.${run.snapshot.id}`)),
    }, { prompt: entryPrompt, text: entryPrompt, images: true }, signal)
      authorize()
      return validateOutput(()=>finishReply(final),'content')
    }))
  }
  generate.beforeFreeze=beforeFreeze
  generate.staticMessages=async(conversation,signal,settings,audioOutput)=>{
    signal.throwIfAborted()
    await installChatTools(store)
    const deny=()=>{throw new BotError('STORY_TOOLS_DISABLED','Static context grants no tool execution')}
    const registry=toolsFor(store)
    const definitions=registry.bind({store,attachments,conversation,dispatchId:`story-static:${conversation}`,authorize:deny,
      memoryRuntime,vectors,metadata,policyKey:'',updateRevision:deny,signal,...(speech?{speech}:{}),
      delivery:{audioOutput,checkAudio:async()=>deny(),deliver:async()=>deny()}})
    signal.throwIfAborted()
    return chatStaticMessages(conversation,{
      catalog:definitions.map(tool=>`${tool.name}: ${registry.describe(tool.name).summary}`).join('\n'),
      modernTools:true,emotion:true,timer:!!behaviorFor(store),memory:settings.eventMemory.enabled&&!!memoryRuntime,
      ...(/^qq:\d+:group:\d+$/.test(conversation)?{qqReplyProtocol:2 as const}:{}),policies:settings.functionalPrompts,
    })
  }
  return generate
}
