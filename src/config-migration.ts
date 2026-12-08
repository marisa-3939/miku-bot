/** Explicit legacy-installation conversion; does not open a database or start a service. */
import { join, isAbsolute } from 'node:path'
import { z } from 'zod'
import { startupConfigSchema } from './startup.ts'

/** Convert the controller configuration while preserving data and private service locations.
 * @param raw - Legacy or independent configuration read from an administrator-selected file.
 * @param app - Absolute installed application directory.
 * @param runtimeVersion - Fingerprint from this application's manifest.
 * @returns Validated independent configuration; the caller writes a new file.
 */
export function migrateConfiguration(raw: unknown, app: string, runtimeVersion: string): z.infer<typeof startupConfigSchema> {
  if (!isAbsolute(app)) throw new Error('Application path must be absolute')
  const previous = z.object({application:z.record(z.string(),z.unknown()),console:z.record(z.string(),z.unknown()),credentials:z.unknown()}).strict().parse(raw)
  const application = {...previous.application}
  const old = application.localRuntime === undefined ? null : z.object({homeDirectory:z.string(),settlementTimeoutMs:z.number(),maxSessionEvents:z.number(),contextLimit:z.number(),outputLimit:z.number()}).loose().parse(application.localRuntime)
  const agent = application.agent === undefined ? null : startupConfigSchema.shape.application.shape.agent.parse(application.agent)
  if (!agent && !old) throw new Error('Configuration requires agent limits or legacy localRuntime limits')
  delete application.localRuntime; delete application.evolutionMode
  application.agent = {...(agent ?? (old && {executionTimeoutMs:old.settlementTimeoutMs,maxExecutionEvents:old.maxSessionEvents,contextLimit:old.contextLimit,outputLimit:old.outputLimit})),runtimeVersion}
  application.legacySessionRoots ??= old ? [join(old.homeDirectory,'sessions')] : []
  return startupConfigSchema.parse({...previous, application,
    console:{...previous.console,dashboardAssets:{html:join(app,'console/dashboard.html'),javascript:join(app,'console/dashboard.js'),css:join(app,'console/dashboard.css')}}})
}
