/** Maintenance reporting never retries a failed operation or exposes private exception text. */
import { expect, it, vi } from 'vitest'
import { reportMaintenanceFailure } from '../../src/maintenance-report.ts'

it('records maintenance failure in the durable audit when available', () => {
  const audit = vi.fn(), write = vi.fn()
  reportMaintenanceFailure({ audit }, 'MAINTENANCE_FAILED', write)
  expect(audit).toHaveBeenCalledExactlyOnceWith('controller_maintenance_failed', { code: 'MAINTENANCE_FAILED' })
  expect(write).not.toHaveBeenCalled()
})

it('uses the independent sink once when the audit writer rejects', () => {
  const audit = vi.fn(() => { throw new Error('private database details') }), write = vi.fn()
  expect(() => reportMaintenanceFailure({ audit }, 'MAINTENANCE_FAILED', write)).not.toThrow()
  expect(audit).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledTimes(1)
  const text = String(write.mock.calls[0]?.[0])
  expect(text).not.toContain('private database details')
  expect(JSON.parse(text)).toEqual({ event: 'controller_maintenance_failed', code: 'MAINTENANCE_FAILED',
    auditUnavailable: true, auditError: 'Error' })
})
