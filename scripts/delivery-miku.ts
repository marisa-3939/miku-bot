/** Resolve release inputs from committed Git objects instead of the local service tree. */
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile, readdir, lstat, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const generatedFiles = [
  'main.mjs', 'configure.mjs', 'pdf.worker.mjs', 'console/dashboard.js',
  'console/dashboard.css', 'console/dashboard.html', 'package.json',
  'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
]

export function deliverySources(root: string): { path: string; object: string }[] {
  const tree = execFileSync('git', ['ls-tree', '-r', '-z', 'HEAD', '--', 'services/', 'licenses/', 'src/resources/'],
    { cwd: root, encoding: 'utf8' })
  return tree.split('\0').filter(Boolean).map(record => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(record)
    if (!match) throw new Error('Linked or unsupported release source')
    return { path: match[3]!.replace(/^src\/resources\//,'resources/'), object: match[2]! }
  })
}

export function deliveryPaths(root: string): string[] {
  return [...generatedFiles, ...deliverySources(root).map(file => file.path), 'manifest.json'].sort()
}

/** Bind a release build to the reviewed, clean source commit and product version. */
export async function verifyReleaseSource(root: string, manifest: { commit: string; version: string }): Promise<void> {
  const options = { cwd: root, encoding: 'utf8' as const, stdio: 'pipe' as const, windowsHide: true }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], options).trim()
  if (manifest.commit !== commit) throw new Error('Release build does not match the source commit')
  const changes = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=no'], options)
  if (changes.trim()) throw new Error('Release source has uncommitted tracked changes')
  const metadata: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
    || !('version' in metadata) || metadata.version !== manifest.version)
    throw new Error('Release build does not match the source version')
}

export async function copyDeliverySources(root: string, output: string): Promise<void> {
  for (const file of deliverySources(root)) {
    const target = join(output, file.path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, execFileSync('git', ['cat-file', 'blob', file.object], { cwd: root, maxBuffer: 16 * 1024 * 1024 }))
  }
}

export async function deliveryFiles(directory: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) throw new Error('Linked delivery file')
    if (stat.isDirectory()) files.push(...await deliveryFiles(path, prefix + entry.name + '/'))
    else if (stat.isFile()) files.push(prefix + entry.name)
    else throw new Error('Unsupported delivery file')
  }
  return files.sort()
}

export function verifyDeliveryPaths(actual: readonly string[], expected: readonly string[]): void {
  const safe = (path: string) => /^[A-Za-z0-9_./-]+$/.test(path)
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
  const expectedNames = [...expected].sort()
  const actualNames = [...actual].sort()
  if ([...actualNames, ...expectedNames].some(path => !safe(path))
    || new Set(actualNames.map(path => path.toLowerCase())).size !== actualNames.length
    || new Set(expectedNames.map(path => path.toLowerCase())).size !== expectedNames.length
    || actualNames.length !== expectedNames.length
    || actualNames.some((path, index) => path !== expectedNames[index]))
    throw new Error('Release inventory mismatch')
}
