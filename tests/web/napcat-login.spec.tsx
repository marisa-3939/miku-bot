// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { OverviewPanel } from '../../web/dashboard/memory.tsx'
import { memoryEn as t } from '../../web/dashboard/memory-locales.ts'
import type { NapCatLoginState } from '../../src/managed-services.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })

it('shows expired sign-in on the running NapCat card and clears it on recovery', async () => {
  vi.useFakeTimers()
  let health: { loginState?: NapCatLoginState; error?: string } = { loginState: 'logged_in' }
  let connected = true
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (input === '/api/services') return Response.json({ services: [{ id: 'napcat', state: 'running', enabled: true,
      error: null, pid: 1, health }], indexPending: 0, archivedTasks: 0, onebot: { connected } })
    if (input === '/api/services/login') return Response.json({ image: 'data:image/png;base64,fixture' })
    return Response.json([])
  })
  await act(async () => { render(<OverviewPanel report={vi.fn()} />) })
  const card = within(screen.getByRole('heading', { name: t.qq }).closest('article')!)
  expect(card.getByText(t.running)).toBeTruthy()
  expect(card.getByRole('status').textContent).toBe(t.qqLoggedIn)

  connected = false
  health = { loginState: 'login_required' }
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
  expect(card.getByText(t.running)).toBeTruthy()
  expect(card.getByRole('alert').textContent).toBe(t.qqLoginRequired)
  expect(screen.getByText(`${t.connection}: ${t.disconnected}`)).toBeTruthy()
  expect(fetcher.mock.calls.some(([path]) => path === '/api/services/login')).toBe(false)
  await act(async () => { fireEvent.click(card.getByRole('button', { name: t.login })) })
  expect(fetcher).toHaveBeenCalledWith('/api/services/login', expect.objectContaining({ method: 'POST', body: '{"action":"qr"}' }))
  expect(screen.getByRole('img', { name: t.login })).toBeTruthy()

  health = { loginState: 'reconnecting' }
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
  expect(card.getByRole('status').textContent).toBe(t.qqReconnecting)
  expect(card.queryByRole('alert')).toBeNull()

  health = { error: 'NAPCAT_STATUS_FAILED' }
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
  expect(card.getByRole('alert').textContent).toBe(t.qqLoginUnavailable)

  connected = true
  health = { loginState: 'logged_in' }
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
  expect(card.getByRole('status').textContent).toBe(t.qqLoggedIn)
  expect(card.queryByRole('alert')).toBeNull()
  expect(screen.getByText(`${t.connection}: ${t.connected}`)).toBeTruthy()
})
