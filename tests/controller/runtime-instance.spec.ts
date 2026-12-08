/** The operating system excludes concurrent controllers and releases ownership after shutdown. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { acquireRuntimeInstance } from '../../src/runtime-instance.ts'

describe.skipIf(process.platform !== 'win32')('Windows controller ownership', () => {
  it('excludes parallel starts, canonicalizes existing files and permits a later owner', async () => {
    const root=await mkdtemp(join(tmpdir(),'miku-owner-')), database=join(root,'controller.sqlite')
    let release: (() => Promise<void>) | undefined
    try {
      const results=await Promise.allSettled([acquireRuntimeInstance(database),acquireRuntimeInstance(database)])
      const acquired=results.filter((result): result is PromiseFulfilledResult<() => Promise<void>> => result.status==='fulfilled')
      expect(acquired).toHaveLength(1)
      release=acquired[0]!.value
      expect(results.find(result=>result.status==='rejected')).toMatchObject({reason:{code:'CONTROLLER_ALREADY_RUNNING'}})
      await writeFile(database,'database placeholder')
      await expect(acquireRuntimeInstance(database.toUpperCase())).rejects.toMatchObject({code:'CONTROLLER_ALREADY_RUNNING'})
      await release(); await release(); release=undefined
      release=await acquireRuntimeInstance(database)
    } finally { await release?.(); await rm(root,{recursive:true,force:true}) }
  })
  it('allows a new owner after an isolated owning process is terminated', async () => {
    const root=await mkdtemp(join(tmpdir(),'miku-owner-exit-')), database=join(root,'controller.sqlite')
    const module=pathToFileURL(join(import.meta.dirname,'../../src/runtime-instance.ts')).href
    const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',
      `import {acquireRuntimeInstance} from ${JSON.stringify(module)}; await acquireRuntimeInstance(process.argv[1]); process.send('ready'); setInterval(()=>{},1000)`,database],
      {windowsHide:true,stdio:['ignore','ignore','pipe','ipc']})
    let output='',exited=false,release:(() => Promise<void>)|undefined
    child.stderr?.on('data',chunk=>{output+=String(chunk)})
    const ended=new Promise<void>((resolveExit,reject)=>{
      child.once('error',reject);child.once('exit',()=>{exited=true;resolveExit()})
    })
    try {
      await new Promise<void>((resolveReady,reject)=>{
        child.once('message',()=>resolveReady());child.once('error',reject)
        child.once('exit',()=>reject(new Error(`Lease fixture exited before ready: ${output}`)))
      })
      await expect(acquireRuntimeInstance(database)).rejects.toMatchObject({code:'CONTROLLER_ALREADY_RUNNING'})
      child.kill('SIGKILL');await ended
      release=await acquireRuntimeInstance(database)
    } finally {
      if(!exited){child.kill('SIGKILL');await ended}
      await release?.();await rm(root,{recursive:true,force:true})
    }
  })
})
