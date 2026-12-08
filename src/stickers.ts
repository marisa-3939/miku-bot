import { validateOutput } from './inference-failure.ts'
/** Shared sticker matching and counted background descriptions preserve each occurrence's original projection. */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { BotError, digest } from './config.ts'
import type { Store, Segment } from './store.ts'
import type { AttachmentStore } from './attachments.ts'
import { imageFeaturesSchema, stickerConfigSchema, stickerDescriptionSchema, type ImageFeatureProvider } from './sticker-types.ts'
import { resolvedInferenceSchema } from './inference-config.ts'
import { captureInference } from './inference.ts'
import { renderPrompt } from './functional-prompts.ts'
import type { MetadataStore } from './model-state.ts'
import type { RoleDispatcher } from './role-dispatcher.ts'
import { RoleRun } from './run-owner.ts'
import { runChatJob, saveChatJob } from './chat-jobs.ts'
import { ToolCoordinator } from './tool-coordinator.ts'
import { ToolBatchOwner } from './tool-batches.ts'
import { reportMaintenanceFailure } from './maintenance-report.ts'

const segmentSchema = z.object({ type: z.literal('image'), data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) })
const requestSchema = z.object({ prompt: z.string(), inference: resolvedInferenceSchema, config: stickerConfigSchema,
  offsets: z.array(z.number()), imageHash: z.string().regex(/^[a-f0-9]{64}$/), evidence: z.string() }).strict()
const entrySchema = z.object({ sourceMessage: z.string(), sourcePosition: z.number().int().nonnegative(),
  result: stickerDescriptionSchema.optional(), request: requestSchema.optional(), error: z.string().optional() }).strict()
type Features = z.infer<typeof imageFeaturesSchema>

/** Install additive controller data; released DSH Session generations are unaffected.
 * @param store - Owning SQLite connection.
 */
export function installStickers(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS sticker_entries(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,
    conversation TEXT NOT NULL,attachment TEXT NOT NULL,preview TEXT NOT NULL,epoch INTEGER NOT NULL,
    state TEXT NOT NULL,created INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS sticker_entries_namespace ON sticker_entries(namespace);
    CREATE INDEX IF NOT EXISTS sticker_entries_state_created ON sticker_entries(state,created);
    CREATE TABLE IF NOT EXISTS sticker_fingerprints(entry TEXT PRIMARY KEY,animated INTEGER NOT NULL,body TEXT NOT NULL,
    FOREIGN KEY(entry) REFERENCES sticker_entries(id));
    CREATE TABLE IF NOT EXISTS sticker_variants(namespace TEXT NOT NULL,sha TEXT NOT NULL,entry TEXT NOT NULL,
    method TEXT NOT NULL,PRIMARY KEY(namespace,sha),FOREIGN KEY(entry) REFERENCES sticker_entries(id));
    CREATE TABLE IF NOT EXISTS sticker_occurrences(conversation TEXT NOT NULL,message TEXT NOT NULL,position INTEGER NOT NULL,
    body TEXT NOT NULL,PRIMARY KEY(conversation,message,position));`)
}

/** Count every bit without converting a perceptual hash into a lossy JavaScript number.
 * @param a - Validated hexadecimal hash.
 * @param b - Same-width validated hexadecimal hash.
 * @returns Hamming distance.
 */
export function hashDistance(a: string, b: string): number {
  let bits = BigInt(`0x${a}`) ^ BigInt(`0x${b}`), count = 0
  while (bits) { bits &= bits - 1n; count++ }
  return count
}

/** Distinguish verified absence of text from failed or uncertain recognition.
 * @param features - Complete local OCR result.
 * @param confidence - Minimum confidence for every detected text line.
 * @returns Normalized text or null when text equivalence is unsafe.
 */
export function comparableText(features: Features, confidence: number): string | null {
  const ocr = features.ocr
  if (!ocr || ocr.detected !== ocr.blocks.length || ocr.blocks.some(block => !block.text.trim() || block.confidence < confidence)) return null
  return ocr.blocks.map(block => block.text).join('\n').normalize('NFC').replace(/\s+/gu, ' ').trim()
}

/** Shared matching never grants access to a representative image in another conversation. */
export class StickerCache {
  private preparations = new Map<string, Promise<void>>()
  constructor(private store: Store, private features: ImageFeatureProvider) {}

  /** Resolve one new occurrence and freeze its projection before background inference.
   * @param conversation - Authorized source conversation.
   * @param message - Platform message identity.
   * @param position - Original segment index.
   * @param segment - Downloaded original and preview handles.
   * @param bytes - Original image bytes used for SHA matching.
   * @param signal - Receipt lifetime.
   * @returns Image metadata with an immutable optional description snapshot.
   */
  async prepare(conversation: string, message: string, position: number, segment: Segment, bytes: Buffer, signal: AbortSignal): Promise<Segment> {
    signal.throwIfAborted()
    if (segment.data.mediaKind !== 'sticker' || !this.store.settings().stickerCache.enabled) return segment
    const registered = this.store.db.prepare('SELECT namespace FROM memory_contexts WHERE conversation=?').get(conversation)
    if (!registered) throw new BotError('STICKER_SCENE_MISSING', 'Sticker source has no registered namespace')
    const namespace = String(registered.namespace)
    const savedOccurrence = this.store.db.prepare('SELECT body FROM sticker_occurrences WHERE conversation=? AND message=? AND position=?').get(conversation, message, position)
    if (savedOccurrence) return segmentSchema.parse(JSON.parse(String(savedOccurrence.body)))
    const sha = createHash('sha256').update(bytes).digest('hex')
    const known = this.store.db.prepare('SELECT entry FROM sticker_variants WHERE namespace=? AND sha=?').get(namespace, sha)
    if (known) return this.store.transaction(() => this.freeze(conversation, message, position, segment, String(known.entry), 'sha256'))
    const prior = this.preparations.get(namespace) ?? Promise.resolve()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const queued = prior.then(() => gate)
    this.preparations.set(namespace, queued)
    await prior
    try {
      signal.throwIfAborted()
      const saved = this.store.db.prepare('SELECT body FROM sticker_occurrences WHERE conversation=? AND message=? AND position=?').get(conversation, message, position)
      if (saved) return segmentSchema.parse(JSON.parse(String(saved.body)))
      const lookup = () => this.store.db.prepare(`SELECT e.* FROM sticker_entries e JOIN sticker_variants v ON v.entry=e.id
        WHERE v.namespace=? AND v.sha=?`).get(namespace, sha)
      let entry = lookup(), method = 'sha256', features: Features | null = null
      let errorCode: string | undefined
      const config = this.store.settings().stickerCache
      if (!entry && segment.data.animated !== true) {
        try {
          const coarse = await this.features.imageFeatures(bytes, 'hash64', signal)
          const representatives = this.store.db.prepare(`SELECT e.id,f.animated,f.body features FROM sticker_entries e
            JOIN sticker_fingerprints f ON f.entry=e.id WHERE e.namespace=?`).all(namespace)
          const near = representatives.filter(row => {
            const candidate = imageFeaturesSchema.nullable().parse(JSON.parse(String(row.features)))
            return row.animated === 0 && candidate?.version === coarse.version &&
              hashDistance(candidate.phash64, coarse.phash64) <= config.phash64Distance
          })
          // OCR is mandatory even for a coarse match: small text edits can leave both hashes almost unchanged.
          const full = await this.features.imageFeatures(bytes, 'full', signal)
          if (coarse.version !== full.version || coarse.phash64 !== full.phash64) throw new BotError('IMAGE_FEATURES_CHANGED', 'Image processing version changed')
          features = full
          const text = comparableText(full, config.ocrConfidence)
          if (text !== null && full.phash256) {
            const candidates = [...near, ...representatives.filter(row => !near.includes(row))].filter(row => {
              const other = imageFeaturesSchema.nullable().parse(JSON.parse(String(row.features)))
              return row.animated === 0 && other?.version === full.version && other.phash256 &&
                hashDistance(other.phash256, full.phash256!) <= config.phash256Distance &&
                comparableText(other, config.ocrConfidence) === text
            })
            if (candidates.length === 1) {
              entry = this.store.db.prepare('SELECT * FROM sticker_entries WHERE id=?').get(String(candidates[0]!.id))
              const representative = imageFeaturesSchema.parse(JSON.parse(String(candidates[0]!.features)))
              method = hashDistance(representative.phash64, full.phash64) <= config.phash64Distance ? 'phash64+ocr' : 'phash256+ocr'
            }
          }
        } catch (error) {
          if (signal.aborted) throw error
          errorCode = error instanceof BotError ? error.code : 'IMAGE_FEATURES_FAILED'
          this.store.audit('sticker_features_failed', { conversation, message, position, code: errorCode })
        }
      }
      signal.throwIfAborted()
      return this.store.transaction(() => {
        entry = lookup() ?? entry
        if (!entry) {
          const id = randomUUID()
          const body = entrySchema.parse({ sourceMessage: message, sourcePosition: position, ...(errorCode ? { error: errorCode } : {}) })
          this.store.db.prepare('INSERT INTO sticker_entries VALUES(?,?,?,?,?,?,?,?,?)').run(id, namespace, conversation,
            String(segment.data.attachmentId), String(segment.data.previewId ?? segment.data.attachmentId),
            this.store.contextEpoch(conversation), 'pending', Date.now(), JSON.stringify(body))
          this.store.db.prepare('INSERT INTO sticker_fingerprints VALUES(?,?,?)').run(id, Number(segment.data.animated === true), JSON.stringify(features))
          entry = this.store.db.prepare('SELECT * FROM sticker_entries WHERE id=?').get(id)!
          method = 'new'
        }
        this.store.db.prepare('INSERT OR IGNORE INTO sticker_variants VALUES(?,?,?,?)').run(namespace, sha, String(entry.id), method)
        return this.freeze(conversation, message, position, segment, String(entry.id), method, errorCode)
      })
    } finally {
      release()
      if (this.preparations.get(namespace) === queued) this.preparations.delete(namespace)
    }
  }

  private freeze(conversation: string, message: string, position: number, segment: Segment, id: string, method: string, error?: string): Segment {
    const entry = this.store.db.prepare('SELECT state,body FROM sticker_entries WHERE id=?').get(id)!
    const body = entrySchema.parse(JSON.parse(String(entry.body)))
    const normalized = { type: 'image' as const, data: { ...segment.data, stickerId: id, stickerMatch: method,
      stickerProjection: entry.state === 'completed' && body.result ? 'description' : 'image',
      ...(entry.state === 'completed' && body.result ? { stickerDescription: JSON.stringify(body.result) } : {}),
      ...(error ? { stickerError: error } : {}) } }
    this.store.db.prepare('INSERT INTO sticker_occurrences VALUES(?,?,?,?)').run(conversation, message, position, JSON.stringify(normalized))
    return normalized
  }
}

/** One background owner drains durable descriptions independently of Chat replies. */
export class StickerRuntime {
  private lifetime = new AbortController()
  private working: Promise<void> | undefined
  private current: { conversation: string; abort: AbortController } | undefined
  private removeClearListener: () => void
  constructor(private store: Store, private metadata: MetadataStore, private attachments: AttachmentStore,
    private runtime: Pick<RoleDispatcher, 'execute'>, private allowed: (conversation: string) => boolean) {
    this.removeClearListener = store.onContextCleared(conversation => {
      void this.cancelConversation(conversation).catch(() => { reportMaintenanceFailure(store, 'STICKER_CANCELLATION_UNKNOWN') })
    })
  }

  /** Revoke and settle source-owned work before adapter disposal or debug deletion.
   * @param conversation - Exact source conversation; other namespaces remain active.
   * @returns Confirmation that this conversation no longer owns running analysis.
   */
  async cancelConversation(conversation: string): Promise<void> {
    const active = this.current?.conversation === conversation
    if (active) this.current!.abort.abort(new BotError('STICKER_ACCESS_DENIED', 'Sticker source is no longer active'))
    this.store.db.prepare("UPDATE sticker_entries SET state='cancelled' WHERE conversation=? AND state IN ('pending','running')").run(conversation)
    this.store.db.prepare("UPDATE chat_jobs SET state='cancelled' WHERE kind='sticker' AND conversation=? AND state IN ('ready','running','waiting')").run(conversation)
    if (active) await this.working
  }

  /** Start due work without retaining a controller maintenance or Chat slot. */
  tick(): void {
    if (this.working || this.lifetime.signal.aborted || !this.store.settings().stickerCache.enabled || !this.store.settings().enabled) return
    const row = this.store.db.prepare(`SELECT e.* FROM sticker_entries e WHERE e.state IN ('pending','running')
      AND EXISTS(SELECT 1 FROM messages m WHERE m.conversation=e.conversation AND m.id=json_extract(e.body,'$.sourceMessage'))
      ORDER BY e.created`).all().find(item => this.allowed(String(item.conversation)))
    if (!row) return
    this.current = { conversation: String(row.conversation), abort: new AbortController() }
    this.working = this.analyze(String(row.id)).catch(error => {
      if (this.lifetime.signal.aborted) return
      try {
        if (this.store.db.prepare('SELECT state FROM sticker_entries WHERE id=?').get(String(row.id))?.state === 'cancelled') return
        const code = error instanceof BotError ? error.code : 'STICKER_ANALYSIS_FAILED'
        this.store.db.prepare("UPDATE sticker_entries SET state='failed',body=json_set(body,'$.error',?) WHERE id=?").run(code, String(row.id))
        this.store.audit('sticker_analysis_failed', { id: String(row.id), conversation: String(row.conversation), code })
      } catch (failure) {
        this.lifetime.abort(new BotError('STICKER_STATE_UNKNOWN', 'Sticker state could not be recorded', { cause: failure }))
        reportMaintenanceFailure(this.store, 'STICKER_STATE_UNKNOWN')
      }
    }).finally(() => { this.working = undefined; this.current = undefined; this.tick() })
  }

  private async analyze(id: string): Promise<void> {
    const row = this.store.db.prepare(`SELECT e.*,f.animated,f.body features FROM sticker_entries e
      JOIN sticker_fingerprints f ON f.entry=e.id WHERE e.id=?`).get(id)!
    const conversation = String(row.conversation), epoch = Number(row.epoch)
    const signal = AbortSignal.any([this.lifetime.signal, this.current!.abort.signal])
    const authorize = () => {
      signal.throwIfAborted()
      if (!this.allowed(conversation) || !this.store.settings().enabled || !this.store.settings().stickerCache.enabled || this.store.contextEpoch(conversation) !== epoch)
        throw new BotError('STICKER_ACCESS_DENIED', 'Sticker analysis source is no longer active')
    }
    authorize()
    const body = entrySchema.parse(JSON.parse(String(row.body)))
    const features = imageFeaturesSchema.nullable().parse(JSON.parse(String(row.features)))
    const image = await this.attachments.image(conversation, String(row.preview))
    const imageHash = createHash('sha256').update(image).digest('hex')
    if (!body.request) {
      const settings = this.store.settings()
      body.request = { prompt: renderPrompt('sticker-analysis', { maximum: settings.stickerCache.descriptionCharacters }, settings.functionalPrompts),
        inference: captureInference(this.store, settings).stickerAnalysis, config: settings.stickerCache, offsets: settings.chatRetry.offsetsMs,
        imageHash, evidence: JSON.stringify({ animatedPreview: row.animated === 1, ocr: features?.ocr ?? null }) }
      authorize()
    }
    const request = body.request
    if (imageHash !== request.imageHash) throw new BotError('STICKER_IMAGE_CHANGED', 'The frozen sticker preview changed')
    authorize()
    this.store.db.prepare("UPDATE sticker_entries SET state='running',body=? WHERE id=?").run(JSON.stringify(body), id)
    const messages = [{ role: 'system' as const, content: request.prompt }, { role: 'user' as const, content: [
      { type: 'text', text: request.evidence }, { type: 'image_url', image_url: { url: image } } ] }]
    const validate = (raw: unknown) => validateOutput(() => {
      const parsed = stickerDescriptionSchema.parse(JSON.parse(z.string().parse(raw)))
      const observed = features ? comparableText(features, request.config.ocrConfidence) : null
      if (observed !== null && parsed.visibleText.normalize('NFC').replace(/\s+/gu, ' ').trim() !== observed)
        throw new BotError('STICKER_OCR_MISMATCH', 'Description text differs from confident OCR')
      if (row.animated === 1 && !parsed.uncertainty.trim()) throw new BotError('STICKER_PREVIEW_REQUIRED', 'Animated descriptions must disclose their static preview')
      if (Array.from(parsed.description).length > request.config.descriptionCharacters || Array.from(parsed.visibleText).length > request.config.textCharacters || Array.from(parsed.uncertainty).length > request.config.descriptionCharacters)
        throw new BotError('STICKER_DESCRIPTION_LIMIT', 'Sticker description exceeded its configured limit')
      return parsed
    })
    const result = await runChatJob(this.store, { id: `sticker:${id}`, conversation, epoch, kind: 'sticker', model: request.inference.model,
      binding: { messages, inference: request.inference, config: request.config }, offsetsMs: request.offsets, signal, authorize }, async job => {
      const owner = job.body.runId === null ? RoleRun.queuedChat(this.store, 1, conversation, undefined, request.inference) : RoleRun.recover(this.store, job.body.runId)
      job.body.runId = owner.snapshot.id; saveChatJob(this.store, job)
      const tools = new ToolCoordinator(this.metadata, new ToolBatchOwner(this.metadata, 1, 'ordered'), owner.snapshot.id, [])
      if (owner.snapshot.state === 'completed') {
        try { return validate(owner.snapshot.final) }
        catch (error) { if (job.body.error === null) throw error }
      }
      if (job.body.retries || owner.snapshot.state !== 'ready') owner.retryChat(tools)
      return validate(await this.runtime.execute(owner,
        { coordinator: tools, authorize, queuedChat: true, validateResult:raw=>{validate(raw)}, prepare: input => ({ ...input, max_tokens: request.config.outputTokens, messages }) },
        { prompt: request.prompt, text: request.prompt, images: true }, signal))
    })
    authorize()
    body.result = stickerDescriptionSchema.parse(result)
    this.store.db.prepare("UPDATE sticker_entries SET state='completed',body=? WHERE id=?").run(JSON.stringify(body), id)
    this.store.audit('sticker_analysis_completed', { id, conversation, requestHash: digest(messages) })
  }

  /** Cancel owned inference and confirm settlement before closing SQLite. */
  async close(): Promise<void> { this.removeClearListener(); this.lifetime.abort(new BotError('STICKER_STOPPED', 'Sticker analysis stopped')); await this.working }
}
