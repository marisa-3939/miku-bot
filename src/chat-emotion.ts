/** Controller-owned mood uses fixed-point values and acknowledgement-bound turn settlements. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError } from './config.ts'
import { renderPrompt } from './functional-prompts.ts'

export const emotionDimensions = ['开心', '伤心', '生气', '不安', '兴趣'] as const
const centsSchema = z.object({ 开心: z.number().int().min(-500).max(500), 伤心: z.number().int().min(-500).max(500),
  生气: z.number().int().min(-500).max(500), 不安: z.number().int().min(-500).max(500), 兴趣: z.number().int().min(-500).max(500) }).strict()
const deltaValue = z.number().min(-10).max(10).refine(value => Math.round(value * 100) / 100 === value, 'Use hundredths')
const deltaSchema = z.object({ 开心: deltaValue.optional(), 伤心: deltaValue.optional(), 生气: deltaValue.optional(),
  不安: deltaValue.optional(), 兴趣: deltaValue.optional() }).strict()
const deltaCents = z.object({ 开心: z.number().int().min(-1000).max(1000).optional(), 伤心: z.number().int().min(-1000).max(1000).optional(),
  生气: z.number().int().min(-1000).max(1000).optional(), 不安: z.number().int().min(-1000).max(1000).optional(), 兴趣: z.number().int().min(-1000).max(1000).optional() }).strict()
const stateSchema = z.object({ version: z.literal(1), revision: z.number().int().nonnegative(), values: centsSchema }).strict()
/** Frozen system material occupies no real-message slots. Values are integer hundredths. */
export const emotionEntrySchema = z.object({ kind: z.literal('emotion'), id: z.string(), cutoff: z.number().int().nonnegative(),
  values: centsSchema, projection: z.object({ role: z.literal('system'), content: z.string() }).strict() }).strict()
const cursorSchema = z.object({ epoch: z.number().int().nonnegative(), snapshot: emotionEntrySchema }).strict()
const captureSchema = z.object({ version: z.literal(1), conversation: z.string(), namespace: z.string(), epoch: z.number().int().nonnegative(),
  snapshot: emotionEntrySchema, append: z.boolean(), published: z.boolean() }).strict()
const settlementSchema = z.object({ version: z.literal(1), conversation: z.string(), namespace: z.string(), epoch: z.number().int().nonnegative(),
  completion: z.string(), delta: deltaCents, invalid: z.boolean(), applied: z.boolean() }).strict()
export type EmotionEntry = z.infer<typeof emotionEntrySchema>
export type EmotionCapture = z.infer<typeof captureSchema>

/** Sparse model deltas remain optional metadata, including when the model emits invalid values. */
export function parseEmotionDelta(raw: unknown): { delta: z.infer<typeof deltaCents>; invalid: boolean } {
  const result = deltaSchema.safeParse(raw === undefined ? {} : raw)
  if (!result.success) return { delta: {}, invalid: true }
  const delta: z.infer<typeof deltaCents> = {}
  for (const dimension of emotionDimensions) {
    const value = result.data[dimension]
    if (value !== undefined) delta[dimension] = Math.round(value * 100)
  }
  return { delta, invalid: false }
}

/** Separate namespaces share no values; every formal adapter uses the main mood. */
export class ChatEmotion {
  constructor(private store: Store) {}

  private namespace(conversation: string): string {
    const row = this.store.db.prepare('SELECT kind FROM companion_conversations WHERE id=?').get(conversation)
    if (row?.kind === 'debug') return `debug:${conversation}`
    const context = this.store.db.prepare('SELECT namespace FROM memory_contexts WHERE conversation=?').get(conversation)
    if (String(context?.namespace ?? '').startsWith('debug:')) return String(context!.namespace)
    return 'main'
  }
  private write(key: string, value: unknown, conversation: string): void {
    this.store.setMeta(key, value)
    this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key, conversation)
  }
  /** Read persisted hundredths, initializing a new namespace to neutral in memory. */
  state(conversation: string): z.infer<typeof stateSchema> {
    return stateSchema.parse(this.store.getMeta(`chat.emotion.state.${this.namespace(conversation)}`,
      { version: 1, revision: 0, values: { 开心: 0, 伤心: 0, 生气: 0, 不安: 0, 兴趣: 0 } }))
  }
  /** Freeze at most one candidate; only publishing a counted request consumes its interval. */
  capture(conversation: string, dispatch: string, epoch: number, cutoff: number): EmotionCapture {
    const key = `chat.emotion.capture.${dispatch}`
    const saved = this.store.getMeta(key, null)
    if (saved !== null) {
      const capture = captureSchema.parse(saved)
      if (capture.conversation !== conversation || capture.epoch !== epoch || capture.namespace !== this.namespace(conversation))
        throw new BotError('CHAT_EMOTION_CAPTURE_CHANGED', 'Emotion capture belongs to another conversation generation')
      return capture
    }
    const raw = this.store.getMeta(`chat.emotion.cursor.${conversation}`, null)
    const cursor = raw === null ? null : cursorSchema.parse(raw)
    const previous = cursor?.epoch === epoch ? cursor.snapshot : null
    const count = previous ? this.store.db.prepare(`SELECT seq FROM context_messages WHERE conversation=? AND seq>? AND seq<=?
      AND NOT EXISTS(SELECT 1 FROM json_each(body,'$.segments') WHERE json_extract(value,'$.type')='system') ORDER BY seq LIMIT 32`)
      .all(conversation, previous.cutoff, cutoff).length : 32
    const append = count >= 32
    const values = this.state(conversation).values
    const snapshot: EmotionEntry = append ? { kind: 'emotion', id: dispatch, cutoff, values,
      projection: { role: 'system', content: renderPrompt('emotion-state', { state: JSON.stringify(Object.fromEntries(
        emotionDimensions.map(dimension => [dimension, (values[dimension] / 100).toFixed(2)]))) }) } } : previous!
    const capture = captureSchema.parse({ version: 1, conversation, namespace: this.namespace(conversation), epoch, snapshot, append, published: false })
    this.write(key, capture, conversation)
    return capture
  }
  /** Called in the counted request checkpoint transaction, including on safe recovery. */
  publish(dispatch: string): void {
    const key = `chat.emotion.capture.${dispatch}`, raw = this.store.getMeta(key, null)
    if (raw === null) return
    const capture = captureSchema.parse(raw)
    if (capture.published) return
    if (this.store.contextEpoch(capture.conversation) !== capture.epoch || this.namespace(capture.conversation) !== capture.namespace)
      throw new BotError('CHAT_EMOTION_CAPTURE_CHANGED', 'Emotion capture was invalidated before request dispatch')
    if (capture.append) this.write(`chat.emotion.cursor.${capture.conversation}`,
      { epoch: capture.epoch, snapshot: capture.snapshot }, capture.conversation)
    capture.published = true
    this.write(key, capture, capture.conversation)
  }
  /** Prepared, cancelled requests cannot introduce unpublished snapshots into later windows. */
  published(id: string): boolean {
    const raw = this.store.getMeta(`chat.emotion.capture.${id}`, null)
    return raw !== null && captureSchema.parse(raw).published
  }
  /** Stage a final body or final voice candidate after the complete output has been validated. */
  stage(conversation: string, dispatch: string, epoch: number, completion: string, raw: unknown): void {
    const key = `chat.emotion.settlement.${dispatch}`, saved = this.store.getMeta(key, null)
    if (saved !== null && settlementSchema.parse(saved).applied) return
    this.write(key, settlementSchema.parse({ version: 1, conversation, namespace: this.namespace(conversation), epoch,
      completion, ...parseEmotionDelta(raw), applied: false }), conversation)
  }
  /** Complete once in the final receipt/silence transaction, reading the latest shared mood. */
  settle(conversation: string, dispatch: string, completion: string): void {
    const key = `chat.emotion.settlement.${dispatch}`, raw = this.store.getMeta(key, null)
    if (raw === null) return
    this.store.transaction(() => {
      const pending = settlementSchema.parse(this.store.getMeta(key, null))
      if (pending.applied || pending.conversation !== conversation || pending.completion !== completion ||
        pending.epoch !== this.store.contextEpoch(conversation) || pending.namespace !== this.namespace(conversation)) return
      if (pending.invalid) this.store.audit('chat_emotion_delta_rejected', { dispatch, reason: 'INVALID_EMOTION_DELTA' })
      else if (Object.keys(pending.delta).length) {
        const state = this.state(conversation)
        for (const dimension of emotionDimensions) state.values[dimension] = Math.max(-500, Math.min(500, state.values[dimension] + (pending.delta[dimension] ?? 0)))
        state.revision++
        const stateKey = `chat.emotion.state.${pending.namespace}`
        this.store.setMeta(stateKey, stateSchema.parse(state))
        if (pending.namespace.startsWith('debug:')) this.write(stateKey, state, conversation)
      }
      pending.applied = true
      this.write(key, pending, conversation)
    })
  }
  /** A cleared conversation starts its injection interval afresh; debug mood follows ownership. */
  clear(conversation: string): void {
    this.store.db.prepare('DELETE FROM meta WHERE key=?').run(`chat.emotion.cursor.${conversation}`)
    const namespace = this.namespace(conversation)
    if (namespace.startsWith('debug:')) this.store.db.prepare('DELETE FROM meta WHERE key=?').run(`chat.emotion.state.${namespace}`)
  }
}
