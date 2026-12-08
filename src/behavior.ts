import { storyPaused } from './story-state.ts'
import { choiceScore, choiceResultSchema, type ChoiceResult } from './behavior-score.ts'
import { AirReading } from './air-reading.ts'
import { IncomingTurns, type IncomingAssessment } from './incoming-turn.ts'
/** Durable semantic admission and proactive opportunities share the ordinary Chat delivery queue. */
import { randomInt, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store, ConversationMessage } from './store.ts'
import type { ChatScene } from './chat-presets.ts'
import type { ChatRoute } from './chat-engine.ts'
import { resolveChatScene } from './memory-identities.ts'
import { readChatMemory } from './chat-memory.ts'
import { PlanOpportunities } from './plan-opportunities.ts'
import { plannedDelaySchema } from './behavior-config.ts'
import { renderPrompt } from './functional-prompts.ts'
import type { BehaviorConfig } from './behavior-config.ts'
import { timerChoiceSchema, timerDelay, timerNominationSchema, type TimerChoice } from './timer-policy.ts'

type Trigger = 'incoming' | 'timer' | 'plan' | 'greeting'
type Sleep = {
  state: 'awake' | 'sleeping' | 'temporary'
  day: string
  wakeAt: number | null
  until: number
  lastExchange: number
  greeted: string | null
}
type Cycle = {
  conversation: string
  last: number
  used: number
  reserved: number
  route: ChatRoute
  scene: ChatScene
  epoch: number
}
/** Text-only inference service, injectable for deterministic behavior tests. */
export interface SemanticJudge {
  /** Score controller-rendered text with no tool or execution authority.
   * @param input - Frozen text, token budget and typed answer options.
   * @param signal - Owning request cancellation.
   * @returns Probability and exact inference evidence.
   */
  judge(
    input: {
      instruction: string
      current: string
      history: string[]
      summary: string
      maxTokens: number
      options: string
    },
    signal: AbortSignal
  ): Promise<ChoiceResult>
}
const runtimes = new WeakMap<Store, BehaviorRuntime>()
/** Find the application-owned runtime; unmounted test stores retain legacy behavior.
 * @param store - Controller data owner.
 * @returns The mounted runtime, or undefined for standalone tests.
 */
export function behaviorFor(store: Store): BehaviorRuntime | undefined {
  return runtimes.get(store)
}
/** Invert the integral of a piecewise linear density using one uniform sample.
 * @param curve - Increasing local-minute density nodes.
 * @param sample - Uniform draw in [0,1).
 * @returns Selected local minute.
 */
export function sampleWakeMinute(curve: { minute: number; density: number }[], sample: number): number {
  const area = curve.slice(1).map((p, i) => ((p.minute - curve[i]!.minute) * (p.density + curve[i]!.density)) / 2)
  let target = sample * area.reduce((a, b) => a + b, 0)
  for (let i = 0; i < area.length; i++) {
    const left = curve[i]!,
      right = curve[i + 1]!,
      width = right.minute - left.minute
    if (target > area[i]!) {
      target -= area[i]!
      continue
    }
    const slope = (right.density - left.density) / width
    const distance =
      Math.abs(slope) < 1e-12
        ? target / left.density
        : (2 * target) / (left.density + Math.sqrt(left.density ** 2 + 2 * slope * target))
    return left.minute + (Number.isFinite(distance) ? distance : 0)
  }
  return curve.at(-1)!.minute
}

/** Controller-owned lifecycle; all network work is awaited before the Store closes. */
export class BehaviorRuntime {
  readonly air: AirReading
  readonly incomingTurns: IncomingTurns
  private detachClear:()=>void
  private lifetime = new AbortController()
  private active = new Set<Promise<unknown>>()
  private alarm: ReturnType<typeof setTimeout> | undefined
  private started=false
  /** Activate exact backlog deadlines after adapters are admitted. */
  start():void {this.started=true;this.scheduleDrain()}
  private scheduleDrain():void {
    if(!this.started || this.lifetime.signal.aborted)return
    if(this.alarm)clearTimeout(this.alarm)
    const drain=this.store.getMeta<{next:number;full:boolean;remaining:number}|null>('behavior.drain.main',null)
    if(!drain || this.sleep().state==='sleeping' || !drain.full && drain.remaining<=0)return
    this.alarm=setTimeout(()=>{
      this.alarm=undefined
      void this.tick().catch(error=>this.store.audit('behavior_deadline_failed',{error:error instanceof Error ? error.name : 'UNKNOWN'}))
    },Math.max(0,Math.min(2147483647,drain.next-this.clock())))
  }
  constructor(
    readonly store: Store,
    private judgeService: SemanticJudge,
    private allowed: (conversation: string) => boolean,
    private wakeQueue: () => void,
    private clock: () => number = Date.now,
    private random: () => number = () => randomInt(0x100000000) / 0x100000000
  ) {
    this.air=new AirReading(store,clock)
    this.incomingTurns=new IncomingTurns(store,this.air,async(conversation,input,signal)=>{
      await this.judgeReply(conversation,input.decision,signal,input.messageIds,input)
    },(conversation,accepted)=>{
      if(!accepted)return
      const scene=resolveChatScene(store,conversation)
      if(scene==='owner_private'||scene==='group')this.wake(conversation,false)
      else if(scene==='other_private')this.wake(conversation,true)
    },allowed,clock,random)
    runtimes.set(store, this)
    this.detachClear=store.onContextCleared(conversation=>{this.invalidateTimers(conversation);this.air.clear(conversation)})
    const cfg = this.config().scenes.owner_private, now = this.clock()
    for (const row of store.db.prepare("SELECT key,value FROM meta WHERE key LIKE 'behavior.force-wake.%'").all()) {
      const saved = z.object({ namespace: z.string(), cycle: z.string(), messages: z.array(z.object({ id: z.string(), time: z.number() })) })
        .parse(JSON.parse(String(row.value)))
      const sleep = store.getMeta<Sleep | null>(`behavior.sleep.${saved.namespace}`, null)
      if (!cfg.forceWakeEnabled || sleep?.state !== 'sleeping' || saved.cycle !== store.getMeta(`behavior.sleep-cycle.${saved.namespace}`, '')) {
        store.db.prepare('DELETE FROM meta WHERE key=?').run(String(row.key)); continue
      }
      store.setMeta(String(row.key), { ...saved, messages: saved.messages.filter(item => item.time >= now-cfg.forceWakeWindowMs && item.time <= now) })
    }
  }
  private config() {
    return this.store.settings().behavior
  }
  private namespace(conversation: string) {
    return conversation.includes('debug') ? `debug:${conversation}` : 'main'
  }
  private sleep(namespace = 'main'): Sleep {
    const previous = this.store.getMeta<Sleep | null>(`behavior.sleep.${namespace}`, null)
    if (previous) return previous
    const value: Sleep = {
      state: 'awake',
      day: '',
      wakeAt: null,
      until: 0,
      lastExchange: this.clock(),
      greeted: new Date(this.clock()).toLocaleDateString('sv-SE')
    }
    this.saveSleep(value, namespace)
    return value
  }
  private saveSleep(value: Sleep, namespace = 'main') {
    const previous = this.store.getMeta<Sleep | null>(`behavior.sleep.${namespace}`, null)
    if (previous?.state !== value.state) {
      this.store.db.prepare("DELETE FROM meta WHERE key LIKE 'behavior.force-wake.%' AND json_extract(value,'$.namespace')=?").run(namespace)
      if (value.state === 'sleeping') this.store.setMeta(`behavior.sleep-cycle.${namespace}`, randomUUID())
    }
    this.store.setMeta(`behavior.sleep.${namespace}`, value)
  }
  private cycle(conversation: string): Cycle | null {
    return this.store.getMeta<Cycle | null>(`behavior.cycle.${conversation}`, null)
  }
  private saveCycle(conversation: string, cycle: Cycle) {
    this.store.setMeta(`behavior.cycle.${conversation}`, cycle)
  }
  private scope(conversation: string) {
    return this.store.getMeta<string>(`behavior.social-account.${conversation}`, conversation)
  }
  /** Social providers must register an account key; separate threads share scheduling quotas.
   * @param conversation - Registered thread.
   * @param account - Provider-owned account scope.
   * @param postTarget - Configured transport account for new posts.
   */
  registerSocial(conversation: string, account: string, postTarget=account): void {
    this.store.setMeta(`behavior.social-account.${conversation}`, account)
    this.store.setMeta(`behavior.social-target.${conversation}`, postTarget)
  }
  /** Record a new external interaction after admission, independently of the semantic result.
   * @param conversation - Admitted conversation.
   * @param route - Provider-owned reply route.
   * @param meaningful - Whether this is directed interaction rather than feed activity.
   */
  incoming(conversation: string, route: ChatRoute, meaningful = true, message?:string): void {
    if(message)this.air.receipt(conversation,message)
    this.incomingTurns.changed(conversation)
    const scene = resolveChatScene(this.store, conversation), now = this.clock()
    const key = this.scope(conversation),
      previous = this.cycle(key)
    const reset = meaningful && scene !== 'group'
    const cycle: Cycle = {
      conversation,
      last: now,
      used: reset ? 0 : (previous?.used ?? 0),
      reserved: previous?.reserved ?? 0,
      route,
      scene,
      epoch: this.store.contextEpoch(conversation)
    }
    this.saveCycle(key, cycle)
    this.store.setMeta(`behavior.route.${conversation}`, route)
    for (const prefix of ['behavior.route.', 'behavior.cycle.', 'behavior.local.', 'behavior.sleep.debug:', 'behavior.owner.latest.debug:', 'behavior.drain.debug:', 'behavior.social-account.', 'behavior.social-target.'])
      this.store.db
        .prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)')
        .run(prefix + conversation, conversation)
    if (scene === 'owner_private')
      this.store.setMeta(
        this.namespace(conversation) === 'main'
          ? 'behavior.owner.latest'
          : `behavior.owner.latest.${this.namespace(conversation)}`,
        conversation
      )
  }
  /** Count one deduplicated owner message before media work or batch coalescing.
   * @param conversation - Verified private conversation.
   * @param id - Platform message identifier.
   * @param receivedAt - Controller receipt time, never the platform timestamp.
   */
  ownerMessage(conversation: string, id: string, receivedAt: number): void {
    this.air.receipt(conversation,id)
    const cfg = this.config().scenes.owner_private, namespace = this.namespace(conversation), now = this.clock()
    if (!this.store.settings().enabled || !cfg.forceWakeEnabled || resolveChatScene(this.store, conversation) !== 'owner_private' || this.sleep(namespace).state !== 'sleeping') return
    if (this.store.db.prepare('SELECT 1 FROM qq_recalls WHERE conversation=? AND message=?').get(conversation, id)) return
    const key = `behavior.force-wake.${conversation}`, cycle = this.store.getMeta(`behavior.sleep-cycle.${namespace}`, '')
    const old = z.object({ namespace: z.string(), cycle: z.string(), messages: z.array(z.object({ id: z.string(), time: z.number() })) })
      .nullable().parse(this.store.getMeta(key, null))
    const messages = old?.cycle === cycle ? old.messages.filter(item => item.time >= now - cfg.forceWakeWindowMs && item.time <= now) : []
    if (messages.some(item => item.id === id)) return
    if (receivedAt >= now - cfg.forceWakeWindowMs && receivedAt <= now) messages.push({ id, time: receivedAt })
    this.store.setMeta(key, { namespace, cycle, messages: messages.slice(-cfg.forceWakeCount) })
    this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key, conversation)
    if (messages.length >= cfg.forceWakeCount) {
      this.store.audit('owner_force_wake', { conversation, count: messages.length })
      this.wake(conversation, false, '被连续消息叫醒，仍有困意')
    }
  }
  /** Remove an unconsumed recalled message from the current wake window.
   * @param conversation - Source conversation.
   * @param id - Recalled platform message identifier.
   */
  recallOwnerMessage(conversation: string, id: string): void {
    this.incomingTurns.changed(conversation)
    const key = `behavior.force-wake.${conversation}`
    const saved = z.object({ messages: z.array(z.object({ id: z.string(), time: z.number() })) }).loose().nullable().parse(this.store.getMeta(key, null))
    if (saved) this.store.setMeta(key, { ...saved, messages: saved.messages.filter(item => item.id !== id) })
  }
  private event(namespace: string, text: string, only?: string): void {
    for (const row of this.store.db.prepare("SELECT id FROM companion_conversations WHERE state='active'").all()) {
      const conversation = String(row.id)
      if (only ? conversation !== only : this.namespace(conversation) !== namespace) continue
      this.store.append({
        id: `behavior:${randomUUID()}`,
        conversation,
        selfId: 'companion:miku',
        sender: 'system',
        name: 'System',
        time: this.clock(),
        direction: 'in',
        segments: [{ type: 'system', data: { text } }]
      })
    }
  }
  private wake(conversation: string, local: boolean, reason = '刚被吵醒，仍有困意'): void {
    const namespace = this.namespace(conversation),
      now = this.clock(),
      sleep = this.sleep(namespace)
    if (local) {
      this.store.setMeta(`behavior.local.${conversation}`, now + this.config().localAwakeMs)
      this.event(
        namespace,
        renderPrompt('behavior-wake', { time: new Date(now).toString(), kind: '仅当前会话被叫醒，仍有困意' }),
        conversation
      )
      return
    }
    if (sleep.state !== 'sleeping') return
    const hour = new Date(now).getHours()
    sleep.state = hour >= 6 ? 'awake' : 'temporary'
    sleep.until = now + this.config().awakeMs
    sleep.lastExchange = now
    this.saveSleep(sleep, namespace)
    this.event(
      namespace,
      renderPrompt('behavior-wake', {
        time: new Date(now).toString(),
        kind: hour >= 6 ? '正式起床' : reason
      })
    )
    this.store.setMeta(`behavior.drain.${namespace}`, {
      full: hour >= 6,
      remaining:
        this.config().nightBatchMin +
        Math.floor(this.random() * (this.config().nightBatchMax - this.config().nightBatchMin + 1)),
      next: now
    })
  }
  /** Judge one frozen batch once; retries reuse its persisted draw and outcome.
   * @param conversation - Admitted conversation.
   * @param dispatch - Frozen batch identity.
   * @param signal - Owning Chat lifetime.
   * @returns A skip marker or permission to generate.
   */
  async beforeReply(conversation: string, dispatch: string, signal: AbortSignal, messageIds?: string[]): Promise<'skipped' | undefined> {
    if(storyPaused(this.store,conversation)) return 'skipped'
    return this.judgeReply(conversation,dispatch,signal,messageIds)
  }
  private async judgeReply(conversation: string, dispatch: string, signal: AbortSignal, messageIds?: string[], phase?:IncomingAssessment): Promise<'skipped' | undefined> {
    const saved = this.store.db.prepare('SELECT body FROM behavior_decisions WHERE id=?').get(dispatch)
    if (saved) {
      const retained=JSON.parse(String(saved.body))
      if(retained.state==='judging') {
        retained.accepted=retained.scene==='owner_private' && retained.trigger==='incoming'
        retained.error='LAYA_INTERRUPTED';retained.state='interrupted'
        this.store.db.prepare('UPDATE behavior_decisions SET accepted=?,body=? WHERE id=?').run(retained.accepted ? 1 : 0,JSON.stringify(retained),dispatch)
        if(retained.accepted)this.wake(conversation,false)
      }
      return retained.accepted ? undefined : 'skipped'
    }
    const task = this.store.db.prepare('SELECT body FROM tasks WHERE id=?').get(phase?.dispatch??dispatch)
    const body = z
      .object({
        behavior: z
          .object({ trigger: z.enum(['timer', 'plan', 'greeting', 'backlog']), opportunity: z.string() })
          .optional()
      })
      .loose()
      .parse(JSON.parse(String(task?.body ?? '{}')))
    if (body.behavior?.trigger === 'backlog') {
      const opportunity = this.store.db
        .prepare('SELECT epoch FROM behavior_opportunities WHERE id=?')
        .get(body.behavior.opportunity)
      if (!opportunity || Number(opportunity.epoch) !== this.store.contextEpoch(conversation)) return 'skipped'
      if (this.sleep(this.namespace(conversation)).state === 'sleeping') {
        this.store.db
          .prepare("UPDATE behavior_opportunities SET state='approved' WHERE id=?")
          .run(body.behavior.opportunity)
        return 'skipped'
      }
      return undefined
    }
    const trigger: Trigger = body.behavior?.trigger ?? 'incoming',
      scene = resolveChatScene(this.store, conversation)
    const cfg = this.config().scenes[scene],
      namespace = this.namespace(conversation),
      sleep = this.sleep(namespace),
      now = this.clock()
    const sleeping =
      sleep.state === 'sleeping' && this.store.getMeta<number>(`behavior.local.${conversation}`, 0) <= now
    if (trigger === 'timer' && !cfg.timerEnabled) return 'skipped'
    if (body.behavior?.opportunity) {
      const opportunity = this.store.db
        .prepare('SELECT state FROM behavior_opportunities WHERE id=?')
        .get(body.behavior.opportunity)
      if (['cancelled','expired','replaced'].includes(String(opportunity?.state))) return 'skipped'
      if (opportunity?.state === 'approved') return undefined
    }
    const targetIds = new Set(messageIds ?? z.object({messageIds:z.array(z.string()).default([])}).loose().parse(JSON.parse(String(task?.body ?? '{}'))).messageIds)
    const frameIds=new Set(phase?.allMessageIds??targetIds)
    const boundary=this.store.db.prepare("SELECT max(seq) n FROM context_messages WHERE conversation=? AND id IN (SELECT value FROM json_each(?))").get(conversation,JSON.stringify([...frameIds]))?.n
    const allRows = this.store.db.prepare('SELECT body FROM (SELECT seq,body FROM context_messages WHERE conversation=? AND seq<=? ORDER BY seq DESC LIMIT ?) ORDER BY seq').all(conversation,Number(boundary ?? Number.MAX_SAFE_INTEGER),this.config().contextMessages+frameIds.size)
      .map(r=>JSON.parse(String(r.body)) as ConversationMessage).filter(m=>!m.segments.some(s=>s.type==='system'))
    const lastTarget=allRows.findLastIndex(m=>frameIds.has(m.id))
    const visible=trigger==='incoming' && lastTarget>=0 ? allRows.slice(0,lastTarget+1) : allRows
    const currentRows=trigger==='incoming' ? visible.filter(m=>targetIds.has(m.id)) : []
    const rows=visible.filter(m=>!targetIds.has(m.id)).slice(-this.config().contextMessages)
    const project = (m: ConversationMessage) =>
      JSON.stringify({
        speaker: m.name,
        participant: m.sender,
        time: new Date(m.time).toString(),
        direction: m.direction,
        content: m.segments
          .map((s) =>
            s.type === 'image'
              ? s.data.stickerProjection === 'description' ? `[表情包，已转换为文字描述] ${String(s.data.stickerDescription)}` : String(s.data.summary ?? '[图片]')
              : s.type === 'at'
                ? '[被@]'
                : String(s.data.text ?? `[${s.type}]`)
          )
          .join('')
      })
    const hints=z.record(z.string(),z.string()).parse(JSON.parse(renderPrompt('behavior-time-hints')))
    const hour=new Date(now).getHours()
    const timeHint=hints[hour<6 ? 'night' : hour<9 ? 'morning' : hour<18 ? 'day' : hour<23 ? 'evening' : 'late']!
    const input = {
      instruction: renderPrompt('behavior-judge', {
        scene,
        trigger,
        time: new Date(now).toString(),
        timeHint,
        tendency: '',
        sleep: sleeping ? '当前正在睡眠。' : '当前清醒。'
      }),
      options: JSON.stringify({...JSON.parse(renderPrompt('behavior-options')),quiet:JSON.parse(renderPrompt('behavior-quiet'))}),
      current: currentRows.length ? currentRows.map(project).join('\n') : '没有新来讯；根据近期交流材料判断这次主动机会。',
      history: rows.map(project),
      summary: JSON.stringify(readChatMemory(this.store, conversation)),
      maxTokens: this.config().contextTokens
    }
    let score = 0,
      evidence: unknown = null,
      error: string | null = null,
      accepted = false,
      details: unknown = null
    let quietMs=0
    const global = this.config()
    const alpha = global.alphaLevels[cfg.alphaLevel]!
    const offsets: number[] = [0]
    if(currentRows.some(m=>m.segments.some(s=>s.type==='poke'))) offsets.push(cfg.eventOffsets.poke)
    if(currentRows.some(m=>m.segments.some(s=>s.type==='at' && String(s.data.qq)===m.selfId))) offsets.push(cfg.eventOffsets.mention)
    if(currentRows.some(m=>m.segments.some(s=>s.type==='reply'))&&this.air.directed(currentRows))offsets.push(cfg.eventOffsets.quote)
    const routeEvent = z.object({event:z.enum(['quote','proactiveReply']).optional()}).loose().parse(JSON.parse(String(task?.body ?? '{}'))).event
    const eventOffset = routeEvent ? cfg.eventOffsets[routeEvent] : Math.min(...offsets)
    const timerBody = trigger === 'timer' && body.behavior ? this.store.db.prepare('SELECT body FROM behavior_opportunities WHERE id=?').get(body.behavior.opportunity) : undefined
    const nomination = timerBody ? timerNominationSchema.optional().parse(JSON.parse(String(timerBody.body)).nomination) : undefined
    const timerOffset = nomination?.offset ?? 0
    const attention=scene==='group'&&trigger==='incoming'&&currentRows[0]
      ? this.air.attention(conversation,currentRows[0].sender,global.scenes.group.attention):null
    const attentionOffset=attention?this.air.offset(attention,global.scenes.group.attention):0
    const unanswered=scene==='owner_private'&&trigger==='timer'?this.air.owner(conversation):null
    if(unanswered)this.air.bind(conversation,dispatch)
    const unansweredOffset=unanswered?global.scenes.owner_private.unansweredPenalty*unanswered.bubbles**2:0
    const threshold = cfg.threshold + eventOffset + (sleeping ? cfg.sleepOffset : 0) + timerOffset+attentionOffset+unansweredOffset
    const draw = phase?.draw??this.random()
    const jitter = (draw*2-1)*global.jitter
    const revision=this.store.settingsRevision()
    this.store.db.prepare('INSERT INTO behavior_decisions VALUES(?,?,?,?,?)').run(dispatch,conversation,now,0,
      JSON.stringify({state:'judging',scoringVersion:3,input,draw,jitter,alpha,threshold,timerOffset,timerNomination:nomination,attention,attentionOffset,unanswered,unansweredOffset,coefficients:{quality:global.qualityWeights,intent:global.intentWeights},scene,trigger,settingsRevision:revision,policy:cfg}))
    try {
      const work=this.judgeService.judge(input,AbortSignal.any([signal,this.lifetime.signal]))
      this.active.add(work)
      let result:Awaited<typeof work>
      try {result=choiceResultSchema.parse(await work)} finally {this.active.delete(work)}
      quietMs=result.quietMs
      const computed=choiceScore(result,global,alpha)
      score=computed.score+jitter
      details={...computed,distributions:{quality:result.quality,intent:result.intent},alpha,jitter,threshold,eventOffset,sleepOffset:sleeping?cfg.sleepOffset:0,timerOffset,attentionOffset,unansweredOffset}
      evidence=result.evidence
      accepted=score>=threshold
    } catch (failure) {
      if (signal.aborted || this.lifetime.signal.aborted) throw failure
      error = failure instanceof Error ? failure.message : 'LAYA_UNAVAILABLE'
      accepted = scene === 'owner_private' && trigger === 'incoming'
      this.store.setMeta('behavior.degraded', { active: true, error, time: now })
    }
    if (!error) this.store.setMeta('behavior.degraded', { active: false, time: now })
    if (!this.allowed(conversation) || signal.aborted) return 'skipped'
    this.store.db.prepare('UPDATE behavior_decisions SET accepted=?,body=? WHERE id=?').run(accepted ? 1 : 0,
      JSON.stringify({state:'completed',scoringVersion:3,input,score,details,evidence,error,draw,jitter,alpha,threshold,timerOffset,timerNomination:nomination,attention,attentionOffset,unanswered,unansweredOffset,quietMs,completedAt:this.clock(),coefficients:{quality:global.qualityWeights,intent:global.intentWeights},accepted,scene,trigger,settingsRevision:revision,policy:cfg}),dispatch)
    if(phase)return accepted?undefined:'skipped'
    if (accepted && sleeping) {
      if (scene === 'social') {
        const id = body.behavior?.opportunity ?? `backlog:${dispatch}`
        this.store.db
          .prepare(
            "INSERT INTO behavior_opportunities(id,conversation,scope,kind,state,due,epoch,body) VALUES(?,?,?,'backlog','approved',?,?,?) ON CONFLICT(id) DO UPDATE SET state='approved',kind='backlog'"
          )
          .run(
            id,
            conversation,
            this.scope(conversation),
            now,
            this.store.contextEpoch(conversation),
            JSON.stringify({
              ...(timerBody ? JSON.parse(String(timerBody.body)) : {}),
              dispatch,
              originTrigger: trigger,
              route: this.store.getMeta(`behavior.route.${conversation}`, null)
            })
          )
        return 'skipped'
      }
      if (scene === 'owner_private' || (scene === 'group' && trigger === 'incoming')) this.wake(conversation, false)
      else if (scene === 'other_private' && trigger === 'incoming') this.wake(conversation, true)
    }
    return accepted ? undefined : 'skipped'
  }
  /** Revalidate a timed group dispatch immediately before external delivery.
   * @param conversation - Delivery owner.
   * @param ids - Logical task identities.
   * @returns Whether unstarted timer work is enabled; started judgments retain their decision.
   */
  deliveryAllowed(conversation: string, ids: string[]): boolean {
    return !ids.some((id) => {
      const r = this.store.db.prepare('SELECT body FROM tasks WHERE id=?').get(id)
      return (
        r &&
        JSON.parse(String(r.body)).behavior?.trigger === 'timer' &&
        !this.config().scenes[resolveChatScene(this.store, conversation)].timerEnabled &&
        !this.store.db.prepare('SELECT 1 FROM behavior_decisions WHERE id=?').get(id)
      )
    })
  }
  /** Bind durable plan operations to the existing scope, clock and reservation owners.
   * @returns Conversation-scoped operations sharing the behavior database.
   */
  plans(): PlanOpportunities {
    return new PlanOpportunities(this.store, this.clock, c => this.scope(c), c => this.allowed(c), scope => {
      const cycle = this.cycle(scope)
      if (cycle && cycle.scene !== 'owner_private') {cycle.reserved=Math.max(0,cycle.reserved-1);this.saveCycle(scope,cycle)}
    })
  }
  /** Store one model-nominated delay; delivery confirmation owns creation.
   * @param dispatch - Reply identity.
   * @param value - Untrusted relative delay or null.
   * @param socialAction - Optional model-selected posting or reply action.
   */
  stage(dispatch: string, value: unknown, socialAction?: 'post'|'reply'): void {
    this.store.setMeta(`behavior.plan.${dispatch}`, value === null ? null : plannedDelaySchema.parse(value))
    const row = this.store.db.prepare('SELECT conversation FROM tasks WHERE id=?').get(dispatch)
    if(row && socialAction && resolveChatScene(this.store,String(row.conversation))==='social') {
      this.store.setMeta(`behavior.social-action.${dispatch}`,socialAction)
      this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(`behavior.social-action.${dispatch}`,String(row.conversation))
    }
    if (row)
      this.store.db
        .prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)')
        .run(`behavior.plan.${dispatch}`, String(row.conversation))
  }
  /** Freeze labels after validating the complete final reply; delivery alone arms them.
   * @param conversation - Reply owner.
   * @param dispatch - Logical reply batch.
   * @param choice - Model-selected enums.
   * @param config - Settings captured by the reply request.
   * @param revision - Captured administrator settings revision.
   * @param epoch - Captured conversation generation.
   */
  stageTimer(conversation: string, dispatch: string, choice: TimerChoice, config: BehaviorConfig, revision: number, epoch: number): void {
    timerChoiceSchema.parse(choice)
    this.store.setMeta(`behavior.timer-choice.${dispatch}`, {version:1,choice,intervalMs:timerDelay(choice,config.timerIntervals),offset:config.timerOffsets[choice.motivation],settingsRevision:revision,epoch})
    this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(`behavior.timer-choice.${dispatch}`,conversation)
  }
  private cancelTimers(scope: string, state: 'replaced' | 'cancelled', reason: string, id?:string): void {
    for (const row of this.store.db.prepare(`SELECT o.id,o.state opportunity_state,t.state task_state FROM behavior_opportunities o LEFT JOIN tasks t ON t.id='behavior:'||o.id
      WHERE o.scope=? AND o.kind='timer' AND o.state IN ('pending','queued') AND (t.id IS NULL OR t.state IN ('queued','cancelled'))
      AND NOT EXISTS(SELECT 1 FROM behavior_decisions d WHERE d.id='behavior:'||o.id)`).all(scope)) {
      if(id!==undefined && row.id!==id)continue
      this.store.db.prepare("UPDATE behavior_opportunities SET state=?,body=json_set(body,'$.endReason',?) WHERE id=?").run(state,reason,row.id!)
      this.store.db.prepare("UPDATE tasks SET state='cancelled',error=? WHERE id=? AND state='queued'").run(reason,`behavior:${String(row.id)}`)
      const cycle=this.cycle(scope)
      if(cycle && row.opportunity_state==='queued') {cycle.reserved=Math.max(0,cycle.reserved-1);this.saveCycle(scope,cycle)}
    }
  }
  /** Retire unstarted automatic work when its conversation is cleared or its adapter stops.
   * @param conversation - Conversation whose timers must not resume after re-enabling.
   */
  invalidateTimers(conversation:string):void {
    this.incomingTurns.invalidate(conversation)
    const work=()=>{
      for(const row of this.store.db.prepare("SELECT id,scope FROM behavior_opportunities WHERE conversation=? AND kind='timer' AND state IN ('pending','queued')").all(conversation))
        this.cancelTimers(String(row.scope),'cancelled','conversation_disabled',String(row.id))
    }
    if(this.store.db.isTransaction)work();else this.store.transaction(work)
  }
  /** Retire disabled scene timers after administrator settings commit. */
  invalidateDisabledTimers():void {
    for(const row of this.store.db.prepare("SELECT DISTINCT conversation FROM behavior_opportunities WHERE kind='timer' AND state IN ('pending','queued')").all())
      if(!this.store.settings().enabled || !this.config().scenes[resolveChatScene(this.store,String(row.conversation))].timerEnabled)
        this.invalidateTimers(String(row.conversation))
  }
  /** Cancel one automatic opportunity only before judgment has begun.
   * @param id - Administrator-selected timer identity.
   * @returns Whether cancellation committed, or the timer is already started or ended.
   */
  cancelTimer(id:string):{status:'cancelled'|'started'|'ended'} {
    return this.store.transaction(()=>{
      const row=this.store.db.prepare("SELECT scope,state FROM behavior_opportunities WHERE id=? AND kind='timer'").get(id)
      if(!row || !['pending','queued'].includes(String(row.state)))return {status:'ended'}
      this.cancelTimers(String(row.scope),'cancelled','administrator',id)
      return {status:this.store.db.prepare('SELECT state FROM behavior_opportunities WHERE id=?').get(id)?.state==='cancelled'?'cancelled':'started'}
    })
  }
  private armTimer(conversation: string, dispatch: string): void {
    const raw=this.store.getMeta<unknown>(`behavior.timer-choice.${dispatch}`,null)
    if(raw===null)return // Frozen requests preceding the label protocol never restart fixed timers.
    const nomination=timerNominationSchema.parse(raw),scope=this.scope(conversation),cycle=this.cycle(scope)
    this.cancelTimers(scope,'replaced','new_reply')
    const now=this.clock(),scene=resolveChatScene(this.store,conversation),cfg=this.config().scenes[scene]
    const reason=nomination.epoch!==this.store.contextEpoch(conversation) ? 'context_cleared'
      : !cfg.timerEnabled || !this.allowed(conversation) ? 'disabled' : nomination.intervalMs===null ? 'off'
      : scene!=='owner_private' && cycle && cycle.used+cycle.reserved>=this.config().scenes[scene].limit ? 'quota' : null
    const due=now+(nomination.intervalMs ?? 0)
    const outcome=reason ?? (!Number.isSafeInteger(due) ? 'invalid_deadline' : 'scheduled')
    this.store.setMeta(`behavior.timer-outcome.${dispatch}`,{state:outcome,time:now,due:outcome==='scheduled'?due:null})
    this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(`behavior.timer-outcome.${dispatch}`,conversation)
    if(outcome!=='scheduled') {this.store.audit('behavior_timer_not_scheduled',{conversation,dispatch,reason:outcome});return}
    const route=this.store.getMeta<ChatRoute>(`behavior.route.${conversation}`,{target:conversation,type:'private',mention:false})
    this.store.db.prepare("INSERT OR IGNORE INTO behavior_opportunities VALUES(?,?,?,'timer','pending',?,?,?)")
      .run(`timer:${dispatch}`,conversation,scope,due,nomination.epoch,JSON.stringify({route,sourceDispatch:dispatch,nomination,confirmedAt:now}))
  }
  /** Resolve a model-selected social action only within the provider's registered account or thread.
   * @param conversation - Delivery owner.
   * @param dispatch - Parsed model response identity.
   * @param route - Previously admitted reply route.
   * @returns Original reply route or the registered account post route.
   */
  route(conversation:string,dispatch:string,route:ChatRoute):ChatRoute {
    if(resolveChatScene(this.store,conversation)!=='social')return route
    const action=this.store.getMeta<string|null>(`behavior.social-action.${dispatch}`,null)
    const task=this.store.db.prepare('SELECT body FROM tasks WHERE id=?').get(dispatch)
    const trigger=task ? JSON.parse(String(task.body)).behavior : undefined
    let proactive=trigger?.trigger==='timer' || trigger?.trigger==='plan'
    if(trigger?.trigger==='backlog') {
      const origin=this.store.db.prepare('SELECT body FROM behavior_opportunities WHERE id=?').get(trigger.opportunity)
      proactive=origin ? ['timer','plan'].includes(JSON.parse(String(origin.body)).originTrigger) : false
    }
    return action==='post' && proactive ? {...route,type:'post',target:this.store.getMeta<string>(`behavior.social-target.${conversation}`,conversation),mention:false} : route
  }
  /** Append a timer notice as an ordinary retained system record before freezing the reply window.
   * @param conversation - Conversation owning the frozen dispatch.
   * @param dispatch - Current reply identity.
   * @returns A system notice retained and trimmed with conversation messages, otherwise null.
   */
  timerNotice(conversation: string, dispatch: string): string | null {
    const key = `behavior.timer-notice.${dispatch}`
    const saved = this.store.getMeta<string | null>(key, null)
    if (saved !== null) return saved
    const task = this.store.db.prepare('SELECT body FROM tasks WHERE id=? AND conversation=?').get(dispatch, conversation)
    const behavior = task ? JSON.parse(String(task.body)).behavior : undefined
    let trigger = behavior?.trigger
    if (trigger === 'backlog') {
      const source = this.store.db.prepare('SELECT body FROM behavior_opportunities WHERE id=? AND conversation=?').get(behavior.opportunity, conversation)
      trigger = source ? JSON.parse(String(source.body)).originTrigger : undefined
    }
    if (trigger !== 'timer') return null
    const notice = renderPrompt('behavior-timer-turn')
    this.store.transaction(() => {
      this.store.append({id:`behavior:timer-notice:${dispatch}`,conversation,selfId:'companion:miku',sender:'system',name:'System',time:this.clock(),direction:'in',segments:[{type:'system',data:{text:notice}}]})
      this.store.setMeta(key, notice)
      this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key, conversation)
    })
    return notice
  }
  /** Render controller facts and the relative-delay output extension for the frozen Chat request.
   * @param conversation - Isolated conversation.
   * @param dispatch - Current reply identity.
   * @param legacyPlan - Whether this frozen request uses the historical reply extension.
   * @returns Registered functional instruction text.
   */
  instruction(conversation: string, dispatch: string, legacyPlan = true): string {
    const scene = resolveChatScene(this.store, conversation),
      cfg = this.config().scenes[scene]
    const row = this.store.db.prepare('SELECT body FROM tasks WHERE id=?').get(dispatch)
    const trigger = row ? (JSON.parse(String(row.body)).behavior?.trigger ?? 'incoming') : 'incoming'
    let backlog = ''
    if (trigger === 'backlog') {
      const id = row ? JSON.parse(String(row.body)).behavior.opportunity : ''
      const source = this.store.db.prepare('SELECT body FROM behavior_opportunities WHERE id=?').get(id)
      const original = source ? JSON.parse(String(source.body)).dispatch : null
      const decision = original
        ? this.store.db.prepare('SELECT body FROM behavior_decisions WHERE id=?').get(original)
        : null
      if (decision)
        backlog = renderPrompt('behavior-backlog', { material: JSON.parse(String(decision.body)).input.current })
    }
    return (
      (this.incomingTurns.read(dispatch)?.state==='admitted' ? renderPrompt('behavior-reply-targets',{targets:JSON.stringify(this.incomingTurns.read(dispatch)!.actors.filter(actor=>actor.accepted).map(actor=>({participant:actor.participant,messageIds:actor.messageIds})))}) : '')+
      (scene==='social' ? renderPrompt('behavior-social') : '')+backlog +
      renderPrompt('behavior-reply', {
        state: this.sleep(this.namespace(conversation)).state,
        time: new Date(this.clock()).toString(),
        trigger,
        plan: !legacyPlan ? '' : cfg.plannedEnabled
          ? '可在最终 JSON 对象顶层添加 behaviorActions:{nextOpportunity:{value:2,unit:"hours"}}；不需要计划时 nextOpportunity 为 null。只能创建一个相对时间机会，不能写任务内容或绝对日期。'
          : '当前群聊禁止创建计划，behaviorActions.nextOpportunity 必须为 null。',
        sleep:
          scene === 'other_private' &&
          (trigger === 'plan' || trigger === 'timer') &&
          this.sleep(this.namespace(conversation)).state === 'sleeping'
            ? '你尚未起床，本次自然回应后表达继续睡觉，不表示已全局醒来。'
            : ''
      })
    )
  }
  /** Confirm one completed logical response, commit its opportunity and release its reservation.
   * @param conversation - Delivery owner.
   * @param dispatch - Confirmed reply identity.
   */
  delivered(conversation: string, dispatch: string): void {
    if(this.store.db.isTransaction)this.commitDelivered(conversation,dispatch)
    else this.store.transaction(() => this.commitDelivered(conversation,dispatch))
  }
  private commitDelivered(conversation: string, dispatch: string): void {
    if (this.store.getMeta(`behavior.delivered.${dispatch}`, false)) return
    this.store.setMeta(`behavior.delivered.${dispatch}`, true)
    this.store.db
      .prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)')
      .run(`behavior.delivered.${dispatch}`, conversation)
    const now = this.clock(),
      scene = resolveChatScene(this.store, conversation),
      cfg = this.config().scenes[scene],
      key = this.scope(conversation),
      cycle = this.cycle(key)
    const task = this.store.db.prepare('SELECT body FROM tasks WHERE id=?').get(dispatch)
    const behavior = task ? JSON.parse(String(task.body)).behavior : undefined
    if(scene==='group')for(const actor of this.incomingTurns.read(dispatch)?.actors??[])
      if(actor.accepted)this.air.interaction(conversation,dispatch,actor.participant,actor.directed,true)
    if (cycle) {
      const origin =
        behavior?.trigger === 'backlog'
          ? JSON.parse(
              String(
                this.store.db.prepare('SELECT body FROM behavior_opportunities WHERE id=?').get(behavior.opportunity)
                  ?.body ?? '{}'
              )
            ).originTrigger
          : behavior?.trigger
      if (behavior && (scene !== 'owner_private' || origin === 'timer') && origin !== 'incoming') {
        cycle.reserved = Math.max(0, cycle.reserved - 1)
        cycle.used++
      }
      cycle.last = now
      if(scene==='group' && !behavior) cycle.used=0
      this.saveCycle(key, cycle)
    }
    this.armTimer(conversation,dispatch)
    if (behavior)
      this.store.db.prepare("UPDATE behavior_opportunities SET state='completed' WHERE id=?").run(behavior.opportunity)
    if(behavior?.trigger==='backlog') {
      const drain=this.store.getMeta<{full:boolean;remaining:number;next:number}|null>('behavior.drain.main',null)
      if(drain) {
        const policy=this.config()
        drain.next=now+policy.backlogDelayMinMs+this.random()*(policy.backlogDelayMaxMs-policy.backlogDelayMinMs)
        this.store.setMeta('behavior.drain.main',drain)
        this.store.setMeta('behavior.drain.last',dispatch)
        this.scheduleDrain()
      }
    }
    const namespace = this.namespace(conversation),
      sleep = this.sleep(namespace)
    if (sleep.state !== 'sleeping') {
      sleep.lastExchange = now
      if (sleep.state === 'temporary') sleep.until = now + this.config().awakeMs
      this.saveSleep(sleep, namespace)
    }
    if (this.store.getMeta<number>(`behavior.local.${conversation}`, 0) > now)
      this.store.setMeta(`behavior.local.${conversation}`, now + this.config().localAwakeMs)
    const delay = this.store.getMeta<unknown>(`behavior.plan.${dispatch}`, null)
    if (delay === null || !cfg.plannedEnabled || scene === 'group') return
    const parsed = plannedDelaySchema.parse(delay),
      ms = parsed.value * { minutes: 60000, hours: 3600000, days: 86400000 }[parsed.unit]
    if (
      !Number.isSafeInteger(now + ms) ||
      ms < cfg.minimumPlanMs ||
      (cfg.maximumPlanMs !== null && ms > cfg.maximumPlanMs)
    ) {
      this.store.audit('behavior_plan_rejected', { dispatch, scene })
      return
    }
    if (cfg.queueLimit !== null) {
      const existing = this.store.db
        .prepare(
          "SELECT id FROM behavior_opportunities WHERE scope=? AND kind='plan' AND state='pending' ORDER BY rowid DESC"
        )
        .all(key)
      for (const row of existing.slice(cfg.queueLimit - 1))
        this.store.db.prepare("UPDATE behavior_opportunities SET state='replaced' WHERE id=?").run(String(row.id))
    }
    this.store.db
      .prepare("INSERT OR IGNORE INTO behavior_opportunities VALUES(?,?,?,'plan','pending',?,?,?)")
      .run(
        `plan:${dispatch}`,
        conversation,
        key,
        now + ms,
        this.store.contextEpoch(conversation),
        JSON.stringify({ delay: parsed, route: this.store.getMeta(`behavior.route.${conversation}`, null) })
      )
  }
  private enqueue(id: string, conversation: string, trigger: Trigger | 'backlog', route: ChatRoute) {
    const body = { ...route, messageIds: [], behavior: { trigger, opportunity: id } }
    this.store.db
      .prepare("INSERT OR IGNORE INTO tasks(id,conversation,state,selected,body) VALUES(?,?,'queued',1,?)")
      .run(`behavior:${id}`, conversation, JSON.stringify(body))
    this.store.db.prepare("UPDATE behavior_opportunities SET state='queued' WHERE id=?").run(id)
    this.wakeQueue()
  }
  private advanceSleep(namespace: string): void {
    const now = this.clock(),
      cfg = this.config(),
      sleep = this.sleep(namespace),
      date = new Date(now),
      day = date.toLocaleDateString('sv-SE'),
      hour = date.getHours()
    if (sleep.state === 'temporary' && hour >= 6) {
      this.event(namespace, renderPrompt('behavior-wake', { time: date.toString(), kind: '正式起床，不再睡回去' }))
      sleep.state = 'awake'
      this.saveSleep(sleep, namespace)
      this.store.setMeta(`behavior.drain.${namespace}`, { full: true, remaining: 0, next: now })
    }
    if (
      (sleep.state === 'temporary' && now >= sleep.until && hour < 6) ||
      (sleep.state === 'awake' && hour < 6 && now - sleep.lastExchange >= cfg.sleepIdleMs)
    ) {
      sleep.state = 'sleeping'
      if (sleep.day !== day || sleep.wakeAt === null) {
        const morning = new Date(now)
        morning.setHours(0, 0, 0, 0)
        sleep.day = day
        sleep.wakeAt = morning.getTime() + sampleWakeMinute(cfg.wakeCurve, this.random()) * 60000
      }
      this.saveSleep(sleep, namespace)
    }
    if (sleep.state === 'sleeping' && sleep.wakeAt !== null && now >= sleep.wakeAt) {
      const target = this.store.getMeta<string | null>(
        namespace === 'main' ? 'behavior.owner.latest' : `behavior.owner.latest.${namespace}`,
        null
      )
      if (target) this.wake(target, false)
      else {
        sleep.state = 'awake'
        this.saveSleep(sleep, namespace)
        this.event(namespace, renderPrompt('behavior-wake', { time: date.toString(), kind: '正式起床' }))
        this.store.setMeta(`behavior.drain.${namespace}`, { full: true, remaining: 0, next: now })
      }
    }
    const awake = this.sleep(namespace)
    if (awake.state === 'awake' && hour >= 6 && awake.greeted !== day) {
      awake.greeted = day
      this.saveSleep(awake, namespace)
      const target = this.store.getMeta<string | null>(
          namespace === 'main' ? 'behavior.owner.latest' : `behavior.owner.latest.${namespace}`,
          null
        ),
        route = target ? this.store.getMeta<ChatRoute | null>(`behavior.route.${target}`, null) : null
      if (target && route && this.allowed(target))
        this.addOpportunity(`greeting:${namespace}:${day}`, target, 'greeting', route, now)
    }
  }
  /** One maintenance turn; no detached model work outlives controller shutdown.
   * @returns Completion after due work is admitted to ordinary Chat queues.
   */
  async tick(): Promise<void> {
    if (this.lifetime.signal.aborted) return
    const enabled=this.store.settings().enabled
    for(const row of this.store.db.prepare("SELECT DISTINCT scope,conversation FROM behavior_opportunities WHERE kind='timer' AND state IN ('pending','queued')").all())
      if(!enabled || !this.config().scenes[resolveChatScene(this.store,String(row.conversation))].timerEnabled || !this.allowed(String(row.conversation)))
        this.store.transaction(()=>this.cancelTimers(String(row.scope),'cancelled','disabled'))
    if(!enabled)return
    this.advanceSleep('main')
    const namespaces = new Set(
      this.store.db
        .prepare("SELECT id FROM companion_conversations WHERE state='active'")
        .all()
        .map((row) => this.namespace(String(row.id)))
    )
    for (const namespace of namespaces) if (namespace !== 'main') this.advanceSleep(namespace)
    const now = this.clock(),
      cfg = this.config()
    for (const row of this.store.db
      .prepare("SELECT * FROM behavior_opportunities WHERE state='pending' AND due<=? ORDER BY due LIMIT 100")
      .all(now)) {
      const conversation = String(row.conversation),
        scene = resolveChatScene(this.store, conversation),
        kind = String(row.kind) as Trigger,
        cycle = this.cycle(String(row.scope))
      const expires = now - Number(row.due) > cfg.graceMs || Number(row.epoch) !== this.store.contextEpoch(conversation)
      if (storyPaused(this.store,conversation) || expires || !this.allowed(conversation)) {
        this.store.db.prepare("UPDATE behavior_opportunities SET state='expired' WHERE id=?").run(String(row.id))
        continue
      }
      if (cycle && scene!=='owner_private' && cycle.used + cycle.reserved >= cfg.scenes[scene].limit)
        continue
      if (cycle && scene !== 'owner_private') {
        cycle.reserved++
        this.saveCycle(String(row.scope), cycle)
      }
      const route = JSON.parse(String(row.body)).route as ChatRoute
      this.enqueue(String(row.id), conversation, kind, route)
    }
    for (const row of this.store.db
      .prepare(
        "SELECT o.*,t.state task_state FROM behavior_opportunities o JOIN tasks t ON t.id='behavior:'||o.id WHERE o.state='queued'"
      )
      .all()) {
      if (!['skipped', 'failed', 'cancelled', 'interrupted', 'unknown'].includes(String(row.task_state))) continue
      this.store.db
        .prepare('UPDATE behavior_opportunities SET state=? WHERE id=?')
        .run(String(row.task_state), String(row.id))
      const cycle = this.cycle(String(row.scope))
      if (cycle && row.task_state !== 'unknown') {
        cycle.reserved = Math.max(0, cycle.reserved - 1)
        this.saveCycle(String(row.scope), cycle)
      }
    }
    const drain = this.store.getMeta<{ full: boolean; remaining: number; next: number } | null>(
      'behavior.drain.main',
      null
    )
    if (drain && this.sleep().state !== 'sleeping' && now >= drain.next && (drain.full || drain.remaining > 0)) {
      const outstanding = this.store.db
        .prepare(
          "SELECT t.id,t.state FROM behavior_opportunities o JOIN tasks t ON t.id='behavior:'||o.id WHERE o.kind='backlog' ORDER BY t.rowid DESC LIMIT 1"
        )
        .get()
      if (
        outstanding &&
        !['sent', 'failed', 'cancelled', 'unknown', 'interrupted', 'skipped'].includes(String(outstanding.state))
      )
        return
      if (outstanding && this.store.getMeta('behavior.drain.last','')!==String(outstanding.id)) {
        this.store.setMeta('behavior.drain.last',String(outstanding.id))
        drain.next=now+cfg.backlogDelayMinMs+this.random()*(cfg.backlogDelayMaxMs-cfg.backlogDelayMinMs)
        this.store.setMeta('behavior.drain.main',drain)
        this.scheduleDrain()
        return
      }
      const candidates = this.store.db
        .prepare("SELECT * FROM behavior_opportunities WHERE state='approved' AND kind='backlog' ORDER BY due")
        .all()
      const row = drain.full ? candidates[0] : candidates[Math.floor(this.random() * candidates.length)]
      if (row && this.allowed(String(row.conversation))) {
        this.enqueue(String(row.id), String(row.conversation), 'backlog', JSON.parse(String(row.body)).route)
        drain.remaining--
        drain.next = now + cfg.backlogDelayMinMs + this.random() * (cfg.backlogDelayMaxMs - cfg.backlogDelayMinMs)
        this.store.setMeta('behavior.drain.main', drain)
      }
    }
  }
  private addOpportunity(id: string, conversation: string, kind: Trigger, route: ChatRoute, due: number) {
    this.store.db
      .prepare("INSERT OR IGNORE INTO behavior_opportunities VALUES(?,?,?,?,'pending',?,?,?)")
      .run(
        id,
        conversation,
        this.scope(conversation),
        kind,
        due,
        this.store.contextEpoch(conversation),
        JSON.stringify({ route })
      )
  }
  /** Read sanitized operational state; request bodies are loaded only from the paged decision endpoint.
   * @returns Global sleep state and visible service degradation.
   */
  status() {
    return { sleep: this.sleep(), degraded: this.store.getMeta('behavior.degraded', null) }
  }
  /** Stop admission and settle owned inference before SQLite disposal.
   * @returns Completion after runtime detachment.
   */
  async close(): Promise<void> {
    this.lifetime.abort()
    this.detachClear()
    if(this.alarm)clearTimeout(this.alarm)
    await Promise.allSettled(this.active)
    runtimes.delete(this.store)
  }
}
