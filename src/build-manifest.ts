/** Verify installed delivery files before opening private state. Dependencies are pinned by the lockfile. */
import { createHash } from 'node:crypto'
import { readFile, lstat } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { z } from 'zod'

export const buildManifestSchema = z.object({
  version: z.string(), commit: z.string().regex(/^[a-f0-9]{40}$/),
  runtimeVersion: z.string().regex(/^[a-f0-9]{64}$/), lockHash: z.string().regex(/^[a-f0-9]{64}$/),
  resources: z.array(z.object({path:z.string(),bytes:z.number().int().nonnegative(),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).min(1),
}).strict()

/** Check the complete staged payload, rejecting escaped paths, links and modified bytes.
 * @param directory - Installed directory containing manifest.json and main.mjs.
 * @returns Verified release and source identity for configuration matching.
 */
export async function verifyInstalledBuild(directory: string) {
  const root = resolve(directory)
  const manifest = buildManifestSchema.parse(JSON.parse(await readFile(join(root,'manifest.json'),'utf8')))
  const names = new Set<string>()
  for (const resource of manifest.resources) {
    const file = resolve(root,resource.path), child = relative(root,file)
    if (!child || child.startsWith('..') || isAbsolute(child) || names.has(resource.path)) throw new Error('Invalid delivery path')
    names.add(resource.path)
    const parts = child.split(/[\\/]/)
    for (let index=1; index<=parts.length; index++) {
      const stat = await lstat(join(root,...parts.slice(0,index)))
      if (stat.isSymbolicLink() || index===parts.length && !stat.isFile()) throw new Error('Linked delivery file')
    }
    const bytes = await readFile(file)
    if (bytes.length!==resource.bytes || createHash('sha256').update(bytes).digest('hex')!==resource.sha256)
      throw new Error(`Delivery hash mismatch: ${resource.path}`)
  }
  for (const required of ['main.mjs','package.json','pnpm-lock.yaml','console/dashboard.js'])
    if (!names.has(required)) throw new Error(`Missing delivery entry: ${required}`)
  const lockHash = createHash('sha256').update(await readFile(join(root,'pnpm-lock.yaml'))).digest('hex')
  if (lockHash!==manifest.lockHash || createHash('sha256').update(JSON.stringify({resources:manifest.resources,lockHash})).digest('hex')!==manifest.runtimeVersion)
    throw new Error('Build fingerprint mismatch')
  return manifest
}
