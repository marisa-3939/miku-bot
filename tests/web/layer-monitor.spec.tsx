// @vitest-environment jsdom
/** Layer groups keep their scene order and inspection state across saved-configuration refreshes. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LayerMonitorPage } from '../../web/dashboard/layer-monitor.tsx'
import { CompanionDashboard } from '../../web/dashboard/app.tsx'
import { layerMonitorEn as t } from '../../web/dashboard/layer-monitor-locales.ts'
import { settingsEn as st } from '../../web/dashboard/locales/settings.ts'
import { en as shell } from '../../web/dashboard/locales.ts'
import { projectLayerMonitor } from '../../src/layer-monitor.ts'
import { projectChatSettings, settingsSchema } from '../../src/config.ts'
import { functionalPromptCatalog } from '../../src/functional-prompts.ts'
import { layerMonitorScenes } from '../../src/layer-monitor-types.ts'

let root: Root, host: HTMLDivElement
let settings = settingsSchema.parse({}), snapshot = projectLayerMonitor(settings, 1, 1)
let fail = false, invalid = false
const fetcher = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  if (String(input) === '/api/layer-monitor') return fail ? new Response('{}', { status: 503 })
    : Response.json(invalid ? { revision: 99 } : snapshot)
  if (String(input) === '/api/chat-settings') return Response.json({ revision: 1, value: projectChatSettings(settings), catalog: functionalPromptCatalog() })
  throw new Error(`Unexpected request: ${String(input)}`)
})
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', fetcher)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  settings = settingsSchema.parse({}); snapshot = projectLayerMonitor(settings, 1, 1)
  fail = false; invalid = false; fetcher.mockClear()
  window.history.replaceState(null, '', '/dashboard#layer-monitor')
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove(); window.history.replaceState(null, '', '/dashboard')
  document.body.removeAttribute('data-ds-dark-theme')
  vi.restoreAllMocks(); vi.unstubAllGlobals()
})
async function mount(dashboard = false) { await act(async () => { root.render(createElement(dashboard ? CompanionDashboard : LayerMonitorPage)) }) }
async function click(element: Element) { await act(async () => { fireEvent.click(element) }) }
function button(text: string) {
  const value = [...host.querySelectorAll('button')].find(item => item.textContent === text || item.getAttribute('aria-label') === text)
  if (!value) throw new Error(`Button not found: ${text}`)
  return value
}
const group = (id: string) => host.querySelector(`[data-group='${id}']`)!

it('starts collapsed, expands the whole window group and preserves scene lane order', async () => {
  const preset = settings.chatPresets.presets[0]!
  preset.scenes.group.blocks[0]!.content = 'Group-specific long content '.repeat(200)
  snapshot = projectLayerMonitor(settings, 1, 1)
  await mount()
  expect(host.querySelectorAll('details[open]')).toHaveLength(0)
  expect(host.querySelectorAll("[data-group='window-records']")).toHaveLength(1)
  expect([...group('preset').querySelectorAll('[data-scene]')].map(item => item.getAttribute('data-scene'))).toEqual(layerMonitorScenes)
  expect(group('summaries').querySelectorAll('details')).toHaveLength(1)
  await click(group('window-records').querySelector('summary')!)
  expect(group('window-records').querySelector('details')!.open).toBe(true)
  expect(group('window-records').textContent).toContain('ordered_window_messages')
  expect(group('window-records').textContent).toContain('"role": "user"')
  expect(group('window-records').textContent).toContain('"role": "system"')
  expect(fetcher).toHaveBeenCalledOnce()
})

it('keeps an expanded group through refresh, shared-to-split changes and failures', async () => {
  const preset = settings.chatPresets.presets[0]!
  for (const scene of layerMonitorScenes) preset.scenes[scene] = structuredClone(preset.scenes.owner_private)
  snapshot = projectLayerMonitor(settings, 1, 1)
  await mount(); await click(group('preset').querySelector('summary')!)
  preset.scenes.group.blocks[0]!.content = 'UPDATED_GROUP'
  snapshot = projectLayerMonitor(settings, 2, 2)
  await click(button(t.refresh))
  expect(group('preset').querySelectorAll('details[open]')).toHaveLength(4)
  expect(group('preset').textContent).toContain('UPDATED_GROUP')
  fail = true; await click(button(t.refresh))
  expect(host.querySelector('[role=alert]')!.textContent).toBe(t.stale)
  expect(group('preset').querySelectorAll('details[open]')).toHaveLength(4)
  expect(group('preset').textContent).toContain('UPDATED_GROUP')
  fail = false; await click(button(t.refresh))
  expect(host.querySelector('[role=alert]')).toBeNull()
})

it('rejects an invalid response without replacing the previous snapshot and allows initial retry', async () => {
  fail = true; await mount()
  expect(host.querySelector('[role=alert]')!.textContent).toBe(t.failure)
  fail = false; await click(button(t.refresh))
  invalid = true; await click(button(t.refresh))
  expect(host.querySelector('[role=alert]')!.textContent).toBe(t.stale)
  expect(host.querySelector('.layer-monitor-meta')!.textContent).toContain(`${t.revision} · 1`)
})

it('opens from a direct hash and remains reachable in the collapsed drawer and dark theme', async () => {
  await mount(true)
  expect(host.querySelector('h1')!.textContent).toBe(t.title)
  await click(button(shell.workspace))
  expect(button(t.title).getAttribute('aria-label')).toBe(t.title)
  await click(button(shell.appearance))
  expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(true)
  await click(button(t.title))
  expect(window.location.hash).toBe('#layer-monitor')
})

it('honors the existing unsaved-settings guard before entering the monitor', async () => {
  window.history.replaceState(null, '', '/dashboard#chat-settings')
  await mount(true)
  await click(button(st.prompts))
  const field = host.querySelector('textarea:not([readonly])')!
  await act(async () => { fireEvent.change(field, { target: { value: 'UNSAVED_POLICY' } }) })
  await click(button(t.title))
  expect(document.querySelector('[role=dialog]')).not.toBeNull()
  expect(fetcher.mock.calls.filter(([path]) => String(path) === '/api/layer-monitor')).toHaveLength(0)
  const discard = [...document.querySelectorAll('[role=dialog] button')].find(item => item.textContent === st.discard)!
  await click(discard)
  expect(host.querySelector('h1')!.textContent).toBe(t.title)
  expect(window.location.hash).toBe('#layer-monitor')
})

it('aborts its pending read when navigation unmounts the page', async () => {
  let signal: AbortSignal | null | undefined
  fetcher.mockImplementationOnce((_input, init?: RequestInit) => {
    signal = init?.signal
    return new Promise<Response>(() => {})
  })
  await mount()
  await act(async () => { root.render(createElement('div')) })
  expect(signal?.aborted).toBe(true)
})
