/** SQLite authoritative Chat state and transactional request reservations. */
import { migrateInferenceSettings } from './inference-config.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { BotError, digest, settingsSchema, type Settings } from './config.ts'
import { ChatEmotion } from './chat-emotion.ts'
import { readBehaviorConfig } from './behavior-config.ts'
import { migrateAirReading } from './air-reading.ts'
import { trackConversationMetadata } from './conversation-ownership.ts'
import { installUsage, recordUsage } from './model-usage.ts'
import { installEventMemory } from './memory-schema.ts'
import { EventMemory } from './event-memory.ts'
import { chatBudgetKey } from './chat-window.ts'
import { migrateOwnerPrivateIntimacy, migratePromptSettings, migrateSceneSettings, migrateSpeechCapabilityPrompts, readFrozenSettings } from './prompt-migration.ts'
import { installStickers } from './stickers.ts'
import { readWindowEntries, windowEntrySchema, windowSourceMessages } from './window-entries.ts'
import { activePersonEntries } from './window-augmentation.ts'
import { installPersonaMemory, installPersonaRecovery, installPersonaBlocks, installChatParticipation } from './persona-schema.ts'
import { installContinuityMemory } from './continuity-memory.ts'

/** Local controller SQLite version; released dsh Session generations are unaffected. */
export const SCHEMA_VERSION = 39

/** Detached request counts contain no prompt, response or credential fields. */
export interface CallStatistics {
  total: number
  today: number
  retries: number
  roles: Record<string, number>
}

/** Platform-neutral stored message; legacy field names remain readable without rewriting historical rows. */
export interface ConversationMessage {
  id: string
  conversation: string
  selfId: string
  sender: string
  name: string
  time: number
  direction: 'in' | 'out'
  version?: string
  segments: Segment[]
  source?: { adapter: string; conversation: string; message: string; participant: string }
}
/** Compatibility type for retained QQ readers. */
export type QQMessage = ConversationMessage
export interface Segment {
  type: string
  data: Record<string, string | number | boolean | undefined>
}
export class Store {
  private transactionDepth = 0
  private savepointSequence = 0
  readonly db: DatabaseSync
  private clearListeners = new Set<(conversation: string) => void>()

  /** Subscribe a live Chat owner to committed conversation clears.
   * @param listener - Synchronous cancellation callback; persisted invalidation precedes notification.
   * @returns A disposer that removes this listener before controller shutdown.
   */
  onContextCleared(listener: (conversation: string) => void): () => void {
    this.clearListeners.add(listener)
    return () => { this.clearListeners.delete(listener) }
  }
  private callStatisticsCache: { key: string; value: CallStatistics } | undefined
  /** Open state with bounded SQLite lock waiting; timed-out writes still reject without replaying effects.
   * @param path - SQLite database filename or the in-memory database marker.
   * @param busyTimeoutMs - Maximum lock wait for each SQLite operation.
   * @param recoverChatTasks - Whether this connection owns startup recovery; maintenance connections pass false.
   * @param _sourceScope - Retained constructor position for callers upgrading from the retired controller.
   * @param access - Readonly inspection never creates, migrates or recovers state and requires the declared schema.
   * @param inspectionSchema - Exact signed runtime target schema, used only by readonly installation inspection.
   */
  constructor(path: string, busyTimeoutMs = 5000, recoverChatTasks = true,
    _sourceScope: (path: string) => boolean = () => false, access: 'read-write' | 'read-only' = 'read-write',
    inspectionSchema = SCHEMA_VERSION) {
    const timeout = z.number().int().min(0).max(60000).parse(busyTimeoutMs)
    if (path !== ':memory:' && access === 'read-write') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path, { timeout, readOnly: access === 'read-only' })
    const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version)
    if (access === 'read-write' && (version > SCHEMA_VERSION || version > 0 && version < 9)) {
      this.db.close()
      throw new BotError('DB_VERSION', `Local chat requires a schema-9 through schema-${SCHEMA_VERSION} database; preserve older data for explicit conversion`)
    }
    if (access === 'read-only') {
      if (version !== z.number().int().positive().parse(inspectionSchema)) {
        this.db.close()
        throw new BotError('DB_VERSION', 'Readonly inspection requires its exact declared database schema')
      }
      return
    }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL,conversation TEXT NOT NULL,body TEXT NOT NULL, UNIQUE(conversation,id));
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,state TEXT NOT NULL,selected INTEGER NOT NULL,body TEXT,result TEXT,error TEXT);
      CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,path TEXT NOT NULL,name TEXT NOT NULL,mime TEXT NOT NULL,bytes INTEGER NOT NULL,text TEXT);
      CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY,role TEXT NOT NULL,ir_id TEXT,time INTEGER NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,time INTEGER NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_windows(conversation TEXT PRIMARY KEY,generation INTEGER NOT NULL,fingerprint TEXT NOT NULL,through_seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_projections(conversation TEXT NOT NULL,generation INTEGER NOT NULL,seq INTEGER NOT NULL,body TEXT NOT NULL,projection TEXT NOT NULL,PRIMARY KEY(conversation,generation,seq));
      CREATE TABLE IF NOT EXISTS chat_turns(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,epoch INTEGER NOT NULL,generation INTEGER NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_jobs(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,epoch INTEGER NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_memory(conversation TEXT PRIMARY KEY,epoch INTEGER NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_refreshes(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_deliveries(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,epoch INTEGER NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL);
      `)
    installUsage(this.db)
    if (version < 9) this.transaction(() => {
      this.db.exec(`CREATE TABLE companion_conversations(id TEXT PRIMARY KEY,adapter TEXT NOT NULL,body TEXT NOT NULL);
        CREATE TABLE companion_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,conversation TEXT NOT NULL,kind TEXT NOT NULL,entity TEXT NOT NULL,state TEXT);
        CREATE TABLE companion_receipts(id TEXT PRIMARY KEY,input_hash TEXT NOT NULL,body TEXT NOT NULL);`)
      for (const [table, identity, state] of [['messages','id',"NULL"], ['tasks','id','NEW.state'],
        ['chat_jobs','id','NEW.state'], ['chat_deliveries','id','NEW.state']]) {
        for (const action of table === 'messages' ? ['INSERT'] : ['INSERT','UPDATE']) this.db.exec(
          `CREATE TRIGGER companion_${table}_${action.toLowerCase()} AFTER ${action} ON ${table}
           WHEN EXISTS(SELECT 1 FROM companion_conversations WHERE id=NEW.conversation)
           BEGIN INSERT INTO companion_events(conversation,kind,entity,state) VALUES(NEW.conversation,'${table}',NEW.${identity},${state}); END;`)
      }
      this.audit('companion_schema_migration', { from: version, legacyMessages: 'retained', import: 'explicit' })
      this.db.exec('PRAGMA user_version=9')
    })
    if (version < 10) this.transaction(() => {
      this.db.exec(`INSERT INTO call_retry(call_id,retry,dirty)
        SELECT id,coalesce(json_type(body,'$.retry')='true',0),0 FROM calls WHERE 1
        ON CONFLICT(call_id) DO UPDATE SET retry=excluded.retry,dirty=0;
        PRAGMA user_version=10;`)
    })
    if (version < 11) try { this.transaction(() => {
      this.db.exec(`ALTER TABLE companion_conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'main';
        ALTER TABLE companion_conversations ADD COLUMN name TEXT NOT NULL DEFAULT 'Miku';
        ALTER TABLE companion_conversations ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE companion_conversations ADD COLUMN state TEXT NOT NULL DEFAULT 'active';
        ALTER TABLE companion_receipts RENAME TO companion_receipts_v10;
        CREATE TABLE companion_receipts(conversation TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(conversation,id));
        INSERT INTO companion_receipts SELECT 'internal:companion',id,input_hash,body FROM companion_receipts_v10;
        DROP TABLE companion_receipts_v10;
        CREATE TABLE adapter_plugins(id TEXT PRIMARY KEY,enabled INTEGER NOT NULL,config TEXT NOT NULL);
        INSERT INTO adapter_plugins VALUES('internal',1,'{}');
        CREATE TABLE conversation_runs(execution_id TEXT PRIMARY KEY,run_id TEXT NOT NULL,conversation TEXT NOT NULL);
        CREATE INDEX conversation_runs_owner ON conversation_runs(conversation,run_id);
        CREATE TABLE conversation_calls(call_id TEXT PRIMARY KEY,conversation TEXT NOT NULL,purged INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX conversation_calls_owner ON conversation_calls(conversation);
        CREATE TABLE conversation_meta(key TEXT PRIMARY KEY,conversation TEXT NOT NULL);
        CREATE TABLE conversation_files(path TEXT PRIMARY KEY,root TEXT NOT NULL,conversation TEXT NOT NULL,directory INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE conversation_deletions(id TEXT PRIMARY KEY,adapter TEXT NOT NULL,state TEXT NOT NULL,error TEXT,created_at INTEGER NOT NULL,finished_at INTEGER);
        UPDATE companion_conversations SET created_at=coalesce(json_extract(body,'$.importedAt'),0);
        PRAGMA user_version=11;`)
      this.audit('adapter_schema_migration', { from: version, main: 'preserved' })
    }) } catch (error) { this.db.close(); throw error }
    if (version < 12) this.transaction(() => {
      installEventMemory(this.db)
      this.db.exec('PRAGMA user_version=12')
      this.audit('event_memory_schema_migration', { from: version, historicalBackfill: false })
    })
    if (version < 13) this.transaction(() => {
      this.db.exec(`CREATE TABLE qq_receipts(seq INTEGER PRIMARY KEY AUTOINCREMENT,conversation TEXT NOT NULL,id TEXT NOT NULL,
        state TEXT NOT NULL,selected INTEGER NOT NULL,body TEXT NOT NULL,segments TEXT,error TEXT,UNIQUE(conversation,id));
        CREATE INDEX qq_receipts_pending ON qq_receipts(conversation,state,seq);
        CREATE TABLE qq_recalls(seq INTEGER PRIMARY KEY AUTOINCREMENT,conversation TEXT NOT NULL,message TEXT NOT NULL,
          operator TEXT NOT NULL,time INTEGER NOT NULL,epoch INTEGER NOT NULL,UNIQUE(conversation,message));
        CREATE TABLE qq_actions(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL,error TEXT);
        CREATE TRIGGER qq_recall_event AFTER INSERT ON qq_recalls
          BEGIN INSERT INTO companion_events(conversation,kind,entity,state) VALUES(NEW.conversation,'recall',NEW.message,'recalled'); END;
        PRAGMA user_version=13;`)
      this.audit('qq_media_schema_migration', { from: version, legacyMessages: 'retained' })
    })
    this.db.exec(`CREATE TEMP TABLE call_statistics_epoch(value INTEGER NOT NULL);
      INSERT INTO call_statistics_epoch VALUES(0);
      CREATE TEMP TRIGGER call_statistics_insert AFTER INSERT ON main.calls
        BEGIN UPDATE call_statistics_epoch SET value=value+1; END;
      CREATE TEMP TRIGGER call_statistics_update AFTER UPDATE ON main.calls
        BEGIN UPDATE call_statistics_epoch SET value=value+1; END;
      CREATE TEMP TRIGGER call_statistics_delete AFTER DELETE ON main.calls
        BEGIN UPDATE call_statistics_epoch SET value=value+1; END;`)
    if (version < 14) try { this.transaction(() => {
      const original = this.getMeta('settings', {})
      const migrated = migratePromptSettings(original)
      this.setMeta('migration.prompt-settings.v13', original)
      this.setMeta('settings', migrated)
      for (const row of this.db.prepare("SELECT id,body FROM memory_tasks WHERE state NOT IN ('completed','cancelled')").all()) {
        const body = z.record(z.string(), z.unknown()).parse(JSON.parse(String(row.body)))
        if (!('settings' in body)) this.db.prepare('UPDATE memory_tasks SET body=? WHERE id=?').run(
          JSON.stringify({ ...body, settings: readFrozenSettings(original), settingsRevision: 0 }), String(row.id))
      }
      this.setMeta('settings.revision', 1)
      this.audit('prompt_settings_migration', { from: version, activePreset: migrated.chatPresets.activeId })
      this.db.exec('PRAGMA user_version=14')
    }) } catch (error) { this.db.close(); throw error }
    if (version < 15) try { this.transaction(() => {
      const original = this.getMeta('settings', {})
      const migrated = migrateSceneSettings(original)
      this.setMeta('migration.scene-settings.v14', original)
      this.setMeta('settings', migrated)
      this.setMeta('settings.revision', this.settingsRevision() + 1)
      this.db.exec('PRAGMA user_version=15')
      this.audit('scene_settings_migration', { from: 14 })
    }) } catch (error) { this.db.close(); throw error }
    if (version < 16) this.transaction(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS behavior_decisions(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,created_at INTEGER NOT NULL,accepted INTEGER NOT NULL,body TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS behavior_decision_page ON behavior_decisions(created_at);
        CREATE TABLE IF NOT EXISTS behavior_opportunities(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,scope TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,due INTEGER NOT NULL,epoch INTEGER NOT NULL,body TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS behavior_due ON behavior_opportunities(state,due);
        PRAGMA user_version=16;`)
      const qq = this.db.prepare("SELECT config FROM adapter_plugins WHERE id='qq'").get()
      if (qq) {
        const config = JSON.parse(String(qq.config))
        if (typeof config.probability === 'number') {
          this.setMeta('migration.behavior.qq-probability', config.probability)
          const settings = this.settings()
          const rates = [.01,.03,.08,.2,.45]
          const selected = rates.reduce((best,value,index) => Math.abs(value-config.probability)<Math.abs(rates[best]!-config.probability) ? index : best,0)
          settings.behavior.scenes.group.alphaLevel = selected
          this.setMeta('settings',settings)
          delete config.probability
          this.db.prepare("UPDATE adapter_plugins SET config=? WHERE id='qq'").run(JSON.stringify(config))
        }
      }
    })
    if (version < 17) this.transaction(() => {
      const raw = this.getMeta('settings', {})
      const record = z.record(z.string(), z.unknown()).parse(raw)
      this.setMeta('migration.behavior.five-levels', raw)
      this.setMeta('settings', { ...record, behavior: readBehaviorConfig(record['behavior']) })
      this.setMeta('settings.revision', this.settingsRevision() + 1)
      this.db.exec('PRAGMA user_version=17')
      this.audit('direct_scene_behavior_migration', { from: 16 })
    })
    if (version < 18) this.transaction(() => {
      this.setMeta('chat.tool-protocol.version', 1)
      this.db.exec('PRAGMA user_version=18')
      this.audit('lazy_tool_protocol_migration', { from: 17 })
    })
    if (version < 19) this.transaction(() => {
      const settings = this.settings()
      settings.behavior.scenes.owner_private.forceWakeEnabled = true
      this.setMeta('settings', settings)
      this.setMeta('settings.revision', this.settingsRevision() + 1)
      this.db.exec('PRAGMA user_version=19')
      this.audit('owner_force_wake_migration', { windowMs: 40000, count: 3 })
    })
    if (version < 20) this.transaction(() => {
      this.setMeta('migration.behavior.probability', this.getMeta('settings', {}))
      this.setMeta('settings', this.settings())
      this.setMeta('settings.revision', this.settingsRevision() + 1)
      this.db.exec('PRAGMA user_version=20')
      this.audit('choice_score_migration', { scoringVersion: 2 })
    })
    if (version < 21) this.transaction(() => {
      this.setMeta('behavior.plan-protocol.version', 2)
      this.db.exec('PRAGMA user_version=21')
      this.audit('plan_tool_migration', {from:20,protocol:2})
    })
    if (version < 22) this.transaction(() => {
      this.db.exec(`CREATE TABLE memory_progress(conversation TEXT PRIMARY KEY, scheduled_seq INTEGER NOT NULL);
        CREATE TABLE memory_gaps(task TEXT PRIMARY KEY, conversation TEXT NOT NULL, from_seq INTEGER NOT NULL,
          through_seq INTEGER NOT NULL, recovered_by TEXT, recovered_at INTEGER);
        INSERT INTO memory_progress SELECT conversation,through_seq FROM memory_cursors;
        INSERT INTO memory_gaps SELECT id,conversation,coalesce(json_extract(body,'$.rows[0].seq'),0),through_seq,NULL,NULL
          FROM memory_tasks WHERE kind='extract' AND state='archived';
        INSERT INTO memory_progress SELECT conversation,max(through_seq) FROM memory_tasks WHERE kind='extract' GROUP BY conversation
          ON CONFLICT(conversation) DO UPDATE SET scheduled_seq=max(scheduled_seq,excluded.scheduled_seq);
        UPDATE memory_events SET body=json_set(json_remove(body,'$.body'),'$.facts',json_extract(body,'$.body'),
          '$.actualFeelings','','$.reflectionFeelings','','$.migratedFromLegacy',json('true')) WHERE json_type(body,'$.body')='text';
        PRAGMA user_version=22;`)
      this.audit('event_memory_v2_migration', { from: version, revisionHistory: 'preserved' })
    })
    if (version < 23) try { this.transaction(() => {
      const original = this.getMeta('settings', {})
      const migrated = this.settings()
      this.setMeta('migration.chat-inference.v22', original)
      this.setMeta('settings', migrated)
      this.setMeta('settings.revision', this.settingsRevision() + 1)
      this.db.exec('CREATE INDEX IF NOT EXISTS messages_conversation_seq ON messages(conversation,seq); PRAGMA user_version=23')
      this.audit('chat_inference_migration', { from: version, history: 'preserved' })
    }) } catch (error) { this.db.close(); throw error }
    if (version < 24) try { this.transaction(() => {
      this.setMeta('migration.behavior.fixed-timers', this.getMeta('settings', {}))
      this.setMeta('settings', this.settings())
      this.setMeta('settings.revision', this.settingsRevision() + 1)
      const cancelled = this.db.prepare(`SELECT o.id,o.scope,t.state task_state FROM behavior_opportunities o
        LEFT JOIN tasks t ON t.id='behavior:'||o.id WHERE o.kind='timer' AND o.state IN ('pending','queued')
        AND (t.id IS NULL OR t.state='queued') AND NOT EXISTS
        (SELECT 1 FROM behavior_decisions d WHERE d.id='behavior:'||o.id)`).all()
      for (const row of cancelled) {
        this.db.prepare("UPDATE behavior_opportunities SET state='cancelled',body=json_set(body,'$.endReason','fixed_timer_retired') WHERE id=?").run(row.id!)
        this.db.prepare("UPDATE tasks SET state='cancelled',error='FIXED_TIMER_RETIRED' WHERE id=? AND state='queued'").run(`behavior:${String(row.id)}`)
        if (row.task_state === 'queued') this.db.prepare(`UPDATE meta SET value=json_set(value,'$.reserved',max(0,json_extract(value,'$.reserved')-1)) WHERE key=?`).run(`behavior.cycle.${String(row.scope)}`)
      }
      this.db.prepare("UPDATE meta SET value=json_remove(value,'$.next','$.attempts') WHERE key LIKE 'behavior.cycle.%'").run()
      this.setMeta('behavior.timer-protocol.version', 1)
      this.db.exec('PRAGMA user_version=24')
      this.audit('model_timer_migration', { from: version, cancelled: cancelled.length })
    }) } catch (error) { this.db.close(); throw error }
    if (version < 25) this.transaction(() => {
      this.setMeta('speech.protocol.version', 1)
      this.db.exec('PRAGMA user_version=25')
      this.audit('speech_tools_migration', { from: version, history: 'preserved' })
    })
    if(version<26)try {this.transaction(()=>{
      this.setMeta('migration.behavior.air-reading',this.getMeta('settings',{}))
      this.setMeta('settings',this.settings())
      this.setMeta('settings.revision',this.settingsRevision()+1)
      migrateAirReading(this)
      this.db.exec('PRAGMA user_version=26')
      this.audit('air_reading_migration',{from:version,history:'preserved'})
    })}catch(error){this.db.close();throw error}
    if (version < 27) this.transaction(() => {
      installStickers(this)
      this.setMeta('settings', this.settings())
      this.setMeta('settings.revision', this.settingsRevision() + 1)
      this.db.exec('PRAGMA user_version=27')
      this.audit('sticker_cache_migration', { from: version, history: 'preserved', backfill: false })
    })
    if (version < 28) this.transaction(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS person_memories(namespace TEXT NOT NULL,person TEXT NOT NULL,revision INTEGER NOT NULL,
        body TEXT NOT NULL,PRIMARY KEY(namespace,person));
        CREATE TABLE IF NOT EXISTS person_memory_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,namespace TEXT NOT NULL,
          person TEXT NOT NULL,operation TEXT NOT NULL,time INTEGER NOT NULL,body TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS person_memory_revision_owner ON person_memory_revisions(namespace,person,seq);
        CREATE TABLE IF NOT EXISTS person_memory_sources(namespace TEXT NOT NULL,person TEXT NOT NULL,conversation TEXT NOT NULL,
          through_seq INTEGER NOT NULL,PRIMARY KEY(namespace,person,conversation));
        CREATE TABLE IF NOT EXISTS person_memory_merges(namespace TEXT NOT NULL,source TEXT NOT NULL,target TEXT NOT NULL,
          PRIMARY KEY(namespace,source));
        CREATE TABLE IF NOT EXISTS chat_window_entries(conversation TEXT PRIMARY KEY,body TEXT NOT NULL);
        PRAGMA user_version=28;`)
      this.setMeta('settings', this.settings())
      this.setMeta('settings.revision', this.settingsRevision() + 1)
      this.audit('person_memory_migration', { from: version, backfill: false })
    })
    if (version < 29) this.transaction(() => {
      this.db.exec('PRAGMA user_version=29')
      this.audit('independent_agent_migration', { from: version, history: 'preserved', legacyExecutions: 'read-only' })
    })
    if (version < 30) this.transaction(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS window_refresh_groups(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,epoch INTEGER NOT NULL,
        generation INTEGER NOT NULL,cutoff INTEGER NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL,body TEXT NOT NULL,error TEXT,applied_at INTEGER);
        CREATE INDEX IF NOT EXISTS window_refresh_owner ON window_refresh_groups(conversation,epoch,applied_at);
        CREATE TABLE IF NOT EXISTS window_refresh_tasks(id TEXT PRIMARY KEY,group_id TEXT NOT NULL REFERENCES window_refresh_groups(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL,error TEXT);
        CREATE INDEX IF NOT EXISTS window_refresh_children ON window_refresh_tasks(group_id);
        CREATE TABLE IF NOT EXISTS chat_window_memories(conversation TEXT NOT NULL,generation INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(conversation,generation));
        PRAGMA user_version=30;`)
      this.audit('async_window_migration',{from:version,history:'preserved'})
    })
    if (version < 31) this.transaction(() => {
      installContinuityMemory(this.db)
      this.db.exec('PRAGMA user_version=31')
      this.audit('continuity_storage_migration', { from: version, history: 'preserved' })
    })
    if (version < 32) this.transaction(() => {
      installPersonaMemory(this.db)
      this.db.exec('PRAGMA user_version=32')
      this.audit('persona_memory_migration', { from: version, history: 'preserved' })
    })
    if (version < 33) this.transaction(() => {
      installPersonaRecovery(this.db)
      this.db.exec('PRAGMA user_version=33')
      this.audit('persona_recovery_migration', { from: version, history: 'preserved' })
    })
    if (version < 34) this.transaction(() => {
      installPersonaBlocks(this.db)
      this.db.exec('PRAGMA user_version=34')
      this.audit('persona_summary_blocks_migration', { from: version, history: 'preserved', automaticBackfill: false })
    })
    if (version < 35) try { this.transaction(() => {
      installChatParticipation(this.db)
      this.db.exec(`UPDATE persona_jobs SET state='superseded',error='PARTICIPATION_REQUIRED'
        WHERE kind IN ('short','guidance') AND state='ready' AND json_type(body,'$.raw') IS NULL
        AND NOT EXISTS(SELECT 1 FROM chat_jobs j JOIN call_usage u ON u.run_id=json_extract(j.body,'$.runId') WHERE j.id='persona:'||persona_jobs.id);
        UPDATE chat_jobs SET state='superseded' WHERE id IN (SELECT 'persona:'||id FROM persona_jobs WHERE error='PARTICIPATION_REQUIRED');
        UPDATE memory_tasks SET state='archived',error='PARTICIPATION_REQUIRED' WHERE kind='middle' AND state='ready'
        AND NOT EXISTS(SELECT 1 FROM chat_jobs j JOIN call_usage u ON u.run_id=json_extract(j.body,'$.runId') WHERE j.id LIKE memory_tasks.id||':%');
        UPDATE window_refresh_tasks SET state='frozen',error='PARTICIPATION_REQUIRED' WHERE kind IN ('history','recent') AND state='ready'
        AND NOT EXISTS(SELECT 1 FROM chat_jobs j JOIN call_usage u ON u.run_id=json_extract(j.body,'$.runId')
          WHERE j.id=window_refresh_tasks.id||':'||coalesce(json_extract(window_refresh_tasks.body,'$.attempt'),0));
        UPDATE window_refresh_groups SET state='frozen',error='PARTICIPATION_REQUIRED' WHERE state IN ('queued','running')
          AND id IN(SELECT group_id FROM window_refresh_tasks WHERE error='PARTICIPATION_REQUIRED');
        UPDATE persona_pressure SET due_at=NULL,body='{"count":0,"first":0,"last":0}';`)
      this.db.exec('PRAGMA user_version=35')
      this.audit('chat_participation_migration', { from: version,
        messagesThrough: Number(this.db.prepare('SELECT coalesce(max(seq),0) n FROM messages').get()!.n), automaticBackfill: false })
    }) } catch(error) { this.db.close(); throw error }
    if(version<36) this.transaction(()=>{
      this.db.exec(`UPDATE chat_jobs SET body=json_set(body,'$.retryState',json_object('version',1,'repairUsed',json(CASE WHEN coalesce(json_extract(body,'$.retries'),0)>0 THEN 'true' ELSE 'false' END)))
        WHERE json_type(body,'$.retryState') IS NULL; PRAGMA user_version=36;`)
      this.audit('classified_retry_migration',{from:version,history:'preserved',automaticReplay:false})
    })
    if (version < 37) try { this.transaction(() => {
      const original = this.getMeta('settings', {})
      const migrated = migrateSpeechCapabilityPrompts(original)
      this.setMeta('migration.speech-capabilities.v36', original)
      if (migrated.changedBlocks) {
        this.setMeta('settings', migrated.settings)
        this.setMeta('settings.revision', this.settingsRevision() + 1)
      }
      this.audit('speech_capabilities_migration', { from: version, changedBlocks: migrated.changedBlocks, automaticReplay: false })
      this.db.exec('PRAGMA user_version=37')
    }) } catch (error) { this.db.close(); throw error }
    if (version < 38) try { this.transaction(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS conversation_plugin_commands(conversation TEXT NOT NULL,message TEXT NOT NULL,plugin TEXT NOT NULL,epoch INTEGER NOT NULL,result TEXT NOT NULL,PRIMARY KEY(conversation,message));
        CREATE TABLE IF NOT EXISTS story_sessions(id TEXT PRIMARY KEY,conversation TEXT NOT NULL,epoch INTEGER NOT NULL,state TEXT NOT NULL,entered_at INTEGER NOT NULL,last_activity INTEGER NOT NULL,ended_at INTEGER,reason TEXT,body TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS story_session_active ON story_sessions(conversation) WHERE state IN ('entering','active','closing');
        CREATE TABLE IF NOT EXISTS plugin_hidden_messages(conversation TEXT NOT NULL,message TEXT NOT NULL,story TEXT,kind TEXT NOT NULL,PRIMARY KEY(conversation,message));
        CREATE INDEX IF NOT EXISTS plugin_hidden_story ON plugin_hidden_messages(story);
        CREATE TABLE IF NOT EXISTS context_overrides(conversation TEXT NOT NULL,id TEXT NOT NULL,seq INTEGER NOT NULL,body TEXT NOT NULL,story TEXT NOT NULL UNIQUE,PRIMARY KEY(conversation,id));
        CREATE TABLE IF NOT EXISTS chat_window_frames(conversation TEXT PRIMARY KEY,body TEXT NOT NULL);
        CREATE VIEW IF NOT EXISTS context_messages AS SELECT seq,id,conversation,body FROM messages m WHERE NOT EXISTS
          (SELECT 1 FROM plugin_hidden_messages h WHERE h.conversation=m.conversation AND h.message=m.id)
          UNION ALL SELECT seq,id,conversation,body FROM context_overrides;
        PRAGMA user_version=38;`)
    }) } catch (error) { this.db.close(); throw error }
    if (version < 39) try { this.transaction(() => {
      const original = this.getMeta('settings', {})
      const migrated = migrateOwnerPrivateIntimacy(original)
      this.setMeta('migration.owner-private-intimacy.v38', original)
      if (migrated.changedScenes) {
        this.setMeta('settings', migrated.settings)
        this.setMeta('settings.revision', this.settingsRevision() + 1)
      }
      this.db.exec('PRAGMA user_version=39')
      this.audit('owner_private_intimacy_migration', { from: version, changedScenes: migrated.changedScenes, automaticReplay: false })
    }) } catch (error) { this.db.close(); throw error }
    if (recoverChatTasks) {
      this.db.prepare("UPDATE qq_receipts SET state='pending' WHERE state='preparing'").run()
      this.db.prepare("UPDATE qq_actions SET state='unknown',error='ONEBOT_OUTCOME_UNKNOWN' WHERE state='sending'").run()
      for (const row of this.db.prepare("SELECT id,body FROM chat_jobs WHERE state='running'").all()) {
        const job = z.object({ runId: z.string().nullable() }).loose().parse(JSON.parse(String(row.body)))
        if (job.runId === null) continue
        const run = this.getMeta(`role.run.${job.runId}`, null)
        const completed = z.object({ state: z.literal('completed'), activeCall: z.null(), executionId: z.uuid() }).loose().safeParse(run)
        if (completed.success && (z.object({state:z.literal('completed')}).loose().safeParse(this.getMeta(`role.execution.${completed.data.executionId}`, null)).success || z.object({closed:z.literal(true)}).loose().safeParse(this.getMeta(`role.process.${completed.data.executionId}`, this.getMeta(`role.container.${completed.data.executionId}`, null))).success))
          this.db.prepare("UPDATE chat_jobs SET state='ready' WHERE id=?").run(String(row.id))
      }
      this.db.prepare("UPDATE chat_deliveries SET state='unknown' WHERE state='sending'").run()
      this.db.prepare(`UPDATE tasks SET state='queued' WHERE state='generating' AND EXISTS
        (SELECT 1 FROM chat_jobs j WHERE j.conversation=tasks.conversation AND j.state IN ('ready','waiting','completed','failed','superseded')
        AND j.id LIKE coalesce(json_extract(tasks.result,'$.dispatchId'),tasks.id)||':%')`).run()
      this.db
        .prepare(
          "UPDATE tasks SET state='interrupted',error='Process stopped during generation; no automatic resend' WHERE state='generating'",
        )
        .run()
      this.db
        .prepare(
          "UPDATE tasks SET state='unknown',error='Send acknowledgement was not committed; inspect before retry' WHERE state='sending'",
        )
        .run()
    }
  }
  /** Synchronous nested owners share the outer checkpoint through SQLite savepoints. */
  transaction<T>(work: () => T): T {
    const nested = this.transactionDepth > 0 || (this.db as DatabaseSync & {isTransaction?:boolean}).isTransaction === true
    const savepoint = `miku_owned_${++this.savepointSequence}`
    this.db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE')
    this.transactionDepth++
    try {
      const value = work()
      if(value instanceof Promise)throw new BotError('ASYNC_TRANSACTION','SQLite transaction callbacks must be synchronous')
      this.db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT')
      return value
    } catch (error) {
      if(nested){this.db.exec(`ROLLBACK TO ${savepoint}`);this.db.exec(`RELEASE ${savepoint}`)}
      else this.db.exec('ROLLBACK')
      throw error
    } finally {this.transactionDepth--}
  }
  getMeta<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)
    return row ? (JSON.parse(String(row.value)) as T) : fallback
  }
  setMeta(key: string, value: unknown): void {
    this.db
      .prepare('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(value))
    trackConversationMetadata(this.db, key, value)
  }
  settings(): Settings {
    const value = z.record(z.string(), z.unknown()).parse(migrateInferenceSettings(this.getMeta('settings', {})))
    return settingsSchema.parse({ ...value, behavior: readBehaviorConfig(value.behavior) })
  }
  /** Read the persisted revision used by optimistic administrator writes.
   * @returns Current revision, incremented by each committed settings save.
   */
  settingsRevision(): number { return z.number().int().nonnegative().parse(this.getMeta('settings.revision', 0)) }
  saveSettings(value: unknown): Settings {
    const config = settingsSchema.parse(value)
    this.setMeta('settings', config)
    this.setMeta('settings.revision', this.settingsRevision() + 1)
    this.audit('settings_changed', { digest: digest(config) })
    return config
  }
  audit(kind: string, body: unknown): void {
    this.db.prepare('INSERT INTO audit(time,kind,body) VALUES(?,?,?)').run(Date.now(), kind, JSON.stringify(body))
  }
  append(message: QQMessage): boolean {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO messages(id,conversation,body) VALUES(?,?,?)')
      .run(message.id, message.conversation, JSON.stringify(message))
    return Number(result.changes) > 0
  }
  context(conversation: string, limit = this.settings().chatContext.retainedMessages): QQMessage[] {
    return this.db
      .prepare('SELECT body FROM context_messages WHERE conversation=? ORDER BY seq DESC LIMIT ?')
      .all(conversation, limit)
      .reverse()
      .map(row => JSON.parse(String(row.body)) as QQMessage)
  }
  /** Read the retained window plus newly received records without advancing its generation.
   * @param conversation - Isolated QQ conversation.
   * @returns Stored QQ messages in receipt order, without request evidence reconstruction.
   */
  visibleContext(conversation: string): QQMessage[] {
    const entries = readWindowEntries(this, conversation)
    if (entries) {
      const through = Number(this.db.prepare('SELECT through_seq FROM chat_windows WHERE conversation=?').get(conversation)?.through_seq ?? 0)
      const incoming = this.db.prepare('SELECT body FROM context_messages WHERE conversation=? AND seq>? ORDER BY seq').all(conversation, through)
        .map(row => JSON.parse(String(row.body)) as ConversationMessage)
      return [...new Map([...windowSourceMessages(activePersonEntries(this, entries, conversation)), ...incoming].map(message => [message.id, message])).values()]
    }
    const saved = this.db.prepare('SELECT generation FROM chat_windows WHERE conversation=?').get(conversation)
    if (!saved) {
      if (this.getMeta<number>(`chat.seed.${conversation}`, 0)) return this.db.prepare('SELECT body FROM context_messages WHERE conversation=? ORDER BY seq')
        .all(conversation).map(row => JSON.parse(String(row.body)) as ConversationMessage)
      return this.context(conversation)
    }
    const first = this.db.prepare('SELECT min(seq) first FROM chat_projections WHERE conversation=? AND generation=?')
      .get(conversation, Number(saved.generation))
    if (first?.first === null || first?.first === undefined) return this.context(conversation)
    return this.db.prepare('SELECT body FROM context_messages WHERE conversation=? AND seq>=? ORDER BY seq')
      .all(conversation, first.first).map(row => JSON.parse(String(row.body)) as QQMessage)
  }
  /** Capture a conversation's receipt-order cutoff before asynchronous reply preparation.
   * @param conversation - QQ conversation owner.
   * @returns Latest stored sequence, or zero for an empty conversation.
   */
  messageSequence(conversation: string): number {
    return Number(this.db.prepare('SELECT coalesce(max(seq),0) seq FROM messages WHERE conversation=?').get(conversation)?.seq)
  }
  /** Read only records admitted by a particular reply snapshot.
   * @param id - Controller-owned dispatch identity.
   * @returns Frozen QQ messages; an unprepared or cleared reply has no admitted records.
   */
  chatTurnContext(id: string): QQMessage[] {
    const turn = this.db.prepare('SELECT body FROM chat_turns WHERE id=?').get(id)
    if (turn) {
      const saved = z.object({ entries: z.array(windowEntrySchema).optional() }).loose().parse(JSON.parse(String(turn.body)))
      if (saved.entries) return windowSourceMessages(saved.entries)
    }
    return this.db.prepare(`SELECT p.body FROM chat_turns t JOIN chat_projections p
      ON p.conversation=t.conversation AND p.generation=t.generation
      JOIN json_each(t.body,'$.sequences') s ON p.seq=s.value WHERE t.id=? ORDER BY p.seq`)
      .all(id).map(row => JSON.parse(String(row.body)) as QQMessage)
  }
  /** Release a settled reply snapshot and projections no longer owned by a window or waiting reply.
   * @param id - Original dispatch identity.
   */
  closeChatTurn(id: string): void {
    this.db.prepare('DELETE FROM chat_turns WHERE id=?').run(id)
    this.db.prepare(`DELETE FROM chat_projections WHERE NOT EXISTS
      (SELECT 1 FROM chat_windows w WHERE w.conversation=chat_projections.conversation AND w.generation=chat_projections.generation)
      AND NOT EXISTS (SELECT 1 FROM chat_turns t WHERE t.conversation=chat_projections.conversation AND t.generation=chat_projections.generation)`).run()
  }
  clearContext(conversation: string): void {
    this.transaction(() => {
      new ChatEmotion(this).clear(conversation)
      const next = this.contextEpoch(conversation) + 1
      if (!Number.isSafeInteger(next)) throw new BotError('CONTEXT_EPOCH', 'Conversation clear counter exceeds its supported range')
      this.setMeta(`context.epoch.${conversation}`, next)
      new EventMemory(this).clearDebug(conversation)
      for (const table of ['conversation_plugin_commands','story_sessions','plugin_hidden_messages','context_overrides','chat_window_frames']) this.db.prepare(`DELETE FROM ${table} WHERE conversation=?`).run(conversation)
      this.db.prepare('DELETE FROM messages WHERE conversation=?').run(conversation)
      for (const table of ['persona_queue_progress','persona_guide_checks','persona_guide_injections']) this.db.prepare(`DELETE FROM ${table} WHERE conversation=?`).run(conversation)
      this.db.prepare('DELETE FROM persona_prefixes WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM chat_participation_requests WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM chat_reply_receipts WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM chat_summary_skips WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM persona_guidance_positions WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM persona_pressure WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM persona_guidance WHERE conversation=?').run(conversation)
      this.db.prepare("UPDATE persona_submissions SET state='cancelled' WHERE conversation=? AND state='pending'").run(conversation)
      this.db.prepare("UPDATE persona_jobs SET state='cancelled',error='CONTEXT_CLEARED' WHERE conversation=? AND state IN ('ready','running','frozen','superseded')").run(conversation)
      this.db.prepare('DELETE FROM chat_turns WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM chat_projections WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM meta WHERE key=?').run(`behavior.force-wake.${conversation}`)
      this.db.prepare('DELETE FROM chat_windows WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM chat_window_entries WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM chat_window_memories WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM window_refresh_groups WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM chat_memory WHERE conversation=?').run(conversation)
      this.db.prepare('DELETE FROM chat_refreshes WHERE conversation=?').run(conversation)
      this.db.prepare("UPDATE chat_jobs SET state='cancelled' WHERE conversation=? AND state NOT IN ('completed','failed','superseded')").run(conversation)
      this.db.prepare("UPDATE chat_deliveries SET state='cancelled' WHERE conversation=? AND state IN ('ready','waiting')").run(conversation)
      this.db.prepare('DELETE FROM meta WHERE key=?').run(chatBudgetKey(conversation))
      this.db.prepare("UPDATE tasks SET state='cancelled',error='CONTEXT_CLEARED' WHERE conversation=? AND state IN ('queued','evaluating','generating','waiting_model','delivering')").run(conversation)
      this.audit('context_cleared', { conversation })
    })
    for (const listener of this.clearListeners) {
      try { listener(conversation) }
      catch (error) { process.stderr.write(JSON.stringify({ code: 'CHAT_CLEAR_CALLBACK_FAILED', error: error instanceof Error ? error.name : 'unknown' }) + '\n') }
    }
  }
  /** Identify the current clear generation for message and tool owners.
   * @param conversation - Scoped QQ conversation identity.
   * @returns Monotonic counter; clearing never restores older messages or resumes their tasks.
   */
  contextEpoch(conversation: string): number {
    const epoch = this.getMeta<number>(`context.epoch.${conversation}`, 0)
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new BotError('CONTEXT_EPOCH', 'Stored conversation clear counter is invalid')
    return epoch
  }
  conversations(): { id: string; count: number }[] {
    return this.db
      .prepare('SELECT conversation id,count(*) count FROM messages GROUP BY conversation ORDER BY max(seq) DESC')
      .all()
      .map(row => ({ id: String(row.id), count: Number(row.count) }))
  }
  /** Reserve one ordinary Chat request; retired evolution roles cannot allocate work.
   * @param role - The Chat role selected by the controller.
   * @param irId - Historical task argument; new Chat requests cannot bind to an evolution task.
   * @param _revision - Historical task revision, unused by ordinary Chat.
   * @param reserved - Checkpoint callback committed atomically with the reservation.
   * @returns Durable request identity.
   */
  reserveCall(role: string, irId?: string, _revision?: number, reserved?: (id: string) => void): string {
    if (role !== 'chat' || irId !== undefined)
      throw new BotError('EVOLUTION_RETIRED', 'Self-evolution has been retired; only ordinary Chat can reserve requests')
    return this.transaction(() => {
      const id = randomUUID()
      this.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run(id, role, null, Date.now(), 'started', '{}')
      reserved?.(id)
      return id
    })
  }
  finishCall(id: string, state: string, body: unknown): void {
    const write = () => {
      const result = this.db.prepare('UPDATE calls SET state=?,body=? WHERE id=?').run(state, JSON.stringify(body), id)
      if (Number(result.changes)) recordUsage(this.db, id, body)
    }
    if (this.db.isTransaction) write()
    else this.transaction(write)
  }
  calls(): unknown[] {
    return this.db.prepare('SELECT id,role,ir_id,time,state,body FROM calls ORDER BY time DESC LIMIT 500').all()
  }
  /** Aggregate counts without copying private response bodies into JavaScript.
   * @param dayStart - Inclusive start of the administrator's current reporting day, in milliseconds.
   * @returns Detached counts; call-table writes, external commits and day changes invalidate summary reuse, and transactions never populate the JavaScript cache. Retry markers are persisted separately from request bodies. Normal controller writes update both in one transaction; direct SQL body edits invalidate only their own compact marker. Count reads never scan settled request bodies.
   */
  callStatistics(dayStart: number): CallStatistics {
    const inTransaction = this.db.isTransaction
    const observed = this.db.prepare('SELECT value FROM temp.call_statistics_epoch').get()
    const changes = observed?.value
    const version = this.db.prepare('PRAGMA data_version').get()?.data_version
    const key = `${dayStart}:${changes}:${version}`
    if (!inTransaction && this.callStatisticsCache?.key === key)
      return structuredClone(this.callStatisticsCache.value)
    let value: CallStatistics
    if (!inTransaction) this.db.exec('BEGIN')
    try {
      const row = this.db.prepare('SELECT count(*) total,coalesce(sum(time >= ?),0) today FROM calls').get(dayStart)
      const retries = Number(this.db.prepare(`SELECT coalesce(sum(CASE WHEN r.dirty=1
        THEN coalesce(json_type(c.body,'$.retry')='true',0) ELSE r.retry END),0) n
        FROM call_retry r JOIN calls c ON c.id=r.call_id`).get()?.n)
      const roles: Record<string, number> = {}
      for (const role of this.db.prepare('SELECT role,count(*) n FROM calls GROUP BY role').all())
        roles[String(role.role)] = Number(role.n)
      value = { total: Number(row?.total), today: Number(row?.today), retries, roles }
      if (!inTransaction) this.db.exec('COMMIT')
    } catch (error) {
      if (!inTransaction) this.db.exec('ROLLBACK')
      throw error
    }
    if (!inTransaction) this.callStatisticsCache = { key, value }
    return structuredClone(value)
  }
  /** Read request identities and outcomes without loading private prompt or response bodies.
   * @returns At most 500 recent request metadata rows in descending time order.
   */
  callSummaries(): unknown[] {
    return this.db.prepare('SELECT id,role,ir_id,time,state FROM calls ORDER BY time DESC LIMIT 500').all()
  }
  close(): void {
    this.db.close()
  }
}
