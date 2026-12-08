import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const execute = promisify(execFile)
const windowsIt = process.platform === 'win32' ? it : it.skip

windowsIt('checks native prerequisites without starting the controller', async () => {
  const root = await mkdtemp(join(tmpdir(), 'miku-launcher-'))
  try {
    const config = join(root, 'controller.json'), native = join(root, 'native.mjs')
    await writeFile(config, '{}\n')
    await writeFile(native, '')
    const overrides = ['EVOLVE_NODE', 'EVOLVE_CONFIG_FILE', 'EVOLVE_NATIVE_ENTRY']
    const inherited = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => !overrides.includes(name.toUpperCase())))
    const result = await execute(process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', `""${resolve('start-controller.cmd')}" --check"`],
      { env: { ...inherited, EVOLVE_NODE: process.execPath, EVOLVE_CONFIG_FILE: config,
        EVOLVE_NATIVE_ENTRY: native }, windowsHide: true, windowsVerbatimArguments: true,
      timeout: 20000, maxBuffer: 65536 })
    expect(result.stdout).toContain('Native startup files passed')
    expect(await readFile(config, 'utf8')).toBe('{}\n')
  } finally {
    const child = relative(resolve(tmpdir()), resolve(root))
    if (!child.startsWith('miku-launcher-') || child.includes('..') || isAbsolute(child))
      throw new Error('Unexpected launcher test directory')
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
