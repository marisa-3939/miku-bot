/** Storage-only persona migration has no runtime dependencies. */
import type { DatabaseSync } from 'node:sqlite'

/** Called only by Store's monotonically increasing schema migration. */
export function installPersonaMemory(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS persona_submissions(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,namespace TEXT NOT NULL,
    conversation TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS persona_pending ON persona_submissions(namespace,state,seq);
    CREATE INDEX IF NOT EXISTS persona_origin_revision ON persona_submissions(namespace,json_extract(body,'$.kind'),json_extract(body,'$.origin'),json_extract(body,'$.revision'));
    CREATE INDEX IF NOT EXISTS persona_conversation_progress ON persona_submissions(namespace,conversation,state,seq);
    CREATE TABLE IF NOT EXISTS persona_prefixes(conversation TEXT PRIMARY KEY,epoch INTEGER NOT NULL,through_seq INTEGER NOT NULL,body TEXT NOT NULL,access TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_states(namespace TEXT PRIMARY KEY,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_state_revisions(namespace TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(namespace,revision));
    CREATE TABLE IF NOT EXISTS persona_links(item TEXT PRIMARY KEY,submission TEXT NOT NULL,candidate INTEGER NOT NULL,channel TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_guidance(conversation TEXT PRIMARY KEY,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_guidance_revisions(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_pressure(conversation TEXT NOT NULL,kind TEXT NOT NULL,epoch INTEGER NOT NULL,through_seq INTEGER NOT NULL,
      due_at REAL,body TEXT NOT NULL,PRIMARY KEY(conversation,kind));
    CREATE TABLE IF NOT EXISTS persona_jobs(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,conversation TEXT NOT NULL,kind TEXT NOT NULL,
      state TEXT NOT NULL,body TEXT NOT NULL,error TEXT);
    CREATE TABLE IF NOT EXISTS persona_eval_budget(id TEXT PRIMARY KEY,used INTEGER NOT NULL,maximum INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_eval_calls(id TEXT PRIMARY KEY,budget TEXT NOT NULL,kind TEXT NOT NULL,time INTEGER NOT NULL);`)
}

/** Queue ownership is separate from immutable model bindings (including schema-32 hashes). */
export function installPersonaRecovery(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS persona_queue_state(namespace TEXT PRIMARY KEY,generation INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_queue_jobs(id TEXT PRIMARY KEY,generation INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_queue_progress(conversation TEXT PRIMARY KEY,epoch INTEGER NOT NULL,discarded_through INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_guide_checks(conversation TEXT PRIMARY KEY,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_guide_injections(conversation TEXT PRIMARY KEY,call_id TEXT NOT NULL,revision INTEGER NOT NULL,time INTEGER NOT NULL);`)
}

/** Evidence and immutable projections remain separate from the model-visible summaries. */
export function installPersonaBlocks(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS persona_blocks(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,namespace TEXT NOT NULL,
    submission TEXT UNIQUE,origin TEXT UNIQUE,body TEXT);
    CREATE INDEX IF NOT EXISTS persona_block_scope ON persona_blocks(namespace,seq);
    CREATE TABLE IF NOT EXISTS persona_layouts(namespace TEXT PRIMARY KEY,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_request_sizes(job TEXT PRIMARY KEY,kind TEXT NOT NULL,tokens INTEGER NOT NULL,bytes INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_bounded_budgets(id TEXT PRIMARY KEY,used INTEGER NOT NULL,maximum INTEGER NOT NULL,reserved REAL NOT NULL,ceiling REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS persona_bounded_calls(id TEXT PRIMARY KEY,budget TEXT NOT NULL,purpose TEXT NOT NULL,reserved REAL NOT NULL);`)
}

/** New acknowledgements activate work; historical conversations are never automatically replayed. */
export function installChatParticipation(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_participation_requests(call_id TEXT PRIMARY KEY,dispatch TEXT NOT NULL,conversation TEXT NOT NULL,
    epoch INTEGER NOT NULL,generation INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_participation_dispatch ON chat_participation_requests(conversation,dispatch,epoch);
    CREATE TABLE IF NOT EXISTS chat_reply_receipts(conversation TEXT NOT NULL,epoch INTEGER NOT NULL,seq INTEGER PRIMARY KEY,
      dispatch TEXT NOT NULL,call_id TEXT,time INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_reply_progress ON chat_reply_receipts(conversation,epoch,seq);
    CREATE TABLE IF NOT EXISTS chat_summary_skips(conversation TEXT NOT NULL,epoch INTEGER NOT NULL,kind TEXT NOT NULL,through_seq INTEGER NOT NULL,
      reason TEXT NOT NULL,PRIMARY KEY(conversation,epoch,kind));
    CREATE TABLE IF NOT EXISTS persona_guidance_positions(conversation TEXT PRIMARY KEY,epoch INTEGER NOT NULL,revision INTEGER NOT NULL,
      seq INTEGER NOT NULL,time INTEGER NOT NULL);`)
}
