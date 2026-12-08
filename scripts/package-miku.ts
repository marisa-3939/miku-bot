/** Package a verified build as a reproducible ZIP and adjacent SHA-256 file. */
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, resolve, join, basename } from 'node:path'
import { buildManifestSchema } from '../src/build-manifest.ts'
import { deliveryPaths, verifyReleaseSource } from './delivery-miku.ts'
import { createReleaseArchive } from './release-archive-miku.ts'

const target = process.argv.slice(2).filter(arg => arg !== '--')[0]
if (!target || !isAbsolute(target) || !target.endsWith('.zip'))
  throw new Error('Usage: package-miku <new-absolute-output.zip>')
const root = resolve(import.meta.dirname, '..')
const manifest = buildManifestSchema.parse(JSON.parse(await readFile(join(root, 'dist/manifest.json'), 'utf8')))
await verifyReleaseSource(root, manifest)
const bytes = await createReleaseArchive(join(root, 'dist'), deliveryPaths(root))
await verifyReleaseSource(root, manifest)
await writeFile(target, bytes, { flag: 'wx' })
await writeFile(target + '.sha256',
  createHash('sha256').update(bytes).digest('hex') + '  ' + basename(target) + '\n', { flag: 'wx' })
console.log('Verified release ZIP and SHA-256 created')
