import { afterEach, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { execFileSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chatInferenceSchema } from '../../src/inference-config.ts'
import { exportStableSource, isStableSourcePath, syntheticPublicFixtures } from '../../scripts/export-stable-miku.ts'
import { inspectPublicText, scanPublicDirectory, isOutsidePublicTree } from '../../scripts/scan-public-miku.ts'

const temporary:string[]=[]
const replayTemporary:string[]=[]
afterEach(async()=>{
  for(const directory of replayTemporary.splice(0)){
    const generated=resolve(import.meta.dirname,'../../.generated'),absolute=resolve(directory),child=relative(generated,absolute)
    if(isAbsolute(child)||!child.startsWith('miku-public-replay-')||child.split(/[\\/]/).some(part=>part==='..')||(await lstat(absolute)).isSymbolicLink())throw new Error('Unsafe public replay cleanup')
    await rm(absolute,{recursive:true,force:true})
  }
  for(const directory of temporary.splice(0)) {
    const absolute=resolve(directory),child=relative(resolve(tmpdir()),absolute)
    if(isAbsolute(child)||!child.startsWith('miku-stable-test-')||child.split(/[\\/]/).some(part=>part==='..')||(await lstat(absolute)).isSymbolicLink())
      throw new Error('Unsafe fixture cleanup')
    await rm(absolute,{recursive:true,force:true})
  }
})
const git=(root:string,args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true})
async function repository(version='1.2.0') {
  const root=await mkdtemp(join(tmpdir(),'miku-stable-test-'));temporary.push(root)
  const source=join(root,'source');await mkdir(source)
  git(source,['init','-b','main']);git(source,['config','user.name','Synthetic Test']);git(source,['config','user.email','synthetic@example.invalid'])
  await mkdir(join(source,'src'));await writeFile(join(source,'src/main.ts'),'export const baseline = 1\n')
  await mkdir(join(source,'snapshots'));await writeFile(join(source,'snapshots/private.jsonl'),'private synthetic sentinel\n')
  await writeFile(join(source,'package.json'),JSON.stringify({name:'synthetic',version:'1.0.0'}))
  git(source,['add','.']);git(source,['-c','core.hooksPath=','commit','-m','Synthetic baseline'])
  const baseline=git(source,['rev-parse','HEAD']).trim()
  await writeFile(join(source,'package.json'),JSON.stringify({name:'synthetic',version}))
  git(source,['add','.']);git(source,['-c','core.hooksPath=','commit','-m','Synthetic release tooling'])
  return {root,source,baseline,tooling:git(source,['rev-parse','HEAD']).trim()}
}
it.each(['1.1.0','1.2.0'])('exports the committed baseline and independent synthetic root for stable version %s',async version=>{
  const fixture=await repository(version),target=join(fixture.root,'stable')
  await writeFile(join(fixture.source,'src/main.ts'),'dirty source must never ship\n')
  const result=await exportStableSource(fixture.source,target,fixture.baseline,fixture.tooling)
  expect(await readFile(join(target,'src/main.ts'),'utf8')).toBe('export const baseline = 1\n')
  expect(git(target,['rev-list','--count','--all']).trim()).toBe('1')
  expect(git(target,['remote']).trim()).toBe('')
  expect(JSON.parse(await readFile(join(target,'package.json'),'utf8')).version).toBe(version)
  expect(git(target,['log','-1','--format=%s']).trim()).toBe(`Release Miku Bot ${version} stable source`)
  await expect(readFile(join(target,'snapshots/private.jsonl'))).rejects.toThrow()
  expect(await readFile(join(fixture.source,'snapshots/private.jsonl'),'utf8')).toBe('private synthetic sentinel\n')
  const publicHashes=JSON.parse(await readFile(join(target,'snapshots/public-hashes.json'),'utf8')) as Record<string,string>
  expect(Object.keys(publicHashes)).toHaveLength(8)
  expect(result.overlayPaths).toEqual(['package.json'])
  expect(isStableSourcePath('docs/persistence-changes/old.md')).toBe(false)
  expect(isStableSourcePath('.env')).toBe(false)
  expect(isStableSourcePath('start-controller.cmd')).toBe(true)
  expect(isStableSourcePath('启动Bot.cmd')).toBe(true)
},15000)
it.each(['1.2.0-rc.1','01.2.0','1.2','release-current'])('rejects an invalid stable version %s before creating the output',async version=>{
  const fixture=await repository(version),target=join(fixture.root,'stable')
  await expect(exportStableSource(fixture.source,target,fixture.baseline,fixture.tooling)).rejects.toThrow()
  await expect(lstat(target)).rejects.toThrow()
},15000)
it('rejects changed runtime outside the frozen release overlay before creating a candidate',async()=>{
  const fixture=await repository()
  await writeFile(join(fixture.source,'src/main.ts'),'changed runtime\n')
  git(fixture.source,['add','.']);git(fixture.source,['-c','core.hooksPath=','commit','-m','Synthetic runtime divergence'])
  await expect(exportStableSource(fixture.source,join(fixture.root,'stable'),fixture.baseline,'HEAD')).rejects.toThrow('outside release overlay')
})
it('finds a deleted historical credential and current JSONL token without reporting matched values',async()=>{
  const fixture=await repository(),secret='gh'+'p_'+'a'.repeat(36)
  await writeFile(join(fixture.source,'removed.txt'),secret)
  await writeFile(join(fixture.source,'safe.txt'),'shared synthetic content')
  await writeFile(join(fixture.source,'old-secret.key'),'shared synthetic content')
  git(fixture.source,['add','.']);git(fixture.source,['-c','core.hooksPath=','commit','-m','Synthetic historical negative probe'])
  await rm(join(fixture.source,'removed.txt'))
  await rm(join(fixture.source,'old-secret.key'))
  git(fixture.source,['add','.']);git(fixture.source,['-c','core.hooksPath=','commit','-m','Delete synthetic negative probe'])
  execFileSync('git',['hash-object','-w','--stdin'],{cwd:fixture.source,input:secret+'-unreferenced',windowsHide:true})
  await writeFile(join(fixture.source,'extra.jsonl'),JSON.stringify({url:'https://example.invalid/media?'+'access_token='+'invented-probe'})+'\n')
  await writeFile(join(fixture.source,'utf16.txt'),Buffer.from('synthetic query?'+'access_token=encoded-probe','utf16le'))
  await writeFile(join(fixture.source,'encoded.json'),JSON.stringify({attachment:'data:application/octet-stream;base64,'+Buffer.from('synthetic attachment').toString('base64')}))
  const report=await scanPublicDirectory(fixture.source)
  expect(report.findings.some(finding=>finding.rule==='github-credential'&&finding.location==='removed.txt')).toBe(true)
  expect(report.findings.some(finding=>finding.rule==='github-credential'&&finding.location.startsWith('git/unreferenced/'))).toBe(true)
  expect(report.findings.some(finding=>finding.rule==='credential-url'&&finding.location==='extra.jsonl')).toBe(true)
  expect(report.findings.some(finding=>finding.rule==='recording-provenance')).toBe(true)
  expect(report.findings.some(finding=>finding.rule==='unreviewed-binary'&&finding.location==='utf16.txt')).toBe(true)
  expect(report.findings.some(finding=>finding.rule==='encoded-content'&&finding.location==='encoded.json')).toBe(true)
  expect(report.findings.some(finding=>finding.rule==='restricted-file'&&finding.location.endsWith('old-secret.key'))).toBe(true)
  expect(JSON.stringify(report)).not.toContain(secret)
  const sample='https://example.invalid/file?'+'access_token=synthetic-value'
  const first=inspectPublicText(sample,'fixture.txt')
  expect(first).toHaveLength(1)
  expect(inspectPublicText(sample,'fixture.txt',new Set([first[0]!.fingerprint]))[0]!.approved).toBe(true)
  expect(inspectPublicText(sample+'-changed','fixture.txt',new Set([first[0]!.fingerprint]))[0]!.approved).toBe(false)
},15000)
it('creates all eight independent public fixtures and the two voice selection responses',()=>{
  const samples=syntheticPublicFixtures()
  expect(Object.keys(samples)).toHaveLength(8)
  for(const text of Object.values(samples)){
    const records=text.trim().split('\n').map(line=>JSON.parse(line))
    expect(records[0].data.source).toBe('independently-authored')
    expect(records.find(row=>row.type==='evolve/model-request').data.request.model).toBe(chatInferenceSchema.parse({}).chat.model)
  }
  const voice=samples['snapshots/miku-chat/send-voice/session.v4.jsonl']!.trim().split('\n').map(line=>JSON.parse(line))
  expect(voice.filter(row=>row.type==='evolve/model-response')).toHaveLength(2)
})

it('rejects private evidence paths inside the public tree, including misleading dot prefixes',()=>{
  const root=join(tmpdir(),'synthetic-public')
  expect(isOutsidePublicTree(root,join(root,'..private','report.json'))).toBe(false)
  expect(isOutsidePublicTree(root,join(root,'report.json'))).toBe(false)
  expect(isOutsidePublicTree(root,join(root,'..','private','report.json'))).toBe(true)
  if(process.platform==='win32')expect(isOutsidePublicTree('C:/synthetic-public','D:/private/report.json')).toBe(true)
})

it('runs the unchanged eight replay assertions against independently generated public fixtures',async()=>{
  const source=resolve(import.meta.dirname,'../..'),generated=join(source,'.generated')
  await mkdir(generated,{recursive:true})
  if((await lstat(generated)).isSymbolicLink())throw new Error('Linked fixture parent')
  const root=await mkdtemp(join(generated,'miku-public-replay-'));replayTemporary.push(root)
  await cp(join(source,'src'),join(root,'src'),{recursive:true})
  await mkdir(join(root,'tests/controller'),{recursive:true})
  await cp(join(source,'tests/controller/recorded-replay.spec.ts'),join(root,'tests/controller/recorded-replay.spec.ts'))
  await writeFile(join(root,'package.json'),JSON.stringify({type:'module'}))
  for(const [path,text] of Object.entries(syntheticPublicFixtures())){
    await mkdir(resolve(root,path,'..'),{recursive:true})
    await writeFile(join(root,path),text)
  }
  const result=await promisify(execFile)(process.execPath,[join(source,'node_modules/vitest/vitest.mjs'),'run',
    '--root',root,'--config',join(source,'vitest.config.ts'),'--testTimeout=30000'],
    {cwd:source,windowsHide:true,timeout:55000,maxBuffer:1024*1024})
  expect(result.stdout).toMatch(/8 passed/)
},60000)
