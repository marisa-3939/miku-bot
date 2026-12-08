import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ManagedServices } from '../../src/managed-services.ts'
import { Store } from '../../src/store.ts'

it('tracks QQ login through a running NapCat process independently of other health requests', async () => {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, 'miku-napcat-'))
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'fixture-token')
  const store = new Store(':memory:')
  const processConfig = { executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: root }
  const services = new ManagedServices(store, {
    napcat: { ...processConfig, enabled: true, webuiURL: 'http://127.0.0.1:31099', webuiTokenFile: tokenFile,
      onebotURL: 'ws://127.0.0.1:31011', onebotTokenFile: tokenFile },
    vectors: { ...processConfig, url: 'http://127.0.0.1:31098', tokenFile },
  })
  const vectorHealth = () => Response.json({ version: 'fixture' })
  const stalledVectors = Promise.withResolvers<Response>()
  let stall = false
  let login: unknown = { isLogin: false, isOffline: false, loginPhase: 'waiting_qrcode', qrLoginAccepted: false, coreReady: false,
    qrcodeurl: 'https://fixture.invalid/private-qr', loginError: '' }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    switch (new URL(String(input)).pathname) {
      case '/status': return stall ? stalledVectors.promise : vectorHealth()
      case '/api/auth/login': return Response.json({ code: 0, data: { Credential: 'fixture-credential' } })
      case '/api/QQLogin/CheckLoginStatus': return Response.json({ code: 0, data: login })
      case '/api/QQLogin/GetQQLoginQrcode': return Response.json({ code: 0, data: { qrcode: 'https://fixture.invalid/private-qr' } })
      default: throw new Error('Unexpected fixture request')
    }
  })
  const napcat = () => services.status().find(service => service.id === 'napcat')
  try {
    await services.start()
    expect(napcat()).toMatchObject({ state: 'running', error: null, health: { loginState: 'login_required' } })
    expect(napcat()?.health).not.toHaveProperty('qrcodeurl')
    expect(napcat()?.health).not.toHaveProperty('loginError')
    expect(await services.login('qr')).toEqual({ image: expect.stringMatching(/^data:image\/png;base64,/) })

    stall = true
    login = { isLogin: false, loginPhase: 'qrcode_scanned' }
    const first = services.poll()
    await vi.waitFor(() => expect(napcat()?.health).toMatchObject({ loginState: 'signing_in' }))
    login = { isLogin: true, isOffline: false, loginPhase: 'ready', coreReady: true }
    const second = services.poll()
    await vi.waitFor(() => expect(napcat()?.health).toMatchObject({ loginState: 'logged_in' }))
    stalledVectors.resolve(vectorHealth())
    await Promise.all([first, second])
    stall = false

    for (const [payload, loginState] of [
      [{ isLogin: false, loginPhase: 'reconnecting' }, 'reconnecting'],
      [{ isLogin: false, isOffline: true }, 'offline'],
      [{ isLogin: false, loginPhase: 'offline' }, 'offline'],
      [{ isLogin: false }, 'login_required'],
      [{ isLogin: true }, 'logged_in'],
    ] as const) {
      login = payload
      await services.poll()
      expect(napcat()?.health).toMatchObject({ loginState })
    }

    login = { isLogin: 'false' }
    await services.poll()
    expect(napcat()).toMatchObject({ state: 'running', health: { error: 'NAPCAT_STATUS_FAILED' } })
    await services.control('napcat', 'stop')
    expect(napcat()).toMatchObject({ state: 'stopped', health: null })
  } finally {
    stalledVectors.resolve(vectorHealth())
    try { await services.close() }
    finally {
      fetcher.mockRestore()
      store.close()
      expect(await realpath(root)).toBe(root)
      await rm(root, { recursive: true, force: true })
    }
  }
})
