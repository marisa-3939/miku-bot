/** Local public-content review with content-free findings and exact reviewed dispositions. */
import { execFileSync } from 'node:child_process'
import { readFile, writeFile, readdir, lstat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve, join, relative, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

export interface PublicFinding { rule:string; location:string; line:number; fingerprint:string; approved:boolean }
interface Inspection { findings:PublicFinding[]; unreadable:string[]; objects:number; files:number }
const approvalSchema = z.array(z.object({fingerprint:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().min(12)}).strict())
const rules = [
  {id:'encoded-content',pattern:/data:[A-Z0-9.+\/-]+;base64,[A-Z0-9+/=]+|["'](?:base64|[A-Z0-9_]+_base64)["']\s*:\s*["'][A-Z0-9+/=]{8,}["']/gi},
  {id:'personal-home-path',pattern:/(?:[A-Z]:[\\/]+Users[\\/]+|\/(?:Users|home)\/)[^\s"'<>/\\]+/gi},
  {id:'email-address',pattern:/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi},
  {id:'credential-url',pattern:/[?&](?:access_token|api_key|apikey|token|signature|sig|rkey|secret|auth|authorization)=[^\s&"'<>`\\]+/gi},
  {id:'credential-literal',pattern:/["']?(?:api[_-]?key|access[_-]?token|password|secret|bearer|authorization)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']/gi},
  {id:'platform-account-number',pattern:/["']?(?:user_id|group_id|self_id|qq|qqNumber)["']?\s*[:=]\s*["']?\d{5,13}/gi},
  {id:'private-key',pattern:/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g},
  {id:'github-credential',pattern:/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g},
  {id:'provider-credential',pattern:/\bsk-[A-Za-z0-9_-]{24,}\b/g},
  {id:'private-network-endpoint',pattern:/https?:\/\/(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|[^\s/"'<>]+\.(?:local|internal|lan))(?=[:/\s"']|$)/gi},
]
const blockedPath = /(?:^|\/)(?:\.env(?:\.[^/]*)?|credentials|runtime|private-validation)(?:\/|$)/i
const blockedExtension = /\.(?:key|sqlite(?:3)?|db|sqlite-wal|sqlite-shm|sqlite3-wal|sqlite3-shm|db-wal|db-shm|safetensors|gguf|onnx|pt|pth|wav|mp3|mp4|zip|7z|tar|gz|rar)$/i
const digest = (value:Uint8Array|string) => createHash('sha256').update(value).digest('hex')
const approvedExampleEmail = /@(?:example\.(?:com|org|net)|[^@]+\.invalid|users\.noreply\.github\.com)$/i

/** Detect values for private adjudication without returning any matched content. */
export function inspectPublicText(text:string,location:string,approvals:ReadonlySet<string>=new Set()):PublicFinding[] {
  const result:PublicFinding[]=[]
  for(const rule of rules) {
    const pattern=new RegExp(rule.pattern.source,rule.pattern.flags)
    for(const match of text.matchAll(pattern)) {
      if(rule.id==='email-address'&&approvedExampleEmail.test(match[0]))continue
      const line=text.slice(0,match.index).split('\n').length
      const fingerprint=digest(`${rule.id}\0${location}\0${line}\0${digest(text)}\0${match[0]}`)
      result.push({rule:rule.id,location,line,fingerprint,approved:approvals.has(fingerprint)})
    }
  }
  return result
}
function scanBlob(bytes:Buffer,location:string,approvals:ReadonlySet<string>):PublicFinding[] {
  const findings:PublicFinding[]=[]
  findings.push(...inspectPublicText(location,'path/'+location,approvals))
  if(blockedExtension.test(location)||blockedPath.test(location)) {
    const fingerprint=digest(`restricted-file\0${location}\0${digest(bytes)}`)
    findings.push({rule:'restricted-file',location,line:0,fingerprint,approved:approvals.has(fingerprint)})
  }
  let text:string
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(text.includes('\0'))throw new Error('NUL-bearing text requires binary review')}catch{
    const fingerprint=digest(`unreviewed-binary\0${location}\0${digest(bytes)}`)
    return [...findings,{rule:'unreviewed-binary',location,line:0,fingerprint,approved:approvals.has(fingerprint)}]
  }
  findings.push(...inspectPublicText(text,location,approvals))
  if(location.endsWith('.jsonl')) {
    try {
      const first=JSON.parse(text.split('\n')[0]??'') as {type?:unknown;data?:{source?:unknown}}
      if(first.type!=='public/synthetic-provenance'||first.data?.source!=='independently-authored')throw new Error('Unverified provenance')
    }catch{
      const fingerprint=digest(`recording-provenance\0${location}\0${digest(bytes)}`)
      findings.push({rule:'recording-provenance',location,line:1,fingerprint,approved:approvals.has(fingerprint)})
    }
  }
  return findings
}
/** Keep private evidence outside the publication tree, including across Windows drive roots. */
export function isOutsidePublicTree(root:string,path:string):boolean {
  const child=relative(resolve(root),resolve(path))
  return !!child&&(isAbsolute(child)||child.split(/[\\/]/)[0]==='..')
}
const runGit=(root:string,args:string[],input?:string)=>execFileSync('git',args,{cwd:root,
  ...(input===undefined?{}:{input}),windowsHide:true,maxBuffer:128*1024*1024})

/** Inspect every local Git object, current files and untracked public additions with explicit coverage. */
export async function scanPublicDirectory(root:string,approvals:ReadonlySet<string>=new Set()):Promise<Inspection> {
  root=resolve(root)
  const inspection:Inspection={findings:[],unreadable:[],objects:0,files:0}
  const gitRoot=existsSync(join(root,'.git'))
  if(gitRoot) {
    const rows=runGit(root,['rev-list','--objects','--all']).toString('utf8').split('\n').filter(Boolean)
    const objects=new Map(rows.map(row=>{const split=row.indexOf(' ');return split<0?[row,'git/metadata']:[row.slice(0,split),row.slice(split+1)]}))
    for(const [oid,path] of objects)inspection.findings.push(...inspectPublicText(path,`git/path/${oid}`,approvals))
    const raw=runGit(root,['cat-file','--batch-all-objects','--batch'])
    const allObjects=new Map<string,{type:string;body:Buffer}>()
    let cursor=0
    while(cursor<raw.length) {
      const end=raw.indexOf(10,cursor)
      if(end<0)throw new Error('Incomplete Git object header')
      const header=raw.subarray(cursor,end).toString('ascii').split(' ')
      const [oid,type,sizeText]=header,size=Number(sizeText)
      if(!oid||!type||!Number.isSafeInteger(size)||size<0||end+size+1>=raw.length)throw new Error('Incomplete Git object body')
      const body=raw.subarray(end+1,end+1+size)
      cursor=end+size+2
      inspection.objects++
      allObjects.set(oid,{type,body})
    }
    const namedBlobs=new Set<string>()
    for(const [treeId,object] of allObjects) {
      if(object.type!=='tree')continue
      let offset=0
      while(offset<object.body.length) {
        const separator=object.body.indexOf(32,offset),end=object.body.indexOf(0,offset)
        if(separator<offset||end<=separator||end+21>object.body.length)throw new Error('Invalid Git tree object')
        const mode=object.body.subarray(offset,separator).toString('ascii')
        const name=new TextDecoder('utf-8',{fatal:true}).decode(object.body.subarray(separator+1,end))
        const childId=object.body.subarray(end+1,end+21).toString('hex')
        offset=end+21
        const known=objects.get(childId)
        const location=known&&known.split('/').at(-1)===name?known:`git/tree/${treeId}/${name}`
        const child=allObjects.get(childId)
        inspection.findings.push(...inspectPublicText(name,`git/path/${treeId}/${name}`,approvals))
        if(mode==='120000'){inspection.unreadable.push(location);continue}
        if(!child){inspection.unreadable.push(location);continue}
        if(child.type==='blob') {
          namedBlobs.add(childId)
          inspection.findings.push(...scanBlob(child.body,location,approvals))
        } else if(blockedPath.test(name)) {
          const fingerprint=digest(`restricted-file\0${location}\0${digest(child.body)}`)
          inspection.findings.push({rule:'restricted-file',location,line:0,fingerprint,approved:approvals.has(fingerprint)})
        }
      }
    }
    for(const [oid,object] of allObjects) {
      if(object.type==='commit'||object.type==='tag'||object.type==='blob'&&!namedBlobs.has(oid))
        inspection.findings.push(...scanBlob(object.body,objects.get(oid)??`git/unreferenced/${oid}`,approvals))
    }
  }
  const ignored=new Set(['.git','node_modules','.pnpm-store','.pytest_cache','__pycache__','.venv','coverage'])
  async function visit(directory:string):Promise<void> {
    for(const entry of await readdir(directory,{withFileTypes:true})) {
      if(ignored.has(entry.name))continue
      const absolute=join(directory,entry.name),location=relative(root,absolute).replaceAll('\\','/')
      const stat=await lstat(absolute)
      if(stat.isSymbolicLink()){inspection.unreadable.push(location);continue}
      if(stat.isDirectory()){await visit(absolute);continue}
      if(!stat.isFile()){inspection.unreadable.push(location);continue}
      inspection.files++
      try{inspection.findings.push(...scanBlob(await readFile(absolute),location,approvals))}catch{inspection.unreadable.push(location)}
    }
  }
  await visit(root)
  const unique=new Map(inspection.findings.map(finding=>[finding.fingerprint,finding]))
  inspection.findings=[...unique.values()].sort((a,b)=>a.location.localeCompare(b.location)||a.line-b.line||a.rule.localeCompare(b.rule))
  return inspection
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])) {
  const [directory,reportPath,approvalPath]=process.argv.slice(2)
  if(!directory||!reportPath||process.argv.length>5)throw new Error('Usage: scan-public-miku <directory> <private-report.json> [private-approvals.json]')
  const root=resolve(directory),report=resolve(reportPath)
  if(!isOutsidePublicTree(root,report))throw new Error('Store scan evidence outside the public source tree')
  if(approvalPath&&!isOutsidePublicTree(root,approvalPath))throw new Error('Store private approvals outside the public source tree')
  const approvals=approvalPath?new Set(approvalSchema.parse(JSON.parse(await readFile(approvalPath,'utf8'))).map(row=>row.fingerprint)):new Set<string>()
  const result=await scanPublicDirectory(root,approvals)
  const unresolved=result.findings.filter(finding=>!finding.approved).length
  await writeFile(report,JSON.stringify({schema:1,...result,unresolved},null,2)+'\n',{mode:0o600})
  console.log(JSON.stringify({objects:result.objects,files:result.files,findings:result.findings.length,unresolved,unreadable:result.unreadable.length}))
  process.exitCode=result.unreadable.length?1:unresolved?2:0
}
