import { speechInferenceSchema, type SpeechInference, type SpeechSynthesis } from './speech.ts'
import { imageFeaturesSchema } from './sticker-types.ts'
import { choiceResultSchema } from './behavior-score.ts'
/** Local service supervision keeps credentials server-side and waits for owned process exit. */
import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import QRCode from 'qrcode'
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError } from './config.ts'
import type { MemoryVectorSearch } from './event-memory.ts'

const file = z.string().refine(isAbsolute)
const processSchema = z.object({ executable: file, args: z.array(z.string()).max(32), cwd: file,
  profileDirectory: file.optional(),
  enabled: z.boolean().default(false), maximumLogCharacters: z.number().int().min(1000).max(1000000).default(100000),
  stopTimeoutMs: z.number().int().min(1000).max(60000).default(10000) }).strict()
/** Installed paths and secrets are selected by the local administrator, never a model tool. */
export const servicesConfigSchema = z.object({
  imageFeatures: processSchema.extend({ url: z.url().refine(value => {
    const url = new URL(value)
    return url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)
  }), tokenFile: file, requestTimeoutMs: z.number().int().positive().default(120000) }).strict().nullable().default(null),
  tts: processSchema.extend({ url: z.url().refine(value => {
    const url = new URL(value)
    return url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)
  }), tokenFile: file }).strict().nullable().default(null),
  laya: processSchema.extend({ url: z.url().refine(value => {
    const url = new URL(value)
    return url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)
  }), tokenFile: file }).strict().nullable().default(null),
  napcat: processSchema.extend({ webuiURL: z.url(), webuiTokenFile: file, onebotURL: z.url(), onebotTokenFile: file,
    mediaRoots: z.array(file).default([]) }).strict().nullable().default(null),
  vectors: processSchema.extend({ url: z.url(), tokenFile: file }).strict().nullable().default(null),
  asr: processSchema.extend({ url: z.url().refine(value => {
    const url = new URL(value)
    return url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)
  }, 'ASR must listen on loopback'), tokenFile: file }).strict().nullable().default(null),
}).strict()
/** Optional services preserve source-only installations without provisioning extra software. */
export type ServicesConfig = z.input<typeof servicesConfigSchema>
type ServiceName = 'napcat' | 'vectors' | 'asr' | 'laya' | 'tts' | 'imageFeatures'
type LogLine = { seq: number; stream: string; text: string; time: number }

export type NapCatLoginState = 'logged_in' | 'login_required' | 'signing_in' | 'reconnecting' | 'offline'
const napcatLoginStatusSchema = z.object({
  isLogin: z.boolean(),
  isOffline: z.boolean().optional(),
  loginPhase: z.string().max(64).optional(),
  qrLoginAccepted: z.boolean().optional(),
  coreReady: z.boolean().optional(),
})

function napcatLoginStatus(value: unknown) {
  const status = napcatLoginStatusSchema.parse(value)
  const { isLogin, isOffline, loginPhase, qrLoginAccepted, coreReady } = status
  let loginState: NapCatLoginState = 'login_required'
  if (loginPhase === 'reconnecting') loginState = 'reconnecting'
  else if (isOffline || loginPhase === 'offline') loginState = 'offline'
  else if (loginPhase === 'qrcode_scanned' || loginPhase === 'initializing' || qrLoginAccepted || (isLogin && coreReady === false))
    loginState = 'signing_in'
  else if (isLogin) loginState = 'logged_in'
  return { ...status, loginState }
}

/** Managed subprocess with bounded output; no arbitrary shell or console input is exposed. */
class ManagedChild {
  private child: ChildProcess | undefined
  private exited: Promise<void> | undefined
  private lines: LogLine[] = []
  private sequence = 0
  state: 'stopped' | 'starting' | 'running' | 'failed' | 'stopping' = 'stopped'
  error: string | null = null
  private pendingLines = new Map<string, string>()
  constructor(readonly id: ServiceName, private config: z.infer<typeof processSchema>, private store: Store,
    private redact: (text: string) => string) {}
  status() { return { id: this.id, state: this.state, error: this.error, pid: this.child?.pid ?? null,
    enabled: this.store.getMeta<boolean>(`service.desired.${this.id}`, this.config.enabled) } }
  logs(after: number) { return this.lines.filter(line => line.seq > after) }
  private log(stream: string, chunk: string): void {
    const accumulated = (this.pendingLines.get(stream) ?? '') + chunk
    const split = accumulated.lastIndexOf('\n')
    if (split < 0) { this.pendingLines.set(stream, accumulated.slice(-this.config.maximumLogCharacters)); return }
    this.pendingLines.set(stream, accumulated.slice(split + 1))
    const text = this.redact(accumulated.slice(0, split + 1)).replace(/((?:token|password|authorization|access_token)["\s:=]+)[^\s,"}]+/gi, '$1[redacted]')
      .replace(/([?&](?:token|access_token)=)[^&\s]+/gi, '$1[redacted]')
    this.lines.push({ seq: ++this.sequence, stream, text: text.slice(-this.config.maximumLogCharacters), time: Date.now() })
    let bytes = this.lines.reduce((total, line) => total + line.text.length, 0)
    while (bytes > this.config.maximumLogCharacters && this.lines.length > 1) bytes -= this.lines.shift()!.text.length
  }
  async start(): Promise<void> {
    if (this.child) return
    const prior = this.store.getMeta<{ pid?: number; closed: boolean } | null>(`service.process.${this.id}`, null)
    if (prior && !prior.closed && prior.pid) {
      let alive = true
      try { process.kill(prior.pid, 0) } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
        alive = false
      }
      if (alive) { this.state = 'failed'; this.error = 'SERVICE_PREVIOUS_PROCESS_UNKNOWN'; throw new BotError(this.error, 'Inspect the previously owned service process before starting another') }
    }
    this.state = 'starting'; this.error = null
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|TOKEN|SECRET|PASSWORD/i.test(key)))
    if (this.config.profileDirectory) {
      env.USERPROFILE = this.config.profileDirectory
      env.APPDATA = `${this.config.profileDirectory}/AppData/Roaming`
      env.LOCALAPPDATA = `${this.config.profileDirectory}/AppData/Local`
      env.TEMP = `${this.config.profileDirectory}/Temp`; env.TMP = env.TEMP
    }
    const child = spawn(this.config.executable, this.config.args, { cwd: this.config.cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    this.exited = new Promise<void>(resolve => {
      child.once('close', code => {
        this.child = undefined
        if (this.state !== 'stopping') { this.state = 'failed'; this.error ??= `PROCESS_EXIT_${code ?? 'UNKNOWN'}` }
        else this.state = 'stopped'
        this.store.setMeta(`service.process.${this.id}`, { closed: true, code })
        resolve()
      })
    })
    const stdout = new StringDecoder('utf8'), stderr = new StringDecoder('utf8')
    child.stdout?.on('data', (chunk: Buffer) => this.log('stdout', stdout.write(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => this.log('stderr', stderr.write(chunk)))
    try {
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
      this.state = 'running'
      this.store.setMeta(`service.process.${this.id}`, { pid: child.pid, closed: false, startedAt: Date.now(), executable: this.config.executable })
    } catch (error) {
      this.state = 'failed'; this.error = 'PROCESS_START_FAILED'; this.log('stderr', this.error)
      await this.exited
      throw new BotError('SERVICE_START_FAILED', 'Service could not start; check installed paths', { cause: error })
    }
  }
  async stop(graceful?: () => Promise<void>): Promise<void> {
    const child = this.child
    if (!child) { this.state = 'stopped'; return }
    this.state = 'stopping'
    if (graceful) {
      try { await graceful() } catch (error) { this.log('stderr', error instanceof BotError ? error.code : 'GRACEFUL_STOP_FAILED') }
      let gracefulTimer: ReturnType<typeof setTimeout> | undefined
      try { await Promise.race([this.exited, new Promise<void>(resolve => { gracefulTimer = setTimeout(resolve, 3000) })]) }
      finally { if (gracefulTimer) clearTimeout(gracefulTimer) }
      if (!this.child) return
    }
    if (process.platform === 'win32' && child.pid) {
      await new Promise<void>((resolve, reject) => {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.once('error', reject); killer.once('close', () => resolve())
      })
    } else child.kill('SIGTERM')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([this.exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BotError('SERVICE_STOP_UNKNOWN', 'Owned service exit was not confirmed')), this.config.stopTimeoutMs)
      })])
    } finally { if (timer) clearTimeout(timer) }
  }
}

/** Supervise NapCat and vector API independently of adapter enablement and model requests. */
export class ManagedServices extends EventEmitter implements MemoryVectorSearch, SpeechSynthesis {
  private children = new Map<ServiceName, ManagedChild>()
  private transitions = new Map<ServiceName, Promise<void>>()
  private health: Record<string, unknown> = {}
  private config: z.output<typeof servicesConfigSchema>
  private pollAbort = new AbortController()
  private secrets = new Map<string, string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private polling: Promise<void> | undefined
  private napcatPolling: Promise<void> | undefined
  private napcatAuth: { credential: string; expires: number } | undefined
  constructor(readonly store: Store, config: ServicesConfig) {
    super(); this.config = servicesConfigSchema.parse(config)
    for (const id of ['napcat', 'vectors', 'asr', 'laya', 'tts', 'imageFeatures'] as const) {
      const item = this.config[id]
      if (item) this.children.set(id, new ManagedChild(id, item, store, text => {
        for (const secret of this.secrets.values()) text = text.replaceAll(secret, '[redacted]')
        return text
      }))
    }
  }
  /** Load private token files; browser responses never include their values. */
  private async secret(path: string): Promise<string> {
    const cached = this.secrets.get(path)
    if (cached) return cached
    const value = (await readFile(path, 'utf8')).trim()
    if (!value || value.length > 4096 || /[\r\n]/.test(value)) throw new BotError('SERVICE_CREDENTIAL', 'Service credential is missing or invalid')
    this.secrets.set(path, value); return value
  }
  /** Restore persistent user choices without starting an unconfigured service. */
  async start(): Promise<void> {
    for (const [id, child] of this.children) if (child.status().enabled) {
      try {
        const spec = this.config[id]
        if (spec && 'tokenFile' in spec) await this.secret(spec.tokenFile)
        if (spec && 'webuiTokenFile' in spec) { await this.secret(spec.webuiTokenFile); await this.secret(spec.onebotTokenFile) }
        await child.start()
      }
      catch (error) { this.health[id] = { error: error instanceof BotError ? error.code : 'SERVICE_START_FAILED' } }
    }
    await this.poll()
    this.timer = setInterval(() => { void this.poll() }, 2000)
  }
  /** Return lightweight process and protocol health, with no log subscription. */
  status() { return (['napcat', 'vectors', 'asr', 'laya', 'tts', 'imageFeatures'] as const).map(id => ({
    ...(this.children.get(id)?.status() ?? { id, state: 'unconfigured', enabled: false, error: null, pid: null }),
    health: this.health[id] ?? null })) }
  /** Read bounded output only when the administrator opens its terminal panel. */
  logs(id: ServiceName, after: number) { return this.children.get(id)?.logs(after) ?? [] }
  /** Serialize explicit start/stop/restart operations and persist desired state. */
  async control(id: ServiceName, action: 'start' | 'stop' | 'restart'): Promise<void> {
    const child = this.children.get(id)
    if (!child) throw new BotError('SERVICE_UNCONFIGURED', 'Install and configure this service first')
    if (this.transitions.has(id)) throw new BotError('SERVICE_BUSY', 'A service operation is already running')
    const operation = (async () => {
      this.store.setMeta(`service.desired.${id}`, action !== 'stop')
      if (action !== 'start') await child.stop(id !== 'napcat' ? () => this.shutdownApi(id) : undefined)
      if (id === 'napcat' && child.state !== 'running') delete this.health.napcat
      if (action !== 'stop') await child.start()
      await this.poll()
    })()
    this.transitions.set(id, operation)
    try { await operation } finally { this.transitions.delete(id) }
  }
  private async json(url: string, token: string, input?: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await fetch(url, { method: input === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      signal: AbortSignal.any([this.pollAbort.signal, AbortSignal.timeout(120000), ...(signal ? [signal] : [])]) })
    if (!response.ok) throw new BotError('SERVICE_HTTP_FAILED', `Local service returned ${response.status}`)
    return response.json()
  }
  /** Proxy only the fixed login operations implemented by the installed NapCat version. */
  async login(action: 'status' | 'qr' | 'refresh'): Promise<unknown> {
    const spec = this.config.napcat
    if (!spec) throw new BotError('SERVICE_UNCONFIGURED', 'NapCat is not configured')
    const token = await this.secret(spec.webuiTokenFile)
    if (!this.napcatAuth || this.napcatAuth.expires <= Date.now()) {
      const auth = z.object({ data: z.object({ Credential: z.string() }) }).loose()
        .parse(await this.json(`${spec.webuiURL}/api/auth/login`, '', { hash: createHash('sha256').update(`${token}.napcat`).digest('hex') }))
      this.napcatAuth = { credential: auth.data.Credential, expires: Date.now() + 55 * 60000 }
    }
    const endpoint = { status: 'CheckLoginStatus', qr: 'GetQQLoginQrcode', refresh: 'RefreshQRcode' }[action]
    const response = await fetch(`${spec.webuiURL}/api/QQLogin/${endpoint}`, { method: 'POST',
      headers: { authorization: `Bearer ${this.napcatAuth.credential}`, 'content-type': 'application/json' }, body: '{}',
      signal: AbortSignal.any([this.pollAbort.signal, AbortSignal.timeout(5000)]) })
    if (!response.ok) throw new BotError('NAPCAT_LOGIN_FAILED', 'NapCat login operation failed')
    const value: unknown = await response.json()
    const envelope = z.object({ code: z.number(), data: z.unknown().optional() }).loose().parse(value)
    if (envelope.code !== 0) throw new BotError('NAPCAT_LOGIN_FAILED', 'NapCat login operation did not complete')
    if (action === 'status') return napcatLoginStatus(envelope.data)
    const payload = z.object({ qrcode: z.string().optional(), qrcodeurl: z.string().optional() }).loose().parse(envelope.data)
    const link = payload.qrcode || payload.qrcodeurl
    if (!link) throw new BotError('NAPCAT_QR_UNAVAILABLE', 'No current QR code; refresh it after checking login state')
    return { image: await QRCode.toDataURL(link, { width: 240, margin: 2 }) }
  }
  /** Adapter receives only its OneBot connection, never WebUI credentials. */
  async onebot(): Promise<{ url: string; token: string } | null> {
    const config = this.config.napcat
    return config ? { url: config.onebotURL, token: await this.secret(config.onebotTokenFile) } : null
  }
  /** Administrator-selected NapCat cache directories; model input cannot add roots. */
  async mediaRoots(): Promise<string[]> { return this.config.napcat?.mediaRoots ?? [] }
  /** Compute local static-image features using a fixed authenticated byte-only endpoint.
   * @param bytes - Authorized downloaded image.
   * @param mode - Coarse hash or complete hashes and OCR.
   * @param signal - Owning receipt lifetime.
   * @returns Validated features; unavailable processing rejects without discarding the original.
   */
  async imageFeatures(bytes: Buffer, mode: 'hash64' | 'full', signal: AbortSignal) {
    const spec = this.config.imageFeatures
    if (!spec || this.children.get('imageFeatures')?.state !== 'running')
      throw new BotError('IMAGE_FEATURES_UNAVAILABLE', 'Image processing service is not running')
    const response = await fetch(`${spec.url}/v1/images/features?mode=${mode}`, { method: 'POST',
      headers: { authorization: `Bearer ${await this.secret(spec.tokenFile)}`, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(bytes), signal: AbortSignal.any([signal, this.pollAbort.signal, AbortSignal.timeout(spec.requestTimeoutMs)]) })
    if (!response.ok) throw new BotError('IMAGE_FEATURES_FAILED', `Image processing failed (${response.status})`)
    const features = imageFeaturesSchema.parse(await response.json())
    if (mode === 'full' && (!features.phash256 || !features.ocr)) throw new BotError('IMAGE_FEATURES_INCOMPLETE', 'Image processing omitted required features')
    return features
  }
  /** Whether the administrator installed a speech provider; health is checked at invocation. */
  get speechConfigured(): boolean { return this.config.tts !== null }
  /** Synthesize a complete bounded WAV using a frozen sampling configuration. */
  async synthesize(text: string, inference: SpeechInference, identity: string, signal: AbortSignal): Promise<Buffer> {
    const spec = this.config.tts
    if (!spec || this.children.get('tts')?.state !== 'running') throw new BotError('TTS_UNAVAILABLE', 'Speech service is not running')
    const requestSignal = AbortSignal.any([signal,this.pollAbort.signal,AbortSignal.timeout(125000)])
    requestSignal.throwIfAborted()
    const token = await this.secret(spec.tokenFile)
    let cancellation: Promise<void> | undefined
    const cancel = () => {
      cancellation = fetch(`${spec.url}/v1/audio/speech/cancel`, {method:'POST',
        headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({requestId:identity}),
        signal:AbortSignal.timeout(15000)}).then(response => {
          if (!response.ok) throw new BotError('TTS_CANCELLATION_UNKNOWN','Speech cancellation was not confirmed')
        })
      void cancellation.catch(error => { this.health.tts = {error:error instanceof BotError ? error.code : 'TTS_CANCELLATION_UNKNOWN'} })
    }
    requestSignal.addEventListener('abort',cancel,{once:true})
    try {
    const response = await fetch(`${spec.url}/v1/audio/speech`, {method:'POST',
      headers:{authorization:`Bearer ${await this.secret(spec.tokenFile)}`,'content-type':'application/json'},
      body:JSON.stringify({requestId:identity,text,inference:speechInferenceSchema.parse(inference)}),
      signal:requestSignal})
    if (!response.ok) {
      const error = z.object({error:z.string().regex(/^TTS_[A-Z0-9_]+$/)}).parse(await response.json())
      throw new BotError(error.error, 'Speech synthesis failed')
    }
    const maximum = this.store.settings().maxAttachmentBytes
    const reader = response.body?.getReader()
    if (!reader) throw new BotError('TTS_EMPTY_AUDIO','Speech service returned no audio')
    const chunks: Uint8Array[] = []; let size=0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.length
        if (size > maximum) { await reader.cancel(); throw new BotError('TTS_AUDIO_TOO_LARGE','Speech exceeds the attachment limit') }
        chunks.push(part.value)
      }
    } finally { reader.releaseLock() }
    const audio = Buffer.concat(chunks)
    if (audio.length < 44 || audio.toString('ascii',0,4) !== 'RIFF' || audio.toString('ascii',8,12) !== 'WAVE')
      throw new BotError('TTS_INVALID_AUDIO','Speech service returned an invalid WAV')
    return audio
    } finally {
      requestSignal.removeEventListener('abort',cancel)
      await cancellation
    }
  }
  /** Transcribe bounded QQ audio through the private local GPU service.
   * @param bytes - Complete acquired audio, never a remote URL.
   * @param identity - Durable source identity used for diagnostics.
   * @param signal - Owning receipt cancellation and timeout.
   * @returns Plain transcription and separately retained recognition metadata.
   */
  async transcribe(bytes: Buffer, identity: string, signal: AbortSignal): Promise<{
    text: string; language: string; model: string; tags: string[]
  }> {
    const spec = this.config.asr
    if (!spec) throw new BotError('ASR_UNCONFIGURED', '语音识别服务尚未配置')
    const response = await fetch(`${spec.url}/v1/audio/transcriptions`, { method: 'POST',
      headers: { authorization: `Bearer ${await this.secret(spec.tokenFile)}`, 'content-type': 'application/octet-stream',
        'x-request-id': encodeURIComponent(identity) }, body: new Uint8Array(bytes),
      signal: AbortSignal.any([signal, this.pollAbort.signal]) })
    if (!response.ok) throw new BotError('ASR_HTTP_FAILED', `语音识别失败 (${response.status})`)
    return z.object({ text: z.string(), language: z.string(), model: z.string(), tags: z.array(z.string()) }).parse(await response.json())
  }
  /** Poll service status independently; failure remains visible without stopping Chat. */
  async poll(): Promise<void> {
    this.napcatPolling ??= this.pollNapCat().finally(() => { this.napcatPolling = undefined })
    this.polling ??= this.pollNow().finally(() => { this.polling = undefined })
    await Promise.all([this.napcatPolling, this.polling])
  }
  private async pollNapCat(): Promise<void> {
    const child = this.children.get('napcat')
    if (child?.state !== 'running') return
    const { pid } = child.status()
    let health: unknown
    try { health = await this.login('status') }
    catch (error) { health = { error: error instanceof BotError ? error.code : 'NAPCAT_STATUS_FAILED' } }
    if (child.state === 'running' && child.status().pid === pid) this.health.napcat = health
  }
  /** Score one text-only decision; validation rejects untrusted worker probabilities. */
  async judge(input: { instruction: string; current: string; history: string[]; summary: string; maxTokens: number; options: string }, signal: AbortSignal) {
    const spec = this.config.laya
    if (!spec || this.children.get('laya')?.state !== 'running') throw new BotError('LAYA_UNAVAILABLE','Laya is not running')
    const requestId=randomUUID(), token=await this.secret(spec.tokenFile)
    const requestSignal=AbortSignal.any([signal,this.pollAbort.signal,AbortSignal.timeout(120000)])
    requestSignal.throwIfAborted()
    let cancellation:Promise<void>|undefined
    const cancel=()=>{
      cancellation=fetch(`${spec.url}/v1/judge/cancel`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
        body:JSON.stringify({requestId}),signal:AbortSignal.timeout(25000)}).then(async response=>{
          if(!response.ok||!z.object({settled:z.literal(true)}).loose().safeParse(await response.json()).success)
            throw new BotError('LAYA_CANCELLATION_UNKNOWN','Laya cancellation was not confirmed')
        })
      void cancellation.catch(()=>{this.health.laya={error:'LAYA_CANCELLATION_UNKNOWN'}})
    }
    requestSignal.addEventListener('abort',cancel,{once:true})
    try {
      const response = await fetch(`${spec.url}/v1/judge`, { method:'POST', headers:{ authorization:`Bearer ${token}`, 'content-type':'application/json' },
        body:JSON.stringify({...input,requestId}), signal:requestSignal })
      if (!response.ok) throw new BotError('LAYA_HTTP_FAILED',`Laya returned ${response.status}`)
      return choiceResultSchema.parse(await response.json())
    } finally {
      requestSignal.removeEventListener('abort',cancel)
      await cancellation
    }
  }
  private async pollNow(): Promise<void> {
    const images = this.config.imageFeatures
    if (images && this.children.get('imageFeatures')?.state === 'running') try {
      const health = await this.json(`${images.url}/status`, await this.secret(images.tokenFile))
      const stickerCache = Object.fromEntries(this.store.db.prepare('SELECT state,count(*) count FROM sticker_entries GROUP BY state').all()
        .map(row => [String(row.state), Number(row.count)]))
      this.health.imageFeatures = { ...z.record(z.string(), z.unknown()).parse(health), stickerCache }
    } catch (error) { this.health.imageFeatures = { error: error instanceof BotError ? error.code : 'IMAGE_FEATURES_UNAVAILABLE' } }
    const tts = this.config.tts
    if (tts && this.children.get('tts')?.state === 'running') try { this.health.tts = await this.json(`${tts.url}/status`,await this.secret(tts.tokenFile)) }
    catch(error) { this.health.tts = {error:error instanceof BotError ? error.code : 'TTS_UNAVAILABLE'} }
    const laya = this.config.laya
    if (laya && this.children.get('laya')?.state === 'running') try { this.health.laya = await this.json(`${laya.url}/status`,await this.secret(laya.tokenFile)) }
    catch(error) { this.health.laya = {error:error instanceof BotError ? error.code : 'LAYA_UNAVAILABLE'} }
    const asr = this.config.asr
    if (asr && this.children.get('asr')?.state === 'running') try {
      this.health.asr = await this.json(`${asr.url}/status`, await this.secret(asr.tokenFile))
    } catch (error) { this.health.asr = { error: error instanceof BotError ? error.code : 'ASR_UNAVAILABLE' } }
    const config = this.config.vectors
    if (config) try {
      const status = z.object({ version: z.string() }).loose().parse(await this.json(`${config.url}/status`, await this.secret(config.tokenFile)))
      this.health.vectors = status
      if (this.store.getMeta('memory.vector-version', null) !== status.version) this.store.transaction(() => {
        this.store.db.exec(`INSERT INTO memory_index(event,revision,operation,error)
          SELECT id,revision,CASE WHEN status IN ('active','frozen') THEN 'upsert' ELSE 'delete' END,NULL FROM memory_events WHERE 1
          ON CONFLICT(event) DO UPDATE SET revision=excluded.revision,operation=excluded.operation,error=NULL`)
        this.store.setMeta('memory.vector-version', status.version)
      })
    }
    catch (error) { this.health.vectors = { error: error instanceof BotError ? error.code : 'VECTOR_UNAVAILABLE' } }
  }
  /** Sync current revisions through a durable outbox; stale responses cannot delete newer work. */
  async index(events: import('./event-memory.ts').EventMemory): Promise<void> {
    const config = this.config.vectors
    if (!config) return
    for (const row of this.store.db.prepare('SELECT * FROM memory_index LIMIT 32').all()) {
      const id = String(row.event), revision = Number(row.revision)
      try {
        const event = row.operation === 'upsert' ? events.get(id) : null
        await this.json(`${config.url}/index`, await this.secret(config.tokenFile), { id, revision,
          operation: row.operation, text: event ? event.tags.join('；') : '', namespace: event?.namespace ?? '' })
        this.store.db.prepare('DELETE FROM memory_index WHERE event=? AND revision=?').run(id, revision)
      } catch (error) {
        this.store.db.prepare('UPDATE memory_index SET error=? WHERE event=? AND revision=?')
          .run(error instanceof BotError ? error.code : 'VECTOR_INDEX_FAILED', id, revision)
        break
      }
    }
  }
  /** Search only a caller-authorized revision set; the controller validates results again. */
  async search(query: string, candidates: { id: string; revision: number }[], exclude: string[], signal?: AbortSignal) {
    const config = this.config.vectors
    if (!config) throw new BotError('VECTOR_UNCONFIGURED', 'Vector search is not configured')
    const result = await this.json(`${config.url}/search`, await this.secret(config.tokenFile), { query, candidates, exclude }, signal)
    return z.object({ results: z.array(z.object({ id: z.string(), revision: z.number().int() })) }).parse(result).results
  }
  /** Cancel protocol work, then confirm all owned process trees have stopped. */
  async close(): Promise<void> {
    this.pollAbort.abort(); await Promise.allSettled(this.transitions.values())
    if (this.timer) clearInterval(this.timer)
    await Promise.all([this.napcatPolling, this.polling])
    await Promise.all([...this.children].map(([id, child]) => child.stop(id !== 'napcat' ? () => this.shutdownApi(id) : undefined)))
  }
  private async shutdownApi(id: 'vectors' | 'asr' | 'laya' | 'tts' | 'imageFeatures'): Promise<void> {
    const config = this.config[id]
    if (!config) return
    await fetch(`${config.url}/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${await this.secret(config.tokenFile)}` },
      signal: AbortSignal.timeout(2000) })
  }
}
