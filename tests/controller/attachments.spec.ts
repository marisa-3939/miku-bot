import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { Store } from '../../src/store.ts'
import { AttachmentStore } from '../../src/attachments.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'evolve-attachment-test-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const store = new Store(':memory:')
  cleanup.push(() => store.close())
  return { store, files: new AttachmentStore(store, root) }
}

it('keeps file bodies absent from metadata until a paged local read, then reuses extracted text', async () => {
  const { store, files } = await setup()
  const item = await files.put('private-a', '../../pretend.md', 'text/markdown', Buffer.from('secret bodyabcdef'))
  expect(item).not.toHaveProperty('path')
  expect(files.get('private-a', item.id).text).toBeUndefined()
  expect(await files.read('private-a', { files: [{ id: item.id, offset: 7, limit: 4 }] }))
    .toMatchObject([{ text: 'body', more: true, total: 17 }])
  expect(files.get('private-a', item.id).text).toBe('secret bodyabcdef')
  expect(store.calls()).toHaveLength(0)
})

it('rejects a whole tool batch containing another conversation handle before extraction', async () => {
  const { store, files } = await setup()
  const own = await files.put('group-a', 'a.txt', 'text/plain', Buffer.from('own content'))
  const other = await files.put('private-b', 'b.txt', 'text/plain', Buffer.from('other content'))
  store.append({ id: 'own-file', conversation: 'group-a', selfId: '100', sender: '200', name: 'User', time: 0, direction: 'in',
    segments: [{ type: 'file', data: { attachmentId: own.id } }] })
  const tool = files.tool('group-a', () => {})
  expect(() => tool.authorize({ files: [{ id: own.id }, { id: other.id }] })).toThrow('unavailable in this conversation')
  expect(files.get('group-a', own.id).text).toBeUndefined()
  await expect(files.image('group-a', other.id)).rejects.toThrow('unavailable in this conversation')
})

it('returns explicit unsupported and damaged format results without a model request', async () => {
  const { store, files } = await setup()
  const unsupported = await files.put('a', 'sample.exe', 'application/octet-stream', Buffer.from('unsupported'))
  const damaged = await files.put('a', 'sample.docx', 'application/octet-stream', Buffer.from('not a zip'))
  expect(await files.read('a', { files: [{ id: unsupported.id }, { id: damaged.id }] }))
    .toMatchObject([{ status: 'UNSUPPORTED_FORMAT' }, { status: 'PARSE_FAILED' }])
  expect(store.calls()).toHaveLength(0)
})

it('extracts an actual XLSX locally and rejects oversized uploads before persistence', async () => {
  const { store, files } = await setup()
  const book = new ExcelJS.Workbook()
  book.addWorksheet('Data').addRow(['alpha', 42])
  const item = await files.put('a', 'data.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    Buffer.from(await book.xlsx.writeBuffer()))
  expect(await files.read('a', { files: [{ id: item.id }] })).toMatchObject([{ status: 'ok', text: expect.stringContaining('alpha') }])
  store.saveSettings({ ...store.settings(), maxAttachmentBytes: 2 })
  await expect(files.put('a', 'large.txt', 'text/plain', Buffer.from('three'))).rejects.toThrow('configured size')
})
