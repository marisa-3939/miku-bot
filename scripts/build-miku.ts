/** Build only the independent controller and browser application from source. */
import { build } from 'esbuild'
import { mkdir, readFile, writeFile, copyFile, lstat, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyDeliverySources, deliveryFiles, deliveryPaths, verifyDeliveryPaths } from './delivery-miku.ts'

const root = resolve(import.meta.dirname, '..'), out = join(root, 'dist')
if (resolve(out) !== resolve(root, 'dist')) throw new Error('Invalid build directory')
const existing = await lstat(out).catch(error => { if (error.code === 'ENOENT') return undefined; throw error })
if (existing?.isSymbolicLink()) throw new Error('Linked build directory')
await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
const server = await build({ entryPoints: [join(root, 'src/main.ts')], outfile: join(out, 'main.mjs'),
  bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24', metafile: true })
const configure = await build({ entryPoints: [join(root, 'scripts/configure-miku.ts')], outfile: join(out, 'configure.mjs'),
  bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24', metafile: true })
const web = await build({ entryPoints: { dashboard: join(root, 'web/dashboard/app.tsx') }, outdir: join(out, 'console'),
  bundle: true, format: 'esm', platform: 'browser', jsx: 'automatic', metafile: true,
  loader: { '.module.css': 'local-css', '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"' } })
const inputs = [...Object.keys(server.metafile.inputs), ...Object.keys(web.metafile.inputs), ...Object.keys(configure.metafile.inputs)]
if (inputs.some(path => /(?:packages\/|vendor\/|@deepseek-ai|cordis)/.test(path.replaceAll('\\', '/'))))
  throw new Error('Independent build imported a retired framework')
await copyFile(join(root, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs'), join(out, 'pdf.worker.mjs'))
await writeFile(join(out, 'console/dashboard.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Miku Bot</title><link rel="stylesheet" href="/dashboard/app.css"></head><body><div id="root"></div><script type="module" src="/dashboard/app.js"></script></body></html>\n')
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
await writeFile(join(out,'package.json'),JSON.stringify({...pkg,scripts:{start:'node main.mjs'}},null,2)+'\n')
for (const name of ['pnpm-lock.yaml','pnpm-workspace.yaml','LICENSE','THIRD_PARTY_NOTICES.md'])
  await copyFile(join(root,name),join(out,name))
await copyDeliverySources(root, out)
verifyDeliveryPaths(await deliveryFiles(out), deliveryPaths(root).filter(path => path !== 'manifest.json'))
const resources = await Promise.all((await deliveryFiles(out)).sort().map(async path=>{
  const bytes=await readFile(join(out,path))
  return {path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
}))
const lockHash = createHash('sha256').update(await readFile(join(root, 'pnpm-lock.yaml'))).digest('hex')
const runtimeVersion = createHash('sha256').update(JSON.stringify({ resources, lockHash })).digest('hex')
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
await writeFile(join(out, 'manifest.json'), JSON.stringify({ version: pkg.version, commit, runtimeVersion, lockHash, resources }, null, 2) + '\n')
console.log(`Built Miku Bot ${pkg.version}: ${inputs.length} inputs, ${resources.length} verified delivery files`)
