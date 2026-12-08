/** Bounded NapCat media acquisition never accepts a model-selected URL or filesystem path. */
import { open, realpath, lstat } from 'node:fs/promises'
import { isAbsolute, relative, basename, extname } from 'node:path'
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Segment, Store } from './store.ts'
import type { AttachmentStore } from './attachments.ts'
import type { ManagedServices } from './managed-services.ts'
import type { QqMessage } from './qq-events.ts'
import type { StickerCache } from './stickers.ts'

const textExtensions = new Set(['.txt','.md','.markdown','.csv','.tsv','.json','.jsonl','.log','.yaml','.yml','.toml','.xml',
  '.html','.css','.js','.mjs','.cjs','.ts','.tsx','.jsx','.py','.rs','.go','.java','.c','.h','.cpp','.cs','.sh','.ps1','.sql','.ini'])

/** Decode pure text without guessing a lossy encoding or accepting binary control bytes.
 * @param bytes - Complete downloaded file.
 * @param name - Display filename.
 * @returns Complete bounded text or an explicit oversized marker.
 */
export function qqTextFile(bytes: Buffer, name: string): string {
  let text: string
  try {
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
      : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8'
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch (error) { throw new BotError('QQ_FILE_ENCODING', '文本文件编码不支持', { cause: error }) }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) throw new BotError('QQ_FILE_BINARY', '文件包含二进制内容')
  return Array.from(text).length > 2000 ? `[文本文件：${name}，内容超过 2000 字，无法读取]` : `[文件内容：${name}]\n${text}`
}

/** Downloads are constrained by the administrator's NapCat roots and fixed QQ CDN domains. */
export class QqMedia {
  constructor(private store: Store, private attachments: AttachmentStore, private services: ManagedServices,
    private call: (action: string, params: Record<string, unknown>) => Promise<unknown>, private stickers?: StickerCache) {}
  private async bytes(raw: unknown, signal: AbortSignal): Promise<Buffer> {
    const media = z.object({ file: z.string().optional(), url: z.string().optional(), base64: z.string().optional() }).loose().parse(raw)
    const limit = this.store.settings().maxAttachmentBytes
    if (media.base64) {
      if (media.base64.length > Math.ceil(limit / 3) * 4 + 4) throw new BotError('ATTACHMENT_TOO_LARGE', '媒体过大')
      const result = Buffer.from(media.base64, 'base64')
      if (result.length > limit) throw new BotError('ATTACHMENT_TOO_LARGE', '媒体过大')
      return result
    }
    const source = media.url || media.file
    if (!source) throw new BotError('QQ_MEDIA_UNAVAILABLE', 'NapCat 未返回媒体数据')
    if (isAbsolute(source)) {
      const path = await realpath(source)
      const roots = await this.services.mediaRoots()
      let allowed = false
      for (const root of roots) {
        const child = relative(await realpath(root), path)
        if (child && !isAbsolute(child) && child !== '..' && !child.startsWith(`..\\`) && !child.startsWith('../')) allowed = true
      }
      if (!allowed) throw new BotError('QQ_MEDIA_PATH_DENIED', '媒体路径不在 NapCat 缓存目录内')
      const before = await lstat(path)
      if (!before.isFile() || before.isSymbolicLink() || before.size > limit)
        throw new BotError('ATTACHMENT_TOO_LARGE', '媒体过大或不是文件')
      const handle = await open(path, 'r')
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size !== before.size || info.ino !== before.ino || info.dev !== before.dev)
          throw new BotError('ATTACHMENT_CHANGED', '媒体打开时发生变化')
        const bytes = Buffer.alloc(info.size + 1)
        let size = 0
        while (size < bytes.length) {
          signal.throwIfAborted()
          const read = await handle.read(bytes, size, bytes.length - size, size)
          if (!read.bytesRead) break
          size += read.bytesRead
        }
        if (size !== info.size) throw new BotError('ATTACHMENT_CHANGED', '媒体读取时发生变化')
        return bytes.subarray(0, size)
      } finally { await handle.close() }
    }
    let url = new URL(source)
    for (let redirects = 0; redirects < 4; redirects++) {
      const trustedHost = url.hostname === 'multimedia.nt.qq.com.cn' ||
        ['qq.com','qpic.cn','gtimg.cn'].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))
      if (url.protocol !== 'https:' || url.username || url.password || !trustedHost)
        throw new BotError('QQ_MEDIA_URL_DENIED', '媒体地址不属于 QQ 媒体服务')
      const response = await fetch(url, { signal, redirect: 'manual' })
      if ([301,302,303,307,308].includes(response.status)) {
        await response.body?.cancel(); url = new URL(response.headers.get('location') ?? '', url); continue
      }
      if (!response.ok || !response.body) throw new BotError('QQ_MEDIA_DOWNLOAD', '媒体下载失败')
      if (Number(response.headers.get('content-length')) > limit) { await response.body.cancel(); throw new BotError('ATTACHMENT_TOO_LARGE', '媒体过大') }
      const reader = response.body.getReader(), parts: Buffer[] = []
      let size = 0
      try {
        for (;;) {
          const result = await reader.read()
          if (result.done) break
          size += result.value.length
          if (size > limit) throw new BotError('ATTACHMENT_TOO_LARGE', '媒体过大')
          parts.push(Buffer.from(result.value))
        }
      } finally { await reader.cancel() }
      return Buffer.concat(parts)
    }
    throw new BotError('QQ_MEDIA_REDIRECTS', '媒体重定向次数过多')
  }
  /** Normalize every segment in order; one failed medium does not discard neighboring text.
   * @param conversation - Authorized attachment owner.
   * @param message - Persisted OneBot message.
   * @param signal - Adapter lifetime and per-message timeout.
   * @param checkpoint - Persist completed segment results before processing the next segment.
   * @param saved - Already completed segment results restored after interruption.
   * @returns Safe segments containing handles, text and explicit media states.
   */
  async prepare(conversation: string, message: QqMessage, signal: AbortSignal,
    checkpoint: (segments: Segment[]) => void, saved: Segment[] = []): Promise<Segment[]> {
    const pending = saved.at(-1)?.data.status === 'preparing' ? saved.at(-1) : undefined
    const result = pending ? saved.slice(0, -1) : [...saved]
    const resumeAt = result.length
    for (const segment of message.message.slice(resumeAt)) {
      signal.throwIfAborted()
      let normalized: Segment
      try { normalized = await this.segment(conversation, segment, message, result.length, signal,
        progress => checkpoint([...result, progress]), result.length === resumeAt ? pending : undefined) }
      catch (error) {
        if (signal.aborted) throw error
        const code = error instanceof BotError ? error.code : 'QQ_MEDIA_FAILED'
        normalized = { type: segment.type === 'record' ? 'record' : 'unsupported',
          data: { ...(result.length === resumeAt ? pending?.data : {}), originalType: segment.type, status: 'failed', error: code,
            text: `[${segment.type === 'record' ? '语音无法识别' : '媒体无法读取'}：${code}]` } }
      }
      result.push(normalized); checkpoint(result)
    }
    return result
  }
  private async segment(conversation: string, segment: QqMessage['message'][number], message: QqMessage, position: number, signal: AbortSignal,
    checkpoint: (segment: Segment) => void, pending?: Segment): Promise<Segment> {
    const { type, data } = segment
    if (['text','at','reply'].includes(type)) return { type, data }
    if (type === 'face') {
      const names: Record<string, string> = { '14': '微笑', '66': '爱心', '76': '赞' }
      return { type, data: { id: String(data.id ?? ''), name: String(data.name ?? data.text ?? names[String(data.id)] ?? `未知 QQ 表情 ${data.id ?? ''}`) } }
    }
    if (type === 'poke') return { type, data: { user: message.user_id, target: String(data.qq ?? data.id ?? '') } }
    if (type === 'record') {
      const original = typeof pending?.data.attachmentId === 'string'
        ? this.attachments.get(conversation, pending.data.attachmentId)
        : await this.attachments.put(conversation, `voice-${message.message_id}.audio`, 'application/octet-stream',
          await this.bytes(await this.call('get_file', { file: String(data.file ?? data.file_id ?? '') }), signal))
      checkpoint({ type: 'record', data: { attachmentId: original.id, status: 'preparing' } })
      try {
        const decoded = await this.bytes(await this.call('get_record', { file: String(data.file ?? data.file_id ?? ''), out_format: 'wav' }), signal)
        const transcription = await this.services.transcribe(decoded, `${conversation}:${message.message_id}`, signal)
        return { type: 'record', data: { attachmentId: original.id, status: transcription.text.trim() ? 'ready' : 'empty',
          text: transcription.text, language: transcription.language, model: transcription.model,
          tags: JSON.stringify(transcription.tags) } }
      } catch (error) {
        if (signal.aborted) throw error
        return { type: 'record', data: { attachmentId: original.id, status: 'failed', error: error instanceof BotError ? error.code : 'ASR_FAILED' } }
      }
    }
    if (type === 'image') {
      const savedImage = typeof pending?.data.attachmentId === 'string' ? this.attachments.get(conversation, pending.data.attachmentId) : undefined
      const bytes = savedImage ? (await this.attachments.imageBytes(conversation, savedImage.id)).bytes
        : await this.bytes(await this.call('get_image', { file: String(data.file ?? data.file_id ?? '') }), signal)
      signal.throwIfAborted()
      const { default: sharp } = await import('sharp')
      const decoder = sharp(bytes, { animated: false, limitInputPixels: 40000000 }), info = await decoder.metadata()
      const formats: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
      const mime = formats[info.format ?? '']
      if (!mime) throw new BotError('IMAGE_FORMAT', '不支持的图片格式')
      const original = savedImage ?? await this.attachments.put(conversation, basename(String(data.name ?? `image.${info.format}`)), mime, bytes)
      let preview = typeof pending?.data.previewId === 'string' ? pending.data.previewId : original.id
      if (preview === original.id && (info.format === 'gif' || (info.pages ?? 1) > 1)) {
        const png = await decoder.png().toBuffer()
        preview = (await this.attachments.put(conversation, `${original.name}.png`, 'image/png', png)).id
      }
      const mediaKind = String(data.sub_type) === '1' ? 'sticker' : String(data.sub_type) === '0' ? 'image' : 'unknown'
      const normalized = { type, data: { attachmentId: original.id, previewId: preview, name: original.name, mime,
        bytes: original.bytes, sticker: mediaKind === 'sticker', mediaKind, animated: (info.pages ?? 1) > 1, status: 'ready' } }
      checkpoint({ ...normalized, data: { ...normalized.data, status: 'preparing' } })
      return this.stickers ? this.stickers.prepare(conversation, message.message_id, position, normalized, bytes, signal) : normalized
    }
    if (type === 'file') {
      const name = basename(String(data.name ?? data.file ?? 'file').replaceAll('\\','/'))
      if (!textExtensions.has(extname(name).toLowerCase())) return { type: 'unsupported', data: { originalType: 'file', name, text: `[文件：${name}，此类型暂不处理]` } }
      const resolved = await this.call('get_file', { file_id: String(data.file_id ?? data.file ?? '') })
      const bytes = await this.bytes(resolved, signal)
      const original = await this.attachments.put(conversation, name, 'text/plain', bytes)
      return { type: 'qq_file', data: { attachmentId: original.id, name, bytes: bytes.length, text: qqTextFile(bytes, name) } }
    }
    return { type: 'unsupported', data: { originalType: type, name: String(data.name ?? ''), text: `[${type === 'video' ? '视频' : type === 'forward' ? '合并转发' : type}消息，暂不处理]` } }
  }
}
