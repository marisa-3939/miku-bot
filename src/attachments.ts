/** Conversation-scoped immutable files and bounded, local, on-demand extraction. */
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile, readFile, open, lstat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import mammoth from 'mammoth'
import ExcelJS from 'exceljs'
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Store, QQMessage } from './store.ts'
import type { ControlledTool } from './tool-batches.ts'

/** Conversation-scoped attachment byte reader used by retained context projections. */
export interface ContextFileReader {
  /** Read bounded bytes from a current attachment.
   * @param conversation - Owning conversation.
   * @param id - Controller-issued attachment identity.
   * @param limit - Remaining byte allowance.
   * @param authorize - Current Chat authorization callback.
   * @returns Complete bytes or a size marker.
   */
  contextFile(conversation: string, id: string, limit: number, authorize: () => void): Promise<{
    name: string; bytes: number; status: 'available' | 'too_large'; base64?: string
  }>
}

/** Only this opaque handle, never a local filesystem path, is model-visible. */
export interface AttachmentRef {
  id: string
  conversation: string
  name: string
  mime: string
  bytes: number
}
/** Model JSON admits bounded batches and explicit page offsets. */
export const readFilesSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            id: z.string(),
            offset: z.number().int().min(0).default(0),
            limit: z.number().int().min(1).max(12000).default(6000),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict()
/** Persist uploads without exposing filesystem names to model invocations. */
export class AttachmentStore implements ContextFileReader {
  constructor(
    private store: Store,
    private root: string,
  ) {}
  /** Store authenticated transport bytes; reject oversize files before persistence.
   * @param conversation - Owner of the upload.
   * @param name - Display filename.
   * @param mime - MIME metadata.
   * @param bytes - Complete attachment bytes.
   * @returns An opaque attachment reference.
   */
  async put(conversation: string, name: string, mime: string, bytes: Buffer): Promise<AttachmentRef> {
    if (bytes.length > this.store.settings().maxAttachmentBytes)
      throw new BotError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds configured size')
    const id = randomUUID(), path = join(this.root, id)
    if (this.store.db.prepare("SELECT id FROM companion_conversations WHERE id=? AND kind='debug'").get(conversation))
      this.store.db.prepare('INSERT INTO conversation_files VALUES(?,?,?,0)').run(path, this.root, conversation)
    await mkdir(this.root, { recursive: true })
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
    this.store.db
      .prepare('INSERT INTO attachments(id,conversation,path,name,mime,bytes) VALUES(?,?,?,?,?,?)')
      .run(id, conversation, path, name, mime, bytes.length)
    return { id, conversation, name, mime, bytes: bytes.length }
  }
  /** Resolve metadata after checking the caller's conversation.
   * @param conversation - Requested owner.
   * @param id - Opaque attachment identity.
   * @returns The authorized saved metadata and private path.
   */
  get(conversation: string, id: string): AttachmentRef & { path: string; text?: string } {
    const row = this.store.db.prepare('SELECT * FROM attachments WHERE id=? AND conversation=?').get(id, conversation)
    if (!row) throw new BotError('ATTACHMENT_DENIED', 'Attachment is unavailable in this conversation')
    return {
      id,
      conversation,
      name: String(row.name),
      mime: String(row.mime),
      bytes: Number(row.bytes),
      path: String(row.path),
      ...(row.text === null ? {} : { text: String(row.text) }),
    }
  }
  /** Supply complete bounded bytes only while a file remains visible in its owning QQ window.
   * @param conversation - Requested conversation owner.
   * @param id - Controller-issued attachment reference.
   * @param limit - Remaining validated byte allowance, including zero.
   * @param authorize - Current chat and selected-version authorization.
   * @returns Complete bytes or a size marker; no text extraction or model call occurs.
   */
  async contextFile(conversation: string, id: string, limit: number, authorize: () => void) {
    const visible = () => {
      authorize()
      if (!this.store.visibleContext(conversation).some(message => message.segments.some(segment =>
        segment.type === 'file' && segment.data.attachmentId === id)))
        throw new BotError('ATTACHMENT_DENIED', 'File is outside the current QQ window')
    }
    visible()
    const item = this.get(conversation, id)
    try {
      const before = await lstat(item.path)
      if (!before.isFile() || before.isSymbolicLink() || before.size !== item.bytes)
        throw new BotError('ATTACHMENT_CHANGED', 'Stored file no longer matches its metadata')
      const metadata = { name: item.name, bytes: item.bytes }
      if (item.bytes > limit) { visible(); return { ...metadata, status: 'too_large' as const } }
      const handle = await open(item.path, 'r')
      try {
        const actual = await handle.stat()
        if (!actual.isFile() || actual.ino !== before.ino || actual.dev !== before.dev || actual.size !== item.bytes)
          throw new BotError('ATTACHMENT_CHANGED', 'Stored file changed before reading')
        const bytes = Buffer.alloc(item.bytes + 1)
        let size = 0
        while (size < bytes.length) {
          const read = await handle.read(bytes, size, bytes.length - size, size)
          if (!read.bytesRead) break
          size += read.bytesRead
        }
        if (size !== item.bytes) throw new BotError('ATTACHMENT_CHANGED', 'Stored file changed while reading')
        visible()
        return { ...metadata, status: 'available' as const, base64: bytes.subarray(0, size).toString('base64') }
      } finally { await handle.close() }
    } catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' &&
        ['ENOENT', 'EACCES', 'EPERM', 'EIO', 'ENOTDIR', 'EMFILE', 'ENFILE'].includes(error.code))
        throw new BotError('ATTACHMENT_UNAVAILABLE', 'Stored file could not be read', { cause: error })
      throw error
    }
  }
  /** Produce a gateway image only for an authorized stored raster image.
   * @param conversation - Requested owner.
   * @param id - Stored image id.
   * @returns Inline data URL of the saved image.
   */
  async image(conversation: string, id: string): Promise<string> {
    const { mime, bytes } = await this.imageBytes(conversation, id)
    return `data:${mime};base64,${bytes.toString('base64')}`
  }
  /** Read stored raster bytes after checking their conversation, MIME and saved length.
   * @param conversation - Requested attachment owner.
   * @param id - Opaque stored attachment identity.
   * @returns Authorized raster bytes and MIME; no file text is parsed.
   */
  async imageBytes(conversation: string, id: string): Promise<{ mime: string; bytes: Buffer }> {
    const item = this.get(conversation, id)
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(item.mime))
      throw new BotError('IMAGE_FORMAT', 'Unsupported raster MIME')
    const bytes = await readFile(item.path)
    if (bytes.length !== item.bytes || bytes.length > this.store.settings().maxAttachmentBytes)
      throw new BotError('ATTACHMENT_CHANGED', 'Stored image size no longer matches its metadata')
    return { mime: item.mime, bytes }
  }
  /** Read bounded immutable archive bytes after the caller verifies a retained message reference.
   * @param conversation - Exact attachment owner.
   * @param id - Opaque attachment identity.
   * @returns Filename, MIME and complete saved bytes.
   */
  async storedBytes(conversation: string, id: string): Promise<{ name: string; mime: string; bytes: Buffer }> {
    const item = this.get(conversation, id), stat = await lstat(item.path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== item.bytes || stat.size > this.store.settings().maxAttachmentBytes)
      throw new BotError('ATTACHMENT_CHANGED', 'Stored file no longer matches its metadata')
    const bytes = await readFile(item.path)
    if (bytes.length !== item.bytes) throw new BotError('ATTACHMENT_CHANGED', 'Stored file size changed')
    return { name: item.name, mime: item.mime, bytes }
  }
  /** Create a conversation-owned tool; preflight checks every file before any member executes.
   * @param conversation - Authenticated QQ conversation owning all handles.
   * @param authorize - Current run authorization, rechecked at admission and execution.
   * @returns Local read-only tool with no model or host command access.
   */
  tool(conversation: string, authorize: () => void, visible?: () => readonly QQMessage[]): ControlledTool {
    return { name: 'read_files', parameters: readFilesSchema, effect: 'read',
      authorize: args => {
        authorize()
        for (const file of readFilesSchema.parse(args).files) {
          this.get(conversation, file.id)
          if (!(visible?.() ?? this.store.visibleContext(conversation)).some(message => message.segments.some(segment =>
            segment.type === 'file' && segment.data.attachmentId === file.id)))
            throw new BotError('ATTACHMENT_DENIED', 'File is outside the admitted reply window')
        }
      },
      execute: async args => {
        authorize()
        return JSON.stringify(await this.read(conversation, args))
      },
    }
  }
  /** Execute local extraction after the model chooses read_files.
   * @param conversation - Attachment authorization scope.
   * @param args - Model JSON, validated independently of the declaration.
   * @returns Bounded text pages or explicit per-file failures; never calls a model.
   */
  async read(conversation: string, args: unknown): Promise<unknown> {
    const input = readFilesSchema.parse(args)
    const results = []
    for (const request of input.files) {
      try {
        const item = this.get(conversation, request.id)
        if (conversation.startsWith('qq:') && !this.store.visibleContext(conversation).some(message => message.segments.some(segment =>
          segment.type === 'file' && segment.data.attachmentId === request.id)))
          throw new BotError('ATTACHMENT_DENIED', 'QQ file contents are admitted only through the bounded message projection')
        const text = item.text ?? (await this.extract(item))
        if (item.text === undefined)
          this.store.db.prepare('UPDATE attachments SET text=? WHERE id=?').run(text, item.id)
        results.push({
          id: item.id,
          name: item.name,
          status: text ? 'ok' : 'no_extractable_text',
          offset: request.offset,
          total: text.length,
          text: text.slice(request.offset, request.offset + request.limit),
          more: request.offset + request.limit < text.length,
        })
      } catch (error) {
        results.push({
          id: request.id,
          status: error instanceof BotError ? error.code : 'PARSE_FAILED',
          message:
            error instanceof BotError ? error.message : 'File could not be parsed; it may be encrypted or damaged',
        })
      }
    }
    return results
  }
  private async extract(item: AttachmentRef & { path: string }): Promise<string> {
    const suffix = extname(item.name).toLowerCase()
    const bytes = await readFile(item.path)
    let text: string
    if (['.txt', '.md', '.markdown', '.csv'].includes(suffix))
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    else if (suffix === '.docx') text = (await mammoth.extractRawText({ buffer: bytes })).value
    else if (suffix === '.xlsx') {
      const book = new ExcelJS.Workbook()
      await book.xlsx.load(Uint8Array.from(bytes).buffer)
      const lines: string[] = []
      book.eachSheet((sheet) => {
        lines.push(`[Sheet: ${sheet.name}]`)
        sheet.eachRow((row) => {
          lines.push(JSON.stringify(row.values))
        })
      })
      text = lines.join('\n')
    } else if (suffix === '.pdf') {
      const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
      const loading = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, enableXfa: false })
      const pdf = await loading.promise
      try {
        const pages: string[] = []
        for (let i = 1; i <= pdf.numPages; i++) {
          const page = await pdf.getPage(i)
          const content = await page.getTextContent()
          pages.push(content.items.map(item => ('str' in item ? item.str : '')).join(' '))
          if (pages.join('\n').length > 2_000_000)
            throw new BotError('EXTRACT_TOO_LARGE', 'Extracted text exceeds 2 million characters')
        }
        text = pages.join('\n')
      } finally {
        await pdf.destroy()
      }
    } else throw new BotError('UNSUPPORTED_FORMAT', 'Only TXT, Markdown, CSV, text PDF, DOCX and XLSX are supported')
    if (text.length > 2_000_000) throw new BotError('EXTRACT_TOO_LARGE', 'Extracted text exceeds 2 million characters')
    return text
  }
}
