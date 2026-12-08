/** Write a new independent configuration; never overwrite the running configuration. */
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { migrateConfiguration } from '../src/config-migration.ts'
const [source, app, manifest, output] = process.argv.slice(2).filter(arg=>arg!=='--')
if (!source || !app || !manifest || !output) throw new Error('Usage: migrate-miku <old-config> <installed-app> <manifest> <new-config>')
const build = z.object({runtimeVersion:z.string().regex(/^[a-f0-9]{64}$/)}).parse(JSON.parse(await readFile(resolve(manifest),'utf8')))
const config = migrateConfiguration(JSON.parse((await readFile(resolve(source),'utf8')).replace(/^\uFEFF/,'')),resolve(app),build.runtimeVersion)
await writeFile(resolve(output),JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600})
console.log('Independent configuration validated and written; database and live configuration unchanged')
