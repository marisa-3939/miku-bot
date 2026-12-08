/** Controller-owned event memory tables; vector indexes are replaceable projections. */
import type { DatabaseSync } from 'node:sqlite'

/** Install the schema inside the caller's migration transaction.
 * @param db - Writable controller database.
 */
export function installEventMemory(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE memory_contexts(conversation TEXT PRIMARY KEY, namespace TEXT NOT NULL, platform TEXT NOT NULL,
      kind TEXT NOT NULL, peer TEXT NOT NULL, adapter TEXT NOT NULL);
    CREATE TABLE memory_people(id TEXT PRIMARY KEY, namespace TEXT NOT NULL, owner INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE memory_accounts(namespace TEXT NOT NULL,platform TEXT NOT NULL,account TEXT NOT NULL,
      person TEXT NOT NULL REFERENCES memory_people(id),name TEXT NOT NULL,PRIMARY KEY(namespace,platform,account));
    CREATE INDEX memory_accounts_person ON memory_accounts(person);
    CREATE TABLE memory_bindings(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,state TEXT NOT NULL,
      source_platform TEXT NOT NULL,source_account TEXT NOT NULL,target_platform TEXT NOT NULL,target_account TEXT NOT NULL,
      created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,message_id TEXT,error TEXT);
    CREATE TABLE memory_events(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,conversation TEXT NOT NULL,
      revision INTEGER NOT NULL,heat INTEGER NOT NULL,status TEXT NOT NULL,updated_at INTEGER NOT NULL,
      change_seq INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE INDEX memory_events_scope ON memory_events(namespace,conversation,status);
    CREATE TABLE memory_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,event TEXT NOT NULL,operation TEXT NOT NULL,
      time INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE TABLE memory_links(a TEXT NOT NULL,b TEXT NOT NULL,kind TEXT NOT NULL,cycle TEXT NOT NULL,PRIMARY KEY(a,b,kind));
    CREATE TABLE memory_tasks(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,conversation TEXT NOT NULL,
      kind TEXT NOT NULL,state TEXT NOT NULL,epoch INTEGER NOT NULL,through_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,body TEXT NOT NULL,error TEXT);
    CREATE INDEX memory_tasks_scope ON memory_tasks(namespace,conversation,state);
    CREATE TABLE memory_cursors(conversation TEXT PRIMARY KEY,through_seq INTEGER NOT NULL,last_task TEXT,last_at INTEGER NOT NULL);
    CREATE TABLE memory_cycles(namespace TEXT PRIMARY KEY,next_at INTEGER NOT NULL,through_change INTEGER NOT NULL);
    CREATE TABLE memory_searches(dispatch TEXT NOT NULL,step INTEGER NOT NULL,conversation TEXT NOT NULL,body TEXT NOT NULL,
      PRIMARY KEY(dispatch,step));
    CREATE TABLE memory_reply_actions(dispatch TEXT PRIMARY KEY,conversation TEXT NOT NULL,body TEXT NOT NULL,applied INTEGER NOT NULL);
    CREATE TABLE memory_index(event TEXT PRIMARY KEY,revision INTEGER NOT NULL,operation TEXT NOT NULL,error TEXT);
    CREATE VIRTUAL TABLE memory_fts USING fts5(id UNINDEXED,terms,tokenize='unicode61');
  `)
}
