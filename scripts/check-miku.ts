/** Verify independent imports, documentation links and immutable legacy session bytes. */
import { readdir, readFile } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
const root=resolve(import.meta.dirname,'..')
async function files(path:string):Promise<string[]> {
  const list=await readdir(path,{withFileTypes:true})
  return (await Promise.all(list.filter(entry=>!entry.isSymbolicLink()).map(entry=>entry.isDirectory()?files(join(path,entry.name)):[join(path,entry.name)]))).flat()
}
const failures:string[]=[]
for(const dir of ['src','web','scripts','tests']) for(const file of await files(join(root,dir))) {
  if(!/\.(?:ts|tsx|json)$/.test(file))continue
  const source=await readFile(file,'utf8')
  if(/(?:from\s*|import\s*\(|import\s*)['"][^'"]*(?:@deepseek-ai\/|@cordis\/|\/packages\/|\/vendor\/)/.test(source)) failures.push(`Framework import: ${file}`)
}
const manifest=JSON.parse(await readFile(join(root,'package.json'),'utf8'))
for(const name of Object.keys({...manifest.dependencies,...manifest.devDependencies})) if(/deepseek-ai|cordis/.test(name))failures.push(`Framework dependency: ${name}`)
const docs=[...await files(join(root,'docs/features')),...await files(join(root,'docs/migrations')),...(await files(join(root,'services'))).filter(file=>/README(?:\.zh)?\.md$/.test(file)),join(root,'README.md'),join(root,'README.zh.md'),join(root,'CONTRIBUTING.md'),join(root,'CONTRIBUTING.zh.md'),join(root,'docs/architecture.md'),join(root,'docs/architecture.zh.md')]
for(const file of docs.filter(file=>file.endsWith('.md'))) {
  const source=await readFile(file,'utf8')
  if (/evolve\/controller|docs\/evolve\/|\.agents\//.test(source)) failures.push(`Retired product reference: ${file}`)
  if(!file.endsWith('.zh.md')&&!existsSync(file.replace(/\.md$/,'.zh.md')))failures.push(`Missing Chinese page: ${file}`)
  for(const match of source.matchAll(/\]\(([^)]+)\)/g)) {
    const link=match[1]!.split('#')[0]!
    if(!link||/^[a-z]+:/i.test(link))continue
    if(!existsSync(resolve(dirname(file),decodeURIComponent(link))))failures.push(`Broken link: ${file} -> ${link}`)
  }
}
const legacyPath=join(root,'snapshots/legacy-hashes.json')
const publicPath=join(root,'snapshots/public-hashes.json')
if(existsSync(legacyPath)&&existsSync(publicPath))throw new Error('Conflicting private and public fixture inventories')
const generationPath=existsSync(legacyPath)?legacyPath:publicPath
const generations:unknown=JSON.parse(await readFile(generationPath,'utf8'))
if(!generations||typeof generations!=='object'||Array.isArray(generations))throw new Error('Invalid fixture inventory')
const entries=Object.entries(generations)
const publicNames=new Set(['layered-chat','qq-media','functional-background','semantic-behavior','function-inference','air-reading','person-memory','send-voice'].map(name=>`snapshots/miku-chat/${name}/session.v4.jsonl`))
if(!entries.length||generationPath===publicPath&&entries.length!==8)throw new Error('Incomplete fixture inventory')
for(const [path,hash] of entries) {
  if(!/^snapshots\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.jsonl$/.test(path)||path.split('/').some(part=>part==='.'||part==='..')||typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash))
    throw new Error('Invalid fixture inventory entry')
  if(generationPath===publicPath&&!publicNames.has(path))throw new Error('Unexpected public fixture')
}
for(const [file,expected] of entries) {
  const actual=createHash('sha256').update(await readFile(join(root,file))).digest('hex')
  if(actual!==expected)failures.push(`Historical generation changed: ${file}`)
}
if(failures.length)throw new Error(failures.join('\n'))
console.log(`Independent imports, product links and ${entries.length} immutable generations verified`)
