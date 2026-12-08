/** Exercise a fresh production-only install and two restarts with an isolated fake provider. */
import { spawn, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join, dirname, relative, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_VERSION } from '../src/store.ts'
import { verifyInstalledBuild } from '../src/build-manifest.ts'
import { startupConfigSchema } from '../src/startup.ts'
import { deliveryPaths } from './delivery-miku.ts'
import { createReleaseArchive, extractReleaseArchive } from './release-archive-miku.ts'

if (process.platform !== 'win32') throw new Error('The installation smoke requires Windows')
const pnpm = process.env.npm_execpath
if (!pnpm) throw new Error('Run through pnpm run test:install')
const source = resolve(import.meta.dirname,'..'), root = await mkdtemp(join(tmpdir(),'miku-install-'))
const app = join(root,'app'), data = join(root,'data'), configFile = join(root,'config/controller.json')
const providedArchive = process.argv.slice(2).filter(arg => arg !== '--')[0]
if (providedArchive && !isAbsolute(providedArchive)) throw new Error('The release ZIP path must be absolute')
const cleanEnv = {...process.env}
for (const name of Object.keys(cleanEnv)) if (/DSH|DEEPSEEK|EVOLVE|MIKU|NODE_PATH|NODE_OPTIONS/i.test(name)) delete cleanEnv[name]
const run = (args:string[], cwd:string, environment=cleanEnv) => new Promise<string>((resolveResult,reject)=>{
  const child=spawn(process.execPath,args,{cwd,env:environment,windowsHide:true,stdio:['ignore','pipe','pipe']})
  let output=''
  child.stdout.on('data',chunk=>{output+=String(chunk)})
  child.stderr.on('data',chunk=>{output+=String(chunk)})
  child.once('error',reject)
  child.once('close',code=>code===0?resolveResult(output):reject(new Error(`Installation command failed (${code}): ${output.slice(-4000)}`)))
})
let modelRequests=0
const gateway=createServer((request,response)=>{
  response.setHeader('content-type','application/json')
  if (request.url?.endsWith('/models')) response.end('{"data":[]}')
  else {modelRequests++;response.writeHead(500);response.end('{"error":{"code":"unexpected_inference"}}')}
})
await new Promise<void>(resolveListen=>gateway.listen(0,'127.0.0.1',resolveListen))
const address=gateway.address();if (!address || typeof address==='string') throw new Error('Missing provider port')
try {
  const inventory = deliveryPaths(source)
  const archive = providedArchive ?? join(root, 'miku-bot.zip')
  if (!providedArchive) await writeFile(archive, await createReleaseArchive(join(source, 'dist'), inventory), { flag: 'wx' })
  const build = await extractReleaseArchive(await readFile(archive), app, inventory)
  assert.equal(build.commit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim())
  await run([pnpm,'install','--prod','--frozen-lockfile'],app)
  const dependencies=await run([pnpm,'list','--prod','--depth','Infinity','--json'],app)
  assert(!/@deepseek-ai|@cordis|"cordis"|workspace:/.test(dependencies),'Retired runtime dependency')
  await run([join(app, 'configure.mjs'), root, 'http://127.0.0.1:' + address.port + '/v1'], app,
    { ...cleanEnv, MIKU_GATEWAY_KEY: 'isolated-install-fixture' })
  const portServer=createServer()
  await new Promise<void>(resolveListen=>portServer.listen(0,'127.0.0.1',resolveListen))
  const portAddress=portServer.address();if (!portAddress || typeof portAddress==='string') throw new Error('Missing console port')
  const port=portAddress.port
  await new Promise<void>(resolveClose=>portServer.close(()=>resolveClose()))
  const configured = startupConfigSchema.parse(JSON.parse(await readFile(configFile, 'utf8')))
  const config = startupConfigSchema.parse({ ...configured, console: { ...configured.console, port } })
  await writeFile(configFile,JSON.stringify(config))
  const origin=`http://127.0.0.1:${port}`
  for (let iteration=0;iteration<3;iteration++) {
    let output='', closed=false
    const child=spawn(process.execPath,[join(app,'main.mjs')],{cwd:app,env:{...cleanEnv,MIKU_CONFIG_FILE:configFile,
      PATH:[dirname(process.execPath),join(process.env.SystemRoot ?? 'C:/Windows','System32')].join(';')},windowsHide:true,stdio:['ignore','pipe','pipe']})
    child.stdout.on('data',chunk=>{output+=String(chunk)})
    child.stderr.on('data',chunk=>{output+=String(chunk)})
    const ended=new Promise<number|null>((resolveExit,reject)=>{
      child.once('error',reject);child.once('close',code=>{closed=true;resolveExit(code)})
    })
    try {
      const deadline=Date.now()+30000
      for (;;) {
        if (closed) throw new Error(`Installed process exited: ${output}`)
        try {const response=await fetch(origin+'/api/companion/status',{signal:AbortSignal.timeout(1000)});if(response.ok)break}
        catch (error) {if(Date.now()>=deadline)throw new Error(`Installed process did not start (iteration ${iteration}): ${output.slice(-4000)}`,{cause:error})}
        if(Date.now()>=deadline)throw new Error(`Startup timed out: ${output}`)
        await delay(100)
      }
      const page=await fetch(origin+'/dashboard');assert.equal(page.status,200);assert.match(await page.text(),/<title>Miku Bot<\/title>/)
      assert.equal((await fetch(origin+'/api/companion/history')).status,200)
      const persona=await (await fetch(origin+'/api/persona-memory')).json() as {enabled:boolean;jobs:unknown[]}
      assert.equal(persona.enabled,false);assert.deepEqual(persona.jobs,[])
      if(iteration===0){
        const settings=await (await fetch(origin+'/api/chat-settings')).json() as {revision:number;value:Record<string,unknown>&{personaMemory:{enabled:boolean}}}
        const activated=await fetch(origin+'/api/chat-settings',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({revision:settings.revision,value:{...settings.value,personaMemory:{...settings.value.personaMemory,enabled:true}}})})
        assert.equal(activated.status,200);const saved=await activated.json() as {revision:number;value:Record<string,unknown>&{personaMemory:{enabled:boolean}}}
        assert.equal((await (await fetch(origin+'/api/persona-memory')).json() as {enabled:boolean}).enabled,true)
        const disabled=await fetch(origin+'/api/chat-settings',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({revision:saved.revision,value:{...saved.value,personaMemory:{...saved.value.personaMemory,enabled:false}}})})
        assert.equal(disabled.status,200)
      }
      if (iteration===0) {
        const duplicateConfig=join(root,'duplicate-controller.json')
        await writeFile(duplicateConfig,JSON.stringify({...config,console:{...config.console,port:port===65535?port-1:port+1}}))
        await assert.rejects(run([join(app,'main.mjs')],app,{...cleanEnv,MIKU_CONFIG_FILE:duplicateConfig}),/CONTROLLER_ALREADY_RUNNING/)
        const current=await (await fetch(origin+'/api/services')).json() as {controller:{pid:number}}
        assert.equal(current.controller.pid,child.pid,'The original controller must remain running')
      }
      const stopped=await fetch(origin+'/api/services/shutdown',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'})
      assert.equal(stopped.status,202)
      await Promise.race([ended,delay(15000).then(()=>{throw new Error('Installed shutdown did not settle')})])
      assert.equal(await ended,0,output)
    } finally {if(!closed){child.kill();await ended}}
    const db=new DatabaseSync(join(data,'controller.sqlite'),{readOnly:true})
    try {assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,SCHEMA_VERSION)} finally {db.close()}
  }
  assert.equal(modelRequests,0)
  await verifyInstalledBuild(app)
  assert.equal(JSON.parse(await readFile(join(app,'package.json'),'utf8')).scripts.start,'node main.mjs')
  console.log(`ZIP production install: packaged configure, dashboard, history, schema ${SCHEMA_VERSION}, duplicate-instance rejection, graceful shutdown and two restarts passed; no framework installation or model calls`)

} finally {
  await new Promise<void>(resolveClose=>gateway.close(()=>resolveClose()))
  const child=relative(resolve(tmpdir()),resolve(root))
  if (!child.startsWith('miku-install-') || child.includes('..') || isAbsolute(child)) throw new Error('Invalid smoke cleanup directory')
  await rm(root,{recursive:true,force:true})
}
