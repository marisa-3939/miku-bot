import { submitPersonaText,personaEventCandidates } from './persona-outbox.ts'
/** Durable episodic events, source-checked revisions and authorization-filtered retrieval. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store, ConversationMessage } from './store.ts'
import { BotError } from './config.ts'
import { MemoryIdentities } from './memory-identities.ts'
import type { Branded } from './shared/brand/index.ts'

/** Stable event identity, independent of platform message identities. */
export type MemoryEventId = Branded<'MemoryEvent'>
const text = z.string().trim().min(1)
/** Model-created event material is validated before any database mutation. */
export const eventDraftSchema = z.object({ title: text.max(240), tags: z.array(text.max(120)).min(1).max(24),
  facts: text.max(12000), actualFeelings: z.string().max(12000), reflectionFeelings: z.string().max(12000), occurredAt: text.max(120), heat: z.number().int().min(1).max(6),
  messages: z.array(text).min(1).max(256) }).strict().refine(value => value.facts.length + value.actualFeelings.length + value.reflectionFeelings.length <= 12000, 'Memory text exceeds 12000 characters')
/** One extraction can only revise the previous extraction's event IDs. */
export const extractionSchema = z.object({ create: z.array(eventDraftSchema).max(100),
  update: z.array(z.object({ id: text, revision: z.number().int().positive(), event: eventDraftSchema }).strict()).max(100),
  withdraw: z.array(z.object({ id: text, revision: z.number().int().positive() }).strict()).max(100) }).strict()
const sourceSchema = z.object({ message: text, seq: z.number().int().nonnegative(), platform: text, account: text, time: z.number(),
  kind: z.enum(['participant','bot']).optional(), original: z.object({ adapter: text, conversation: text, message: text, participant: text }).strict().optional() }).strict()
/** Readable event representation retains immutable source accounts rather than merged-person snapshots. */
const currentEventSchema = z.object({ id: text, namespace: text, conversation: text, revision: z.number().int().positive(),
  title: text, tags: z.array(text), facts: text, actualFeelings: z.string(), reflectionFeelings: z.string(), migratedFromLegacy: z.boolean().optional(), occurredAt: text, heat: z.number().int().min(0).max(6),
  status: z.enum(['active', 'frozen', 'withdrawn', 'merged']), sources: z.array(sourceSchema),
  createdAt: z.number(), updatedAt: z.number(), task: text, mergedInto: text.nullable() }).strict()
/** Read historical event revisions without rewriting their original JSON.
 * @param value - Persisted event material.
 * @returns Three-field event projection.
 */
function upgradeEvent(value: unknown): unknown {
  const old = z.object({ body: z.string() }).loose().safeParse(value)
  if (!old.success) return value
  const { body, ...rest } = old.data
  return { ...rest, facts: body, actualFeelings: '', reflectionFeelings: '', migratedFromLegacy: true }
}
/** Versioned reader for current events and immutable historical revisions. */
export const eventSchema = z.preprocess(upgradeEvent, currentEventSchema)
/** Event read from the controller database. */
export type MemoryEvent = z.infer<typeof eventSchema>
/** Index providers receive only authorized candidates and return IDs with current revisions. */
export interface MemoryVectorSearch {
  search(query: string, candidates: { id: string; revision: number }[], exclude: string[], signal?: AbortSignal): Promise<{ id: string; revision: number }[]>
}
/** Search parameters never contain a caller-selected namespace or conversation. */
export const memorySearchSchema = z.object({ query: text.max(1000), platform: text.optional(), account: text.optional(),
  from: z.number().optional(), through: z.number().optional() }).strict()

/** Tokenize text with the installed ICU word segmenter; query and index use the same projection. */
export function memoryTerms(value: string): string {
  return [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(value.normalize('NFKC').toLowerCase())]
    .filter(part => part.isWordLike).map(part => part.segment).join(' ')
}

/** Own all event edits, search stages and reply-triggered thaw operations. */
export class EventMemory {
  readonly identities: MemoryIdentities
  constructor(readonly store: Store) { this.identities = new MemoryIdentities(store) }

  /** Read one validated event, including withdrawn revisions for administration. */
  get(id: string): MemoryEvent {
    const row = this.store.db.prepare('SELECT body FROM memory_events WHERE id=?').get(id)
    if (!row) throw new BotError('MEMORY_EVENT_MISSING', 'Memory event does not exist')
    return eventSchema.parse(JSON.parse(String(row.body)))
  }
  /** List a bounded page for local administration; production tools use search instead. */
  list(namespace: string, offset = 0, status?: string, query = ''): MemoryEvent[] {
    return this.store.db.prepare(`SELECT body FROM memory_events WHERE namespace=? AND (? IS NULL OR status=?)
      AND (?='' OR instr(lower(json_extract(body,'$.title')||' '||coalesce(json_extract(body,'$.facts'),json_extract(body,'$.body'))||' '||coalesce(json_extract(body,'$.actualFeelings'),'')||' '||coalesce(json_extract(body,'$.reflectionFeelings'),'')),lower(?))>0)
      ORDER BY updated_at DESC,id LIMIT 100 OFFSET ?`).all(namespace, status ?? null, status ?? null, query, query, offset)
      .map(row => eventSchema.parse(JSON.parse(String(row.body))))
  }
  /** Persist an event and both search projections inside the caller's transaction. */
  save(event: MemoryEvent, operation: string, substantive = true): void {
    if(!this.store.db.isTransaction){this.store.transaction(()=>this.save(event,operation,substantive));return}
    eventSchema.parse(event)
    if (event.facts.length + event.actualFeelings.length + event.reflectionFeelings.length > 12000) throw new BotError('MEMORY_TEXT_TOO_LONG', 'Memory text exceeds 12000 characters')
    const old = this.store.db.prepare('SELECT change_seq FROM memory_events WHERE id=?').get(event.id)
    const record = this.store.db.prepare('INSERT INTO memory_revisions(event,operation,time,body) VALUES(?,?,?,?)')
      .run(event.id, operation, Date.now(), JSON.stringify(event))
    this.store.db.prepare(`INSERT INTO memory_events VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      revision=excluded.revision,heat=excluded.heat,status=excluded.status,updated_at=excluded.updated_at,
      change_seq=excluded.change_seq,body=excluded.body`).run(event.id, event.namespace, event.conversation, event.revision,
      event.heat, event.status, event.updatedAt, substantive ? Number(record.lastInsertRowid) : Number(old?.change_seq ?? 0), JSON.stringify(event))
    this.store.db.prepare('DELETE FROM memory_fts WHERE id=?').run(event.id)
    if (['active', 'frozen'].includes(event.status)) this.store.db.prepare('INSERT INTO memory_fts(id,terms) VALUES(?,?)')
      .run(event.id, memoryTerms(`${event.title}\n${event.tags.join(' ')}\n${event.facts}\n${event.actualFeelings}\n${event.reflectionFeelings}`))
    this.store.db.prepare(`INSERT INTO memory_index VALUES(?,?,?,NULL) ON CONFLICT(event) DO UPDATE SET
      revision=excluded.revision,operation=excluded.operation,error=NULL`).run(event.id, event.revision,
      ['withdrawn', 'merged'].includes(event.status) ? 'delete' : 'upsert')
    const retainedSources=event.sources.filter(source=>this.store.db.prepare('SELECT 1 FROM context_messages WHERE conversation=? AND id=?').get(event.conversation,source.message))
    if(substantive)submitPersonaText(this.store,event.conversation,'event',event.id,event.revision,0,Math.max(0,...event.sources.map(source=>source.seq)),JSON.stringify(event),
      retainedSources.map(source=>({conversation:event.conversation,message:source.message})),retainedSources.length!==event.sources.length||!retainedSources.length,
      personaEventCandidates(retainedSources.map(source=>({conversation:event.conversation,message:source.message})),Math.max(0,...retainedSources.map(source=>source.time)),event))
  }
  /** Commit a complete extraction with source checks and optimistic revision checks. */
  extract(task: string, conversation: string, drafts: unknown, messages: { seq: number; message: ConversationMessage }[],
    previous: readonly MemoryEvent[], through: number, now = Date.now(), after?: number, validateOnly = false): string[] {
    const parsed = extractionSchema.parse(drafts), context = this.identities.context(conversation)
    const known = new Map(messages.map(item => [item.message.id, item]))
    const editable = new Map(previous.map(event => [event.id, event]))
    const seen = new Set<string>()
    const check = (id: string, revision: number): MemoryEvent => {
      if (seen.has(id) || editable.get(id)?.revision !== revision) throw new BotError('MEMORY_EDIT_SCOPE', 'Only the previous summary events may be revised once')
      seen.add(id)
      const current = this.get(id)
      if (current.revision !== revision || current.namespace !== context.namespace || current.conversation !== conversation)
        throw new BotError('MEMORY_REVISION_CONFLICT', 'Memory was edited after this summary was frozen')
      return current
    }
    const material = (draft: z.infer<typeof eventDraftSchema>, old?: MemoryEvent): MemoryEvent => {
      const sources = draft.messages.map(id => {
        const value = known.get(id)
        if (!value) throw new BotError('MEMORY_SOURCE_INVALID', 'Summary referenced a message outside its frozen window')
        return { message: id, seq: value.seq, platform: context.platform, account: value.message.sender, time: value.message.time,
          kind: value.message.direction === 'out' ? 'bot' as const : 'participant' as const,
          ...(value.message.source === undefined ? {} : { original: value.message.source }) }
      })
      if (!sources.some(source => source.seq > (old ? 0 : after ?? Number(this.store.db.prepare('SELECT through_seq FROM memory_cursors WHERE conversation=?').get(conversation)?.through_seq ?? 0))))
        throw new BotError('MEMORY_SOURCE_DUPLICATE', 'A new event needs a newly summarized message')
      return { id: old?.id ?? randomUUID(), namespace: context.namespace, conversation, revision: (old?.revision ?? 0) + 1,
        title: draft.title, tags: [...new Set(draft.tags)], facts: draft.facts, actualFeelings: draft.actualFeelings, reflectionFeelings: draft.reflectionFeelings, occurredAt: draft.occurredAt,
        heat: old ? Math.max(old.heat, 2) : draft.heat, status: 'active',
        sources: [...new Map([...(old?.sources ?? []), ...sources].map(source => [source.message, source])).values()],
        task, createdAt: old?.createdAt ?? now, updatedAt: now, mergedInto: null }
    }
    if(validateOnly) {
      const validate=(event:MemoryEvent)=>{eventSchema.parse(event);if(event.facts.length+event.actualFeelings.length+event.reflectionFeelings.length>12000)throw new BotError('MEMORY_TEXT_TOO_LONG','Memory text exceeds 12000 characters')}
      for(const draft of parsed.create)validate(material(draft))
      for(const update of parsed.update)validate(material(update.event,check(update.id,update.revision)))
      for(const remove of parsed.withdraw)check(remove.id,remove.revision)
      return []
    }
    const changed: string[] = []
    this.store.transaction(() => {
      if (this.store.db.prepare("SELECT id FROM memory_tasks WHERE id=? AND state='completed'").get(task)) return
      for (const draft of parsed.create) { const event = material(draft); this.save(event, 'extract'); changed.push(event.id) }
      for (const update of parsed.update) {
        const old = check(update.id, update.revision), event = material(update.event, old)
        const substantive = event.facts !== old.facts || event.actualFeelings !== old.actualFeelings || event.title !== old.title || event.occurredAt !== old.occurredAt ||
          [...event.tags].sort().join('\n') !== [...old.tags].sort().join('\n')
        if (!substantive) { event.heat = old.heat; event.status = old.status }
        this.save(event, 'correct', substantive)
        if (substantive) changed.push(event.id)
      }
      for (const remove of parsed.withdraw) {
        const old = check(remove.id, remove.revision)
        this.save({ ...old, revision: old.revision + 1, status: 'withdrawn', updatedAt: now, task }, 'withdraw')
      }
      this.store.db.prepare(`INSERT INTO memory_cursors VALUES(?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET
        last_task=CASE WHEN excluded.through_seq>=through_seq THEN excluded.last_task ELSE last_task END,
        through_seq=max(through_seq,excluded.through_seq),last_at=excluded.last_at`).run(conversation, through, task, now)
      this.store.db.prepare("UPDATE memory_tasks SET state='completed',error=NULL WHERE id=?").run(task)
      this.store.db.prepare('INSERT INTO memory_progress VALUES(?,?) ON CONFLICT(conversation) DO UPDATE SET scheduled_seq=max(scheduled_seq,excluded.scheduled_seq)').run(conversation,through)
      this.store.db.prepare("UPDATE memory_gaps SET recovered_by=?,recovered_at=? WHERE task=? OR task=(SELECT json_extract(body,'$.recoveryOf') FROM memory_tasks WHERE id=?)").run(task,now,task,task)
    })
    return changed
  }
  /** Select authorized events before applying any ranking or top-k limit. */
  candidates(conversation: string, input: z.infer<typeof memorySearchSchema>): MemoryEvent[] {
    return this.candidateMetadata(conversation, input).map(event => this.get(event.id))
  }
  private candidateMetadata(conversation: string, input: z.infer<typeof memorySearchSchema>): { id: string; revision: number; conversation: string }[] {
    const context = this.identities.context(conversation)
    if ((input.platform === undefined) !== (input.account === undefined)) throw new BotError('MEMORY_PERSON_REQUIRED', 'Provide both platform and exact account ID')
    const person = input.platform && input.account ? this.identities.account(context.namespace, input.platform, input.account) : null
    if (input.account && !person) return []
    const origins = this.store.db.prepare('SELECT conversation FROM memory_contexts WHERE namespace=?').all(context.namespace)
      .map(row => String(row.conversation)).filter(source => this.identities.visible(conversation, source))
    return this.store.db.prepare(`SELECT e.id,e.revision,e.conversation FROM memory_events e WHERE namespace=? AND status IN ('active','frozen')
      AND conversation IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(e.body,'$.sources') s JOIN memory_accounts a
        ON a.platform=json_extract(s.value,'$.platform') AND a.account=json_extract(s.value,'$.account')
        WHERE a.namespace=e.namespace AND a.person=?))
      AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(e.body,'$.sources') s WHERE json_extract(s.value,'$.time')>=?))
      AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(e.body,'$.sources') s WHERE json_extract(s.value,'$.time')<=?))`)
      .all(context.namespace, JSON.stringify(origins), person?.person ?? null, person?.person ?? null,
        input.from ?? null, input.from ?? null, input.through ?? null, input.through ?? null)
      .map(row => ({ id: String(row.id), revision: Number(row.revision), conversation: String(row.conversation) }))
  }
  /** Execute one durable search stage; retries reuse the result and cannot spend another stage. */
  async search(dispatch: string, conversation: string, raw: unknown, vectors?: MemoryVectorSearch, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    const input = memorySearchSchema.parse(raw), steps = this.store.db.prepare('SELECT step FROM memory_searches WHERE dispatch=?').all(dispatch)
    const step = steps.length + 1, maximum = this.identities.scene(conversation) === 'owner_private' ? 2 : 1
    if (step > maximum) throw new BotError('MEMORY_SEARCH_LIMIT', 'Memory search budget exhausted; answer from available results')
    const candidates = this.candidateMetadata(conversation, input)
    const exclude = this.returned(dispatch)
    let selected: MemoryEvent[] = [], error: string | null = null
    if (step === 1) {
      const ids = candidates.map(event => event.id)
      const tokens = memoryTerms(input.query).split(' ').filter(Boolean)
      if (tokens.length && ids.length) {
        const expression = tokens.map(token => `"${token.replaceAll('"', '""')}"`).join(' OR ')
        const rows = this.store.db.prepare(`SELECT id,bm25(memory_fts) score FROM memory_fts WHERE memory_fts MATCH ?
          AND id IN (SELECT value FROM json_each(?)) ORDER BY score,id LIMIT 3`).all(expression, JSON.stringify(ids))
        selected = rows.map(row => this.get(String(row.id)))
      }
    } else if (!vectors) error = 'VECTOR_UNAVAILABLE'
    else {
      try {
        const ranked = await vectors.search(input.query, candidates.map(event => ({ id: event.id, revision: event.revision })), exclude, signal)
        selected = ranked.flatMap(item => {
          const event = candidates.find(event => event.id === item.id && event.revision === item.revision)
          if (!event || exclude.includes(event.id)) return []
          const current = this.get(event.id)
          return current.revision === event.revision && ['active','frozen'].includes(current.status) ? [current] : []
        }).filter((event, index, all) => all.findIndex(item => item.id === event.id) === index).slice(0, 3)
      } catch (failure) { error = failure instanceof BotError ? failure.code : 'VECTOR_SEARCH_FAILED' }
    }
    signal?.throwIfAborted()
    selected = selected.filter(event => this.identities.visible(conversation, event.conversation))
    const result = { step, remaining: maximum - step, error, results: selected.map(event => ({ ...event,
      links: this.store.db.prepare('SELECT a,b,kind FROM memory_links WHERE a=? OR b=?').all(event.id, event.id)
        .filter(link => candidates.some(item => item.id === (link.a === event.id ? link.b : link.a))) })) }
    this.store.db.prepare('INSERT INTO memory_searches VALUES(?,?,?,?)').run(dispatch, step, conversation, JSON.stringify(result))
    return result
  }
  /** Return only IDs that this dispatch actually retrieved. */
  returned(dispatch: string): string[] {
    return this.store.db.prepare('SELECT body FROM memory_searches WHERE dispatch=? ORDER BY step').all(dispatch)
      .flatMap(row => z.object({ results: z.array(z.object({ id: z.string() }).loose()) }).loose().parse(JSON.parse(String(row.body))).results.map(event => event.id))
  }
  /** Stage thaw decisions before delivery; no memory mutation occurs yet. */
  stageThaws(dispatch: string, conversation: string, ids: readonly string[]): void {
    this.validateThaws(dispatch, ids)
    const results = this.store.db.prepare('SELECT body FROM memory_searches WHERE dispatch=?').all(dispatch)
      .flatMap(row => z.object({ results: z.array(z.object({ id: z.string(), revision: z.number() }).loose()) }).loose().parse(JSON.parse(String(row.body))).results)
    this.store.db.prepare('INSERT INTO memory_reply_actions VALUES(?,?,?,0) ON CONFLICT(dispatch) DO UPDATE SET body=excluded.body')
      .run(dispatch, conversation, JSON.stringify([...new Set(ids)].map(id => ({ id, revision: results.find(result => result.id === id)!.revision }))))
  }
  /** Check model-selected IDs without staging an action during reply validation. */
  validateThaws(dispatch: string, ids: readonly string[]): void {
    const returned = this.returned(dispatch)
    if (ids.some(id => !returned.includes(id))) throw new BotError('MEMORY_THAW_DENIED', 'Only retrieved events may be thawed')
  }
  /** Apply staged actions once after the complete reply has confirmed delivery. */
  delivered(dispatch: string): void {
    const row = this.store.db.prepare('SELECT * FROM memory_reply_actions WHERE dispatch=? AND applied=0').get(dispatch)
    if (!row) return
    const ids = z.array(z.object({ id: z.string(), revision: z.number() })).parse(JSON.parse(String(row.body)))
    for (const item of ids) {
      const event = this.get(item.id)
      if (event.revision === item.revision && event.status === 'frozen' && this.identities.visible(String(row.conversation), event.conversation))
        this.save({ ...event, heat: 2, status: 'active', revision: event.revision + 1, updatedAt: Date.now() }, 'thaw', false)
    }
    this.store.db.prepare('UPDATE memory_reply_actions SET applied=1 WHERE dispatch=?').run(dispatch)
  }
  /** Administrator edits require the current event revision. */
  edit(id: string, revision: number, patch: { title?: string | undefined; tags?: string[] | undefined; facts?: string | undefined; actualFeelings?: string | undefined; reflectionFeelings?: string | undefined; status?: MemoryEvent['status'] | undefined; heat?: number | undefined }): MemoryEvent {
    return this.store.transaction(() => {
      const event = this.get(id)
      if (event.revision !== revision) throw new BotError('MEMORY_REVISION_CONFLICT', 'Reload this event before editing')
      const next = currentEventSchema.refine(value => value.facts.length + value.actualFeelings.length + value.reflectionFeelings.length <= 12000).parse({ ...event, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)), revision: revision + 1, updatedAt: Date.now() })
      if (next.status === 'active' && next.heat === 0 || next.status === 'frozen' && next.heat !== 0 || next.status === 'merged')
        throw new BotError('MEMORY_STATE_INVALID', 'Active memories need heat; frozen memories have zero heat')
      this.save(next, 'administrator', next.title !== event.title || next.facts !== event.facts || next.actualFeelings !== event.actualFeelings || [...next.tags].sort().join('\n') !== [...event.tags].sort().join('\n')); return next
    })
  }
  /** Delete only an isolated debug namespace and enqueue vector tombstones. */
  clearDebug(conversation: string): void {
    const row = this.store.db.prepare('SELECT namespace FROM memory_contexts WHERE conversation=?').get(conversation)
    if (!row || row.namespace === 'main') return
    const namespace = String(row.namespace)
    this.store.db.prepare('DELETE FROM persona_queue_jobs WHERE id IN (SELECT id FROM persona_jobs WHERE namespace=?)').run(namespace)
    this.store.db.prepare('DELETE FROM persona_queue_state WHERE namespace=?').run(namespace)
    this.store.db.prepare('DELETE FROM persona_blocks WHERE namespace=?').run(namespace)
    this.store.db.prepare('DELETE FROM persona_layouts WHERE namespace=?').run(namespace)
    for(const table of ['persona_queue_progress','persona_guide_checks','persona_guide_injections','persona_guidance_positions','chat_participation_requests','chat_reply_receipts','chat_summary_skips'])this.store.db.prepare(`DELETE FROM ${table} WHERE conversation IN (SELECT conversation FROM memory_contexts WHERE namespace=?)`).run(namespace)
    this.store.db.prepare('DELETE FROM persona_links WHERE submission IN (SELECT id FROM persona_submissions WHERE namespace=?)').run(namespace)
    for(const table of ['persona_submissions','persona_states','persona_state_revisions','persona_jobs'])this.store.db.prepare(`DELETE FROM ${table} WHERE namespace=?`).run(namespace)
    this.store.db.prepare("DELETE FROM persona_guidance_revisions WHERE json_extract(body,'$.namespace')=?").run(namespace)
    this.store.db.prepare('DELETE FROM persona_prefixes WHERE conversation IN (SELECT conversation FROM memory_contexts WHERE namespace=?)').run(namespace)
    for (const table of ['continuity_items', 'continuity_revisions', 'continuity_batches'])
      this.store.db.prepare(`DELETE FROM ${table} WHERE namespace=?`).run(namespace)
    this.store.db.prepare('DELETE FROM person_memories WHERE namespace=?').run(namespace)
    this.store.db.prepare('DELETE FROM person_memory_revisions WHERE namespace=?').run(namespace)
    this.store.db.prepare('DELETE FROM person_memory_sources WHERE namespace=?').run(namespace)
    this.store.db.prepare('DELETE FROM person_memory_merges WHERE namespace=?').run(namespace)
    this.store.db.prepare('DELETE FROM meta WHERE key=?').run(`person.access.${namespace}`)
    this.store.db.prepare('DELETE FROM memory_gaps WHERE conversation=?').run(conversation)
    this.store.db.prepare('DELETE FROM memory_progress WHERE conversation=?').run(conversation)
    for (const event of this.store.db.prepare('SELECT id,revision FROM memory_events WHERE namespace=?').all(namespace)) {
      this.store.db.prepare('DELETE FROM memory_fts WHERE id=?').run(String(event.id))
      this.store.db.prepare('DELETE FROM memory_revisions WHERE event=?').run(String(event.id))
      this.store.db.prepare('DELETE FROM memory_links WHERE a=? OR b=?').run(String(event.id), String(event.id))
      this.store.db.prepare('INSERT OR REPLACE INTO memory_index VALUES(?,?,?,NULL)').run(String(event.id), Number(event.revision) + 1, 'delete')
    }
    for (const table of ['memory_events', 'memory_tasks', 'memory_accounts', 'memory_bindings', 'memory_people', 'memory_cycles'])
      this.store.db.prepare(`DELETE FROM ${table} WHERE namespace=?`).run(namespace)
    for (const table of ['memory_cursors', 'memory_searches', 'memory_reply_actions']) this.store.db.prepare(`DELETE FROM ${table} WHERE conversation=?`).run(conversation)
  }
}
