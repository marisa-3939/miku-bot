/** SQLite metadata owner shared with the protected controller. */
import { trackConversationMetadata } from './conversation-ownership.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { MetadataStore } from './model-state.ts'

/** Atomic metadata writes use the existing controller connection and never migrate unrelated state implicitly. */
export class SqliteMetadata implements MetadataStore {
  constructor(private database: DatabaseSync) {
    database.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)')
  }

  /** Read a stored JSON value for its owning parser.
   * @param key - Controller-owned key.
   * @returns Stored JSON, or null when absent.
   */
  read(key: string): unknown {
    const row = this.database.prepare('SELECT value FROM meta WHERE key=?').get(key)
    return row === undefined ? null : JSON.parse(String(row.value))
  }

  /** Replace one metadata record atomically.
   * @param key - Controller-owned key.
   * @param value - Owner-validated JSON.
   */
  write(key: string, value: unknown): void {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new Error('Metadata must be JSON serializable')
    this.database.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, encoded)
    trackConversationMetadata(this.database, key, value)
  }
}
