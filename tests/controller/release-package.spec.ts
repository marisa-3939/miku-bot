/** Publication archives admit only the reviewed committed inputs and exact build inventory. */
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, relative, isAbsolute } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import JSZip from 'jszip'
import { copyDeliverySources, verifyReleaseSource } from '../../scripts/delivery-miku.ts'
import { createReleaseArchive, extractReleaseArchive, verifyReleaseArchive } from '../../scripts/release-archive-miku.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    const child = relative(tmpdir(), root)
    if (isAbsolute(child) || !child.startsWith('miku-release-test-') || child.includes('..'))
      throw new Error('Invalid release test cleanup')
    await rm(root, { recursive: true, force: true })
  }
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'miku-release-test-'))
  roots.push(root)
  const files: Record<string, string> = {
    'main.mjs': 'export const fixture = true\n',
    'configure.mjs': 'export const configureFixture = true\n',
    'console/dashboard.js': 'console.log("synthetic fixture")\n',
    'package.json': '{"name":"release-fixture","version":"1.1.0"}\n',
    'pnpm-lock.yaml': 'lockfileVersion: "9.0"\n',
  }
  const sha256 = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
  const resources = Object.keys(files).sort().map(path => ({
    path, bytes: Buffer.byteLength(files[path]!), sha256: sha256(files[path]!),
  }))
  const lockHash = sha256(files['pnpm-lock.yaml']!)
  const manifest = { version: '1.1.0', commit: 'a'.repeat(40), resources, lockHash,
    runtimeVersion: sha256(JSON.stringify({ resources, lockHash })) }
  files['manifest.json'] = JSON.stringify(manifest)
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), contents)
  }
  return { root, paths: Object.keys(files).sort(), manifest }
}
it('creates identical ZIP bytes and extracts only the verified manifest resources', async () => {
  const fixtureData = await fixture()
  const bytes = await createReleaseArchive(fixtureData.root, fixtureData.paths)
  expect(bytes).toEqual(await createReleaseArchive(fixtureData.root, fixtureData.paths))
  const target = join(fixtureData.root, 'extracted')
  const manifest = await extractReleaseArchive(bytes, target, fixtureData.paths)
  expect(manifest).toEqual(fixtureData.manifest)
  expect(await readFile(join(target, 'main.mjs'), 'utf8')).toContain('fixture')
})
it('rejects an extra local file even when the installed manifest still verifies', async () => {
  const fixtureData = await fixture()
  await writeFile(join(fixtureData.root, 'private.txt'), 'synthetic-private-fixture')
  await expect(createReleaseArchive(fixtureData.root, fixtureData.paths)).rejects.toThrow('inventory')
})
it('rejects ZIP additions, escaped names and Unix symlinks before extraction', async () => {
  const fixtureData = await fixture()
  const original = await createReleaseArchive(fixtureData.root, fixtureData.paths)
  for (const entry of [
    { name: 'private.txt', permissions: 0o100644 },
    { name: '../escape.txt', permissions: 0o100644 },
    { name: 'linked.txt', permissions: 0o120777 },
  ]) {
    const zip = await JSZip.loadAsync(original)
    zip.file(entry.name, 'synthetic-fixture', { createFolders: false, unixPermissions: entry.permissions })
    const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE', platform: 'UNIX' })
    await expect(verifyReleaseArchive(bytes, fixtureData.paths)).rejects.toThrow()
  }
})
it('rejects duplicate central-directory names before JSZip can overwrite them', async () => {
  const fixtureData = await fixture()
  const zip = await JSZip.loadAsync(await createReleaseArchive(fixtureData.root, fixtureData.paths))
  zip.file('copy.mjs', 'synthetic fixture', { createFolders: false })
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE', platform: 'UNIX' })
  const tampered = Buffer.from(bytes.toString('latin1').replaceAll('copy.mjs', 'main.mjs'), 'latin1')
  await expect(verifyReleaseArchive(tampered, fixtureData.paths)).rejects.toThrow('inventory')
})
it('copies committed service bytes and excludes untracked and modified service data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'miku-release-test-'))
  roots.push(root)
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git(['init', '--quiet'])
  await mkdir(join(root, 'services'))
  await writeFile(join(root, 'services/public.py'), '# synthetic committed fixture\n')
  git(['add', 'services/public.py'])
  git(['-c', 'user.name=Release Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Synthetic fixture'])
  await writeFile(join(root, 'services/public.py'), '# synthetic local change\n')
  await writeFile(join(root, 'services/private.txt'), 'synthetic untracked fixture')
  const output = join(root, 'output')
  await copyDeliverySources(root, output)
  expect(await readFile(join(output, 'services/public.py'), 'utf8')).toBe('# synthetic committed fixture\n')
  await expect(readFile(join(output, 'services/private.txt'))).rejects.toThrow()
})

it('binds release packaging to the clean source HEAD and version while excluding unrelated untracked files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'miku-release-test-'))
  roots.push(root)
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim()
  git(['init', '--quiet'])
  await writeFile(join(root, 'package.json'), '{"name":"release-fixture","version":"1.2.0"}\n')
  git(['add', 'package.json'])
  git(['-c', 'user.name=Release Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Synthetic fixture'])
  const manifest = { version: '1.2.0', commit: git(['rev-parse', 'HEAD']) }
  await writeFile(join(root, 'untracked.txt'), 'synthetic local fixture')
  await expect(verifyReleaseSource(root, manifest)).resolves.toBeUndefined()
  await expect(verifyReleaseSource(root, { ...manifest, commit: 'f'.repeat(40) })).rejects.toThrow('source commit')
  await expect(verifyReleaseSource(root, { ...manifest, version: '1.1.0' })).rejects.toThrow('source version')
  await writeFile(join(root, 'package.json'), '{"name":"release-fixture","version":"1.3.0"}\n')
  await expect(verifyReleaseSource(root, manifest)).rejects.toThrow('uncommitted tracked changes')
})
