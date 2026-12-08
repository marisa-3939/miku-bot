/** Native controller entry point preserves explicit administrator runtime and configuration overrides. */
import { resolve } from 'node:path'
import { startController } from './startup.ts'
import { BotError } from './config.ts'
import { verifyInstalledBuild } from './build-manifest.ts'

try {
  const build = await verifyInstalledBuild(import.meta.dirname)
  const runtime = await startController(resolve(process.env.MIKU_CONFIG_FILE ?? process.env.EVOLVE_CONFIG_FILE ?? 'config/controller.json'), build.runtimeVersion)
  process.stdout.write(`聊天平台：${runtime.consoleURL}\n`)
  const shutdown = () => {
    process.removeListener('SIGINT', shutdown); process.removeListener('SIGTERM', shutdown)
    void runtime.close().then(() => { process.exitCode = 0 }, () => {
      process.stderr.write('停止过程未完全确认，请检查本机聊天进程。\n'); process.exitCode = 1
    })
  }
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown)
} catch (error) {
  process.stderr.write(`控制器启动失败：${error instanceof BotError ? error.code : error instanceof Error ? error.message : 'UNKNOWN_ERROR'}\n`)
  process.exitCode = 1
}
