/** Produce and validate the exact ZIP format delivered to Windows users. */
import JSZip from 'jszip'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildManifestSchema, verifyInstalledBuild } from '../src/build-manifest.ts'
import { deliveryFiles, verifyDeliveryPaths } from './delivery-miku.ts'

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

/** Validate central and local entries before JSZip normalizes names or merges duplicates. */
function archivePaths(bytes: Buffer): string[] {
  const end = bytes.length - 22
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50
    || bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0
    || bytes.readUInt16LE(end + 8) !== bytes.readUInt16LE(end + 10)
    || bytes.readUInt16LE(end + 20) !== 0) throw new Error('Unsupported ZIP structure')
  const count = bytes.readUInt16LE(end + 10)
  const central = bytes.readUInt32LE(end + 16)
  if (central + bytes.readUInt32LE(end + 12) !== end) throw new Error('Invalid ZIP directory')
  let cursor = central
  const names: string[] = []
  const ranges: { start: number; end: number }[] = []
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50)
      throw new Error('Invalid ZIP entry')
    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const size = bytes.readUInt32LE(cursor + 24)
    const compressed = bytes.readUInt32LE(cursor + 20)
    const nameLength = bytes.readUInt16LE(cursor + 28)
    const extraLength = bytes.readUInt16LE(cursor + 30)
    const commentLength = bytes.readUInt16LE(cursor + 32)
    const attributes = bytes.readUInt32LE(cursor + 38)
    const fileType = (attributes >>> 16) & 0xf000
    const local = bytes.readUInt32LE(cursor + 42)
    if ((flags & ~0x800) !== 0 || method !== 0 || compressed !== size
      || extraLength !== 0 || commentLength !== 0 || bytes.readUInt16LE(cursor + 34) !== 0
      || (fileType !== 0 && fileType !== 0x8000) || (attributes & 0x10) !== 0
      || cursor + 46 + nameLength > end || local + 30 > central)
      throw new Error('Unsupported ZIP entry')
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength)
    const name = nameBytes.toString('utf8')
    verifyDeliveryPaths([name], [name])
    if (bytes.readUInt32LE(local) !== 0x04034b50
      || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method
      || bytes.readUInt32LE(local + 14) !== bytes.readUInt32LE(cursor + 16)
      || bytes.readUInt32LE(local + 18) !== compressed || bytes.readUInt32LE(local + 22) !== size
      || bytes.readUInt16LE(local + 26) !== nameLength || bytes.readUInt16LE(local + 28) !== 0
      || !bytes.subarray(local + 30, local + 30 + nameLength).equals(nameBytes))
      throw new Error('ZIP local entry mismatch')
    const dataEnd = local + 30 + nameLength + compressed
    if (dataEnd > central) throw new Error('Invalid ZIP data range')
    ranges.push({ start: local, end: dataEnd })
    names.push(name)
    cursor += 46 + nameLength
  }
  if (cursor !== end) throw new Error('Unexpected ZIP directory bytes')
  let offset = 0
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    if (range.start !== offset) throw new Error('Unexpected ZIP data bytes')
    offset = range.end
  }
  if (offset !== central) throw new Error('Unexpected ZIP data bytes')
  return names
}

/** Check inventory, resource hashes and provenance without extracting untrusted content. */
export async function verifyReleaseArchive(bytes: Buffer, expectedPaths: readonly string[]) {
  const names = archivePaths(bytes)
  verifyDeliveryPaths(names, expectedPaths)
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true, createFolders: false })
  let metadata: unknown
  let packageMetadata: unknown
  try {
    metadata = JSON.parse(await zip.file('manifest.json')!.async('string'))
    packageMetadata = JSON.parse(await zip.file('package.json')!.async('string'))
  } catch { throw new Error('Invalid release metadata') }
  const manifest = buildManifestSchema.parse(metadata)
  verifyDeliveryPaths(manifest.resources.map(resource => resource.path),
    expectedPaths.filter(path => path !== 'manifest.json'))
  for (const resource of manifest.resources) {
    const contents = await zip.file(resource.path)!.async('nodebuffer')
    if (contents.length !== resource.bytes || sha256(contents) !== resource.sha256)
      throw new Error('Release resource hash mismatch')
  }
  const lockHash = sha256(await zip.file('pnpm-lock.yaml')!.async('nodebuffer'))
  if (lockHash !== manifest.lockHash
    || sha256(JSON.stringify({ resources: manifest.resources, lockHash })) !== manifest.runtimeVersion)
    throw new Error('Release build fingerprint mismatch')
  if (!packageMetadata || typeof packageMetadata !== 'object'
    || !('version' in packageMetadata) || packageMetadata.version !== manifest.version) throw new Error('Release version mismatch')
  return { zip, manifest }
}

export async function createReleaseArchive(directory: string, expectedPaths: readonly string[]): Promise<Buffer> {
  verifyDeliveryPaths(await deliveryFiles(directory), expectedPaths)
  await verifyInstalledBuild(directory)
  const zip = new JSZip()
  for (const path of [...expectedPaths].sort()) {
    zip.file(path, await readFile(join(directory, path)), {
      date: new Date('1980-01-01T00:00:00Z'), createFolders: false, unixPermissions: 0o100644,
    })
  }
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE', platform: 'UNIX' })
  await verifyReleaseArchive(bytes, expectedPaths)
  return bytes
}

export async function extractReleaseArchive(bytes: Buffer, directory: string, expectedPaths: readonly string[]) {
  const { zip, manifest } = await verifyReleaseArchive(bytes, expectedPaths)
  await mkdir(directory)
  for (const path of [...expectedPaths].sort()) {
    const target = join(directory, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, await zip.file(path)!.async('nodebuffer'), { flag: 'wx' })
  }
  await verifyInstalledBuild(directory)
  return manifest
}
