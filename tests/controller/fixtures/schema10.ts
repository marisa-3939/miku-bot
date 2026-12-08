import { createLegacyMikuChatPreset } from '../../../src/miku-chat-preset.ts'
/** Historical migration fixtures remove v11-only structures before declaring their source version. */
import type { DatabaseSync } from 'node:sqlite'

/** Project an owned synthetic fixture to its original schema-10 table layout.
 * @param database - Test-only database, never a deployment connection.
 */
export function schema10Fixture(database: DatabaseSync): void {
  const row = database.prepare("SELECT value FROM meta WHERE key='settings'").get()
  if (row) {
    const { functionalPrompts: _current, chatInference, chatPresets, ...legacy } = JSON.parse(String(row.value))
    database.prepare("UPDATE meta SET value=? WHERE key='settings'").run(JSON.stringify({ ...legacy, chatPresets: {activeId:chatPresets.activeId,presets:chatPresets.presets.map((preset: {id:string;name:string})=>({...createLegacyMikuChatPreset(),id:preset.id,name:preset.name}))}, models: { chat: chatInference.chat.model }, reasoningEffort: chatInference.chat.reasoning.mode === 'custom' ? {chat:chatInference.chat.reasoning.value} : {}, persona: 'Recorded schema-10 character' }))
  }
  database.exec(`DROP TABLE window_refresh_tasks;
    DROP TABLE window_refresh_groups;
    DROP TABLE chat_window_memories;
    DROP TABLE memory_progress;
    DROP TABLE memory_gaps;
    DROP TABLE memory_accounts;
    DROP TABLE memory_people;
    DROP TABLE memory_contexts;
    DROP TABLE memory_bindings;
    DROP TABLE memory_events;
    DROP TABLE memory_revisions;
    DROP TABLE memory_links;
    DROP TABLE memory_tasks;
    DROP TABLE memory_cursors;
    DROP TABLE memory_cycles;
    DROP TABLE memory_searches;
    DROP TABLE memory_reply_actions;
    DROP TABLE memory_index;
    DROP TABLE memory_fts;
    ALTER TABLE companion_conversations DROP COLUMN kind;
    ALTER TABLE companion_conversations DROP COLUMN name;
    ALTER TABLE companion_conversations DROP COLUMN created_at;
    ALTER TABLE companion_conversations DROP COLUMN state;
    ALTER TABLE companion_receipts RENAME TO receipts_v11;
    CREATE TABLE companion_receipts(id TEXT PRIMARY KEY,input_hash TEXT NOT NULL,body TEXT NOT NULL);
    INSERT INTO companion_receipts SELECT id,input_hash,body FROM receipts_v11;
    DROP TABLE receipts_v11;
    DROP TABLE adapter_plugins;
    DROP TABLE conversation_runs;
    DROP TABLE conversation_calls;
    DROP TABLE conversation_meta;
    DROP TABLE conversation_files;
    DROP TABLE conversation_deletions;
    DROP TABLE qq_receipts;
    DROP TABLE qq_recalls;
    DROP TABLE qq_actions;
    PRAGMA user_version=10;`)
}
