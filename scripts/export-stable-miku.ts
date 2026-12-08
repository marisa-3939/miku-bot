/** Export one reviewed runtime baseline into an independent stable-source repository. */
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile, lstat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve, join, relative, isAbsolute, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const rootFiles = new Set(['.gitattributes', '.gitignore', 'AGENTS.md', 'CHANGELOG.md', 'CONTRIBUTING.md',
  'CONTRIBUTING.zh.md', 'LICENSE', 'README.md', 'README.zh.md', 'THIRD_PARTY_NOTICES.md', 'package.json',
  'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'start-controller.cmd', '启动Bot.cmd', 'tsconfig.json', 'tsconfig.web.json', 'vitest.config.ts', 'vitest.web.config.ts'])
const sourcePrefixes = ['src/', 'web/', 'services/', 'licenses/', 'tests/', 'scripts/', '.githooks/', 'docs/features/', 'docs/migrations/']
const overlayRoots = new Set(['package.json', 'pnpm-lock.yaml', 'CHANGELOG.md', 'README.md', 'README.zh.md',
  'CONTRIBUTING.md', 'CONTRIBUTING.zh.md', 'THIRD_PARTY_NOTICES.md', '.github/workflows/miku-chat.yml'])
const overlayScripts = new Set(['scripts/build-miku.ts', 'scripts/install-smoke-miku.ts', 'scripts/configure-miku.ts',
  'scripts/check-miku.ts', 'scripts/export-stable-miku.ts', 'scripts/scan-public-miku.ts', 'scripts/delivery-miku.ts',
  'scripts/release-archive-miku.ts', 'scripts/package-miku.ts'])
const sampleNames = ['layered-chat', 'qq-media', 'functional-background', 'semantic-behavior', 'function-inference',
  'air-reading', 'person-memory', 'send-voice'] as const
const refSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
const releaseManifestSchema = z.object({
  version: z.string().max(64).regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/),
})
interface TreeEntry { mode: string; oid: string; path: string }
const git = (root: string, args: string[], input?: string) => execFileSync('git', args,
  { cwd: root, ...(input === undefined ? {} : {input}), maxBuffer: 64 * 1024 * 1024, windowsHide: true })

/** Select the portable application, its tests and current product documentation. */
export function isStableSourcePath(path: string): boolean {
  return rootFiles.has(path) || sourcePrefixes.some(prefix => path.startsWith(prefix)) || path === '.github/workflows/miku-chat.yml' ||
    path === 'docs/architecture.md' || path === 'docs/architecture.zh.md'
}
/** Limit additions over the frozen application baseline to reviewed release support. */
export function isReleaseOverlayPath(path: string): boolean {
  return overlayRoots.has(path) || path === 'src/build-manifest.ts' || path === 'services/laya/test_laya_server.py' || overlayScripts.has(path) || path.startsWith('docs/features/stable-release.') ||
    /^tests\/controller\/(?:release-[^/]+|stable-export|public-scan)\.spec\.ts$/.test(path)
}
function readTree(root: string, ref: string): TreeEntry[] {
  refSchema.parse(ref)
  return git(root, ['ls-tree', '-rz', '--full-tree', ref]).toString('utf8').split('\0').filter(Boolean).map(line => {
    const match = /^(\d+) blob ([a-f0-9]{40})\t(.+)$/.exec(line)
    if (!match || !match[1] || !match[2] || !match[3]) throw new Error('Unsupported Git tree entry')
    const path = match[3]
    if (/[\r\n\\]/.test(path) || path.split('/').some(part => part === '..' || part === '.' || !part)) throw new Error('Unsafe source path')
    return {mode:match[1], oid:match[2], path}
  })
}
const checksum = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** New synthetic fixtures contain only declared example text and locally invented identifiers. */
export function syntheticPublicFixtures(): Record<string, string> {
  const fixtures: Record<string, string> = {}
  for (const name of sampleNames) {
    const messages: unknown[] = [{role:'system', content:'Synthetic public replay. All participants and data are invented.'},
      {role:'user', content:`Synthetic ${name} scenario.`}]
    if (name === 'layered-chat') messages.splice(1, 0, {role:'assistant',content:'Synthetic summary from the previous window.'})
    if (name === 'qq-media') messages.push({role:'user',content:[{type:'text',text:'Inspect this invented image.'},
      {type:'image_url',image_url:{url:'data:image/png;base64,iVBORw0KGgo='}}]})
    if (name === 'person-memory') messages.push({role:'system',content:'Synthetic participant prefers short replies.'})
    const request = {model:'m365/Claude_Sonnet', messages, stream:false}
    const response = (suffix: string, content: string | null, toolCalls?: unknown[]) => ({id:`synthetic-${name}-${suffix}`,created:1,
      model:'m365/Claude_Sonnet',choices:[{index:0,finish_reason:toolCalls?'tool_calls':'stop',
        message:{role:'assistant',content,...(toolCalls?{tool_calls:toolCalls}:{})}}]})
    const rows: unknown[] = [{type:'public/synthetic-provenance',data:{version:1,source:'independently-authored',scenario:name}},
      {type:'evolve/model-request',data:{request}}]
    if (name === 'send-voice') {
      rows.push({type:'evolve/model-response',data:{response:response('select',JSON.stringify({is_main_text:false,tools:['send_voice']}))}},
        {type:'evolve/model-request',data:{request:{...request,tools:[{type:'function',function:{name:'send_voice',parameters:{type:'object'}}}]}}},
        {type:'evolve/model-response',data:{response:response('voice',null,[{id:'synthetic-voice-call',type:'function',
          function:{name:'send_voice',arguments:JSON.stringify({text:'こんにちは、今日もよろしくね。'})}}])}})
    } else rows.push({type:'evolve/model-response',data:{response:response('reply',`Synthetic ${name} reply.`)}})
    fixtures[`snapshots/miku-chat/${name}/session.v4.jsonl`] = rows.map(row => JSON.stringify(row)).join('\n')+'\n'
  }
  return fixtures
}

/** Create a new destination only, preserving the development repository and its immutable recordings. */
export async function exportStableSource(source: string, target: string, baselineRef: string, toolingRef: string): Promise<{
  sourceCommit: string; toolingCommit: string; publicCommit: string; files: number; overlayPaths: string[]
}> {
  source = resolve(source)
  if (!isAbsolute(target)) throw new Error('Export requires a new absolute destination')
  target = resolve(target)
  const child = relative(source,target)
  if (!child || !isAbsolute(child) && child.split(/[\\/]/)[0] !== '..') throw new Error('Export outside the source repository')
  if (existsSync(target)) throw new Error('Export destination must not exist')
  const sourceCommit = git(source,['rev-parse','--verify',`${refSchema.parse(baselineRef)}^{commit}`]).toString().trim()
  const toolingCommit = git(source,['rev-parse','--verify',`${refSchema.parse(toolingRef)}^{commit}`]).toString().trim()
  const manifest = releaseManifestSchema.parse(JSON.parse(git(source,['show',`${toolingCommit}:package.json`]).toString('utf8')))
  const baseline = readTree(source,sourceCommit), tooling = readTree(source,toolingCommit)
  const selected = new Map(baseline.filter(entry => isStableSourcePath(entry.path)).map(entry => [entry.path,entry]))
  const before = new Map(baseline.map(entry => [entry.path,entry]))
  const after = new Map(tooling.map(entry => [entry.path,entry]))
  const overlayPaths: string[] = []
  for (const path of new Set([...before.keys(),...after.keys()])) {
    if (before.get(path)?.oid === after.get(path)?.oid && before.get(path)?.mode === after.get(path)?.mode) continue
    if (!isReleaseOverlayPath(path)) throw new Error(`Runtime baseline changed outside release overlay: ${path}`)
    const entry = after.get(path)
    if (entry && isStableSourcePath(path)) selected.set(path,entry)
    else selected.delete(path)
    overlayPaths.push(path)
  }
  for (const entry of selected.values()) if (!['100644','100755'].includes(entry.mode)) throw new Error('Linked source cannot enter a release')
  await mkdir(target,{recursive:false})
  for (const entry of [...selected.values()].sort((a,b)=>a.path.localeCompare(b.path))) {
    const destination = join(target,entry.path)
    await mkdir(dirname(destination),{recursive:true})
    await writeFile(destination,git(source,['cat-file','blob',entry.oid]),{flag:'wx'})
  }
  const manifestPath = join(target,'package.json')
  if (!(await lstat(manifestPath)).isFile()) throw new Error('Missing release package manifest')
  const fixtures = syntheticPublicFixtures(), hashes: Record<string,string> = {}
  for (const [path,text] of Object.entries(fixtures)) {
    await mkdir(dirname(join(target,path)),{recursive:true})
    await writeFile(join(target,path),text,{flag:'wx'})
    hashes[path] = checksum(Buffer.from(text))
  }
  await writeFile(join(target,'snapshots/public-hashes.json'),JSON.stringify(hashes,null,2)+'\n',{flag:'wx'})
  git(target,['init','-b','main'])
  git(target,['config','user.name','Miku Bot Release'])
  git(target,['config','user.email','release@localhost'])
  git(target,['config','core.autocrlf','false'])
  git(target,['add','--all'])
  const executable = [...selected.values()].filter(entry => entry.mode === '100755').map(entry => entry.path)
  if (executable.length) git(target,['update-index','--chmod=+x','--',...executable])
  execFileSync('git',['-c','core.hooksPath=','-c','commit.gpgsign=false','commit','-m',`Release Miku Bot ${manifest.version} stable source`],{
    cwd:target,windowsHide:true,env:{...process.env,GIT_AUTHOR_NAME:'Miku Bot Release',GIT_AUTHOR_EMAIL:'release@localhost',
      GIT_COMMITTER_NAME:'Miku Bot Release',GIT_COMMITTER_EMAIL:'release@localhost'}})
  if(git(target,['rev-list','--count','--all']).toString().trim()!=='1'||git(target,['remote']).toString().trim())
    throw new Error('Stable repository must have exactly one independent root and no remotes')
  const publicCommit = git(target,['rev-parse','HEAD']).toString().trim()
  return {sourceCommit,toolingCommit,publicCommit,files:selected.size+Object.keys(fixtures).length+1,overlayPaths:overlayPaths.sort()}
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [target,sourceFlag,sourceRef,toolFlag,toolingRef] = process.argv.slice(2)
  if (!target || sourceFlag !== '--source-ref' || !sourceRef || toolFlag !== '--tooling-ref' || !toolingRef || process.argv.length !== 7)
    throw new Error('Usage: export-stable-miku <new-absolute-target> --source-ref <baseline> --tooling-ref <reviewed-commit>')
  const result = await exportStableSource(resolve(import.meta.dirname,'..'),target,sourceRef,toolingRef)
  console.log(JSON.stringify(result))
}
