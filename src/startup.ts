/** Native startup loads private credentials and fixed UI assets without Docker or an updater. */
import { readFile, lstat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { Application, applicationConfigSchema } from './application.ts'
import { ConsoleServer, type ConsoleAsset } from './console-server.ts'
import { ConsoleService } from './console-service.ts'
import { AttachmentStore } from './attachments.ts'
import { BotError } from './config.ts'
import { acquireRuntimeInstance } from './runtime-instance.ts'

const file = z.string().refine(isAbsolute)
const assets = z.object({ html: file, javascript: file, css: file }).strict()
/** Production accepts only native deployment fields and local browser listeners. */
export const startupConfigSchema = z.object({ application: applicationConfigSchema,
  credentials: z.object({ gateway: file }).strict(),
  console: z.object({ port: z.number().int().min(1024).max(65535), maxBodyBytes: z.number().int().positive(),
    dashboardAssets: assets }).strict(),
}).strict()

async function bytes(filename: string, max: number): Promise<Buffer> {
  const stat = await lstat(filename)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > max)
    throw new BotError('STARTUP_FILE', 'Startup resource is not a bounded regular file')
  return readFile(filename)
}

/** Start the native internal platform with a fixed installation and private broker.
 * @param filename - Absolute administrator-owned JSON configuration path.
 * @returns Running application, browser URL and an idempotent shutdown operation.
 */
export async function startController(filename: string, runtimeVersion?: string) {
  file.parse(filename)
  const config = startupConfigSchema.parse(JSON.parse((await bytes(filename, 1048576)).toString('utf8')))
  if (runtimeVersion !== undefined && config.application.agent.runtimeVersion !== runtimeVersion)
    throw new BotError('STARTUP_BUILD', 'Configuration fingerprint does not match the installed application')
  if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 24)
    throw new BotError('STARTUP_PLATFORM', 'Production requires Windows and Node 24 or newer')
  const gatewayKey = (await bytes(config.credentials.gateway, 4096)).toString('utf8').trim()
  if (!gatewayKey) throw new BotError('STARTUP_CREDENTIAL', 'The gateway credential file is empty')
  const mounted = new Map<string, ConsoleAsset>()
  for (const [prefix, spec] of [['/dashboard', config.console.dashboardAssets]] as const) {
    const html = (await bytes(spec.html, 4194304)).toString('utf8')
    mounted.set(prefix, { bytes: Buffer.from(html), mime: 'text/html; charset=utf-8' })
    mounted.set(`${prefix}/`, mounted.get(prefix)!)
    mounted.set(`${prefix}/app.js`, { bytes: await bytes(spec.javascript, 16777216), mime: 'text/javascript; charset=utf-8' })
    mounted.set(`${prefix}/app.css`, { bytes: await bytes(spec.css, 4194304), mime: 'text/css; charset=utf-8' })
  }
  const releaseInstance = await acquireRuntimeInstance(config.application.database)
  let application: Application
  try { application = new Application(config.application, { gatewayKey }, releaseInstance) }
  catch (error) { await releaseInstance(); throw error }
  const media = new AttachmentStore(application.store, join(config.application.dataDirectory, 'attachments'))
  const console = new ConsoleServer(new ConsoleService(application.store, application, Date.now, media, application.apiChannels),
    mounted, config.console.maxBodyBytes, () => application.companion, application.adapters, application)
  let closed: Promise<void> | undefined
  const close = () => closed ??= (async () => {
    const errors: unknown[] = []
    for (const operation of [() => console.close(), () => application.close()])
      try { await operation() } catch (error) { errors.push(error) }
    if (errors.length) throw new AggregateError(errors, 'Native controller shutdown requires inspection')
  })()
  try {
    await application.start(); await console.start(config.console.port)
    return { application, consoleURL: `http://127.0.0.1:${config.console.port}/dashboard`, close }
  } catch (error) { await close(); throw error }
}
