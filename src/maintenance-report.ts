/** Background maintenance retains an independent diagnostic when SQLite cannot record its failure. */
import type { Store } from './store.ts'

/** Report failure without depending solely on the database that may have failed.
 * @param store - Protected audit writer; no failed maintenance operation is retried here.
 * @param code - Stable operation failure code, excluding private error messages.
 * @param write - Independent, nonthrowing diagnostic sink; defaults to controller stderr.
 */
export function reportMaintenanceFailure(store: Pick<Store, 'audit'>, code: string,
  write: (text: string) => void = text => { process.stderr.write(text) }): void {
  try { store.audit('controller_maintenance_failed', { code }) }
  catch (auditError) {
    write(JSON.stringify({ event: 'controller_maintenance_failed', code, auditUnavailable: true,
      auditError: auditError instanceof Error ? auditError.name : 'UNKNOWN' }) + '\n')
  }
}
