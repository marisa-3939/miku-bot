/** Windows owns one controller lease per canonical database path until process exit or settled shutdown. */
import { createHash } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { BotError } from './config.ts'

/** Reserve the database before opening SQLite, including when another config selects a different console port.
 * @param database - Administrator-selected absolute database filename.
 * @returns Idempotent release operation to call only after database shutdown has settled.
 */
export async function acquireRuntimeInstance(database: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') throw new BotError('STARTUP_PLATFORM', 'Production requires Windows')
  const filename = resolve(database)
  await mkdir(dirname(filename), { recursive: true })
  let canonical: string
  try { canonical = await realpath(filename) }
  catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    canonical = join(await realpath(dirname(filename)), basename(filename))
  }
  const identity = createHash('sha256').update(canonical.toLowerCase()).digest('hex')
  const server = createServer(socket => socket.destroy())
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', error => reject(new BotError(
      'code' in error && error.code === 'EADDRINUSE' ? 'CONTROLLER_ALREADY_RUNNING' : 'CONTROLLER_LOCK_FAILED',
      'Cannot acquire the database controller instance; inspect the existing process', { cause: error })))
    server.listen({ path: `\\\\.\\pipe\\miku-bot-${identity}`, exclusive: true }, () => {
      server.removeAllListeners('error'); server.unref(); resolveListen()
    })
  })
  let closing: Promise<void> | undefined
  return () => closing ??= new Promise<void>((resolveClose, reject) => {
    server.close(error => error ? reject(error) : resolveClose())
  })
}
