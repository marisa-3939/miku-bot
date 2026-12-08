/** Stage a new application in an empty directory; activation belongs to the stopped runtime owner. */
import { cp } from 'node:fs/promises'
import { isAbsolute, join, resolve, relative, sep } from 'node:path'
import { verifyInstalledBuild } from '../src/build-manifest.ts'
const target = process.argv.slice(2).filter(arg=>arg!=='--')[0]
if (!target || !isAbsolute(target)) throw new Error('Usage: stage-miku <new-absolute-app-directory>')
const root = resolve(import.meta.dirname,'..')
const child=relative(root,resolve(target))
if (!isAbsolute(child) && child.split(sep)[0]!=='..') throw new Error('Stage outside the source tree')
await verifyInstalledBuild(join(root,'dist'))
await cp(join(root,'dist'),target,{recursive:true,errorOnExist:true,force:false})
await verifyInstalledBuild(target)
console.log('Staged application; run pnpm install --prod --frozen-lockfile in the target before activation')
