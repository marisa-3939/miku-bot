// @vitest-environment jsdom
/** Dashboard interactions exercise scoped history subscriptions and adapter draft ownership. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CompanionDashboard } from '../../web/dashboard/app.tsx'
import { en } from '../../web/dashboard/locales.ts'
import { memoryEn as mt } from '../../web/dashboard/memory-locales.ts'

class Events extends EventTarget {
  static streams: Events[] = []
  closed = false
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly url: string) { super(); Events.streams.push(this) }
  close() { this.closed = true }
}

let root: Root, host: HTMLDivElement
let failSave = false, failHistory = false
let saved = { ownerAccount: '123', groups: ['456'], probability: 0.05 }
const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input)
  if (init?.method === 'PATCH') {
    if (failSave) return new Response('{}', { status: 400 })
    const value = JSON.parse(String(init.body)) as { config: typeof saved }
    saved = value.config
    return Response.json([])
  }
  if (path === '/api/adapters/') return Response.json([
    { id: 'internal', name: 'internal', enabled: true, state: 'running', config: {} },
    { id: 'qq', name: 'QQ / NapCat', enabled: true, state: 'running', config: saved },
  ])
  if (path === '/api/adapters/internal/conversations') return Response.json([])
  if (path === '/api/adapters/qq/conversations') return Response.json(['private', 'group'].map(kind => ({
    id: `qq:100:${kind}:200`, name: `${kind} fixture`, state: 'active', kind: 'main', createdAt: 1, busy: false, deletion: null,
  })))
  if (path.endsWith('/status')) return Response.json({ epoch: 0, enabled: true, jobs: [], work: [], busy: false })
  if (path.includes('/history')) {
    if (failHistory && path.includes('/qq/')) return new Response('{}', { status: 503 })
    const message = { id: 'voice-1', direction: 'in', segments: [
      { type: 'text', data: { text: 'retained text' } }, { type: 'record', data: { status: 'ready', text: 'transcribed speech' } },
      { type: 'face', data: { id: '14', name: 'smile' } }, { type: 'poke', data: { user: '200', target: '100' } },
      { type: 'qq_file', data: { text: '[Text file: too long]' } }, { type: 'unsupported', data: { text: '[Video]' } },
      { type: 'image', data: { attachmentId: 'image-1', name: 'sticker.gif' } },
    ] }
    return Response.json({ epoch: 0, messages: path.includes('/qq/') ? [message] : [], before: null, latest: 1, recalledMessages: ['voice-1'] })
  }
  throw new Error(`Unexpected test request: ${path}`)
})

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', fetcher)
  vi.stubGlobal('EventSource', Events)
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  saved = { ownerAccount: '123', groups: ['456'], probability: 0.05 }
  failSave = false; failHistory = false; Events.streams = []; fetcher.mockClear()
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => { root.render(createElement(CompanionDashboard)) })
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove(); document.body.removeAttribute('data-ds-dark-theme')
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers()
})

async function click(text: string, scope: ParentNode = host) {
  const button = [...scope.querySelectorAll('button')].find(value => value.textContent === text || value.getAttribute('aria-label') === text)
  if (!button) throw new Error(`Missing button: ${text}`)
  await act(async () => { button.click() })
}
async function configure(id: 'internal' | 'qq') {
  await click(en.adapters)
  const card = [...host.querySelectorAll('.adapter-card')].find(value => value.querySelector('h2')?.textContent === (id === 'qq' ? mt.qq : en.internalAdapter))
  if (!card) throw new Error('Missing adapter card')
  await click(en.configure, card)
}
async function changeOwner(value: string) {
  await changeInput(host.querySelector('input')!, value)
}
async function changeInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
function qqHistoryRequests() { return fetcher.mock.calls.filter(([path]) => String(path).includes('/qq/') && String(path).includes('/history')) }

it.each(['internal', 'qq'] as const)('returns from %s configuration using either navigation entry, including collapsed navigation', async id => {
  await configure(id)
  await click(en.backAdapters)
  expect(host.querySelector('h1')?.textContent).toBe(en.adapters)
  expect(host.textContent).not.toContain('private fixture')
  await configure(id)
  await click(en.workspace)
  await click(en.adapters)
  expect(host.querySelector('h1')?.textContent).toBe(en.adapters)
  expect(host.querySelector('form')).toBeNull()
})

it('keeps edits through polling and failed save, stays after saving, and discards edits on leaving', async () => {
  await configure('qq')
  await changeOwner('987')
  await changeInput(host.querySelectorAll('input')[1]!, '456, 789, ')
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
  expect(host.querySelector('input')?.value).toBe('987')
  failSave = true
  await click(mt.save)
  expect(document.body.textContent).toContain(mt.qqSaveFailed)
  expect(host.querySelector('input')?.value).toBe('987')
  failSave = false
  await click(mt.save)
  expect(host.querySelector('h1')?.textContent).toBe(mt.qq)
  expect(saved.ownerAccount).toBe('987')
  expect(saved.groups).toEqual(['456', '789'])
  await changeOwner('discarded')
  await configure('qq')
  expect(host.querySelector('input')?.value).toBe('987')
})

it('retains loaded older pages across live updates and collapse', async () => {
  await configure('qq')
  const page = (messageId: string, before: number | null) => Response.json({ epoch: 0, before, latest: 2,
    messages: [{ id: messageId, direction: 'in', segments: [{ type: 'text', data: { text: messageId } }] }] })
  fetcher.mockImplementationOnce(async () => page('latest-page', 100))
  const toggle = host.querySelector<HTMLButtonElement>('[aria-expanded]')!
  await act(async () => { toggle.click() })
  fetcher.mockImplementationOnce(async () => page('older-page', null))
  await click(en.more)
  expect(host.textContent).toContain('older-page')
  expect(host.textContent).toContain('latest-page')
  expect(host.textContent).not.toContain(en.more)
  fetcher.mockImplementationOnce(async () => page('latest-page', 100))
  await act(async () => { Events.streams.find(value => value.url.includes('private'))!.dispatchEvent(new Event('change')) })
  expect(host.textContent).toContain('older-page')
  expect(host.querySelectorAll('[data-message-id]')).toHaveLength(2)
  await act(async () => { toggle.click() })
  expect(host.querySelectorAll('[data-message-id]')).toHaveLength(2)
})

it('loads expanded conversations independently, closes their subscriptions and retains cached messages', async () => {
  await configure('qq')
  expect(qqHistoryRequests()).toHaveLength(0)
  const toggles = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-expanded]')]
  expect(toggles().map(value => value.getAttribute('aria-expanded'))).toEqual(['false', 'false'])
  await act(async () => { toggles()[0]!.click() })
  await act(async () => { toggles()[1]!.click() })
  expect(qqHistoryRequests()).toHaveLength(2)
  expect(toggles().map(value => value.getAttribute('aria-expanded'))).toEqual(['true', 'true'])
  const firstStream = Events.streams.find(value => value.url.includes('private'))!
  await act(async () => { toggles()[0]!.click() })
  expect(firstStream.closed).toBe(true)
  expect(Events.streams.find(value => value.url.includes('group'))?.closed).toBe(false)
  expect(host.querySelector('[data-message-id]')?.textContent).toContain('transcribed speech')
  await act(async () => { firstStream.dispatchEvent(new Event('change')) })
  expect(qqHistoryRequests()).toHaveLength(2)
  await act(async () => { toggles()[0]!.click() })
  expect(qqHistoryRequests()).toHaveLength(3)
  expect(host.querySelectorAll('[data-message-id]')).toHaveLength(2)
  expect(host.querySelector('textarea')).toBeNull()
  const firstMessage = host.querySelector('[data-message-id]')!
  expect(firstMessage.textContent).toMatchInlineSnapshot('"retained textVoice message: transcribed speechQQ face: smilePoke: 200 → 100[Text file: too long][Video]Message recalled; original retained"')
  expect(firstMessage.querySelector('img')?.getAttribute('src')).toBe('/api/adapters/qq/conversations/qq%3A100%3Aprivate%3A200/attachment?id=image-1')
})

it('retries a failed conversation independently', async () => {
  await configure('qq')
  failHistory = true
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-expanded]')!.click() })
  expect(host.textContent).toContain(mt.qqHistoryFailed)
  expect(host.querySelector('input')?.value).toBe('123')
  failHistory = false
  await click(en.retry, host.querySelector('.adapter-qq-conversation')!)
  expect(host.textContent).not.toContain(mt.qqHistoryFailed)
  expect(host.textContent).toContain('transcribed speech')
})

it('aborts a pending read on collapse and ignores its late result', async () => {
  await configure('qq')
  let resolveRead: (response: Response) => void = () => {}
  fetcher.mockImplementationOnce(async () => new Promise<Response>(resolve => { resolveRead = resolve }))
  const toggle = host.querySelector<HTMLButtonElement>('[aria-expanded]')!
  await act(async () => { toggle.click() })
  const signal = fetcher.mock.calls.at(-1)?.[1]?.signal
  await act(async () => { toggle.click() })
  expect(signal?.aborted).toBe(true)
  await act(async () => { resolveRead(Response.json({ epoch: 0, messages: [], before: null, latest: 0 })) })
  expect(host.querySelector('.adapter-history .companion-empty')?.textContent).not.toBe(mt.qqHistoryEmpty)
  expect(host.textContent).not.toContain(mt.qqHistoryFailed)
})
