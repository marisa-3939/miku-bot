/** Same-origin administration of episodic memory, identity claims and owned local services. */
import { windowRefreshFor } from './window-refresh.ts'
import { z } from 'zod'
import type { Application } from './application.ts'
import { BotError, settingsSchema } from './config.ts'
import { eventMemoryConfigSchema } from './memory-config.ts'
import { personDescriptionSchema } from './person-memory.ts'

/** Route an already origin-checked request; IDs never choose files or execute arbitrary commands.
 * @param app - Running controller and its owned services.
 * @param method - HTTP request method.
 * @param url - Same-origin API address.
 * @param body - JSON body for a mutation.
 * @returns JSON result, or a typed unknown-route failure.
 */
export async function memoryApi(app: Application, method: string, url: URL, body: unknown): Promise<unknown> {
  const runtime = app.memory
  if (!runtime) throw new BotError('MEMORY_UNAVAILABLE', 'Memory runtime has not started')
  const events = runtime.events, identities = events.identities
  const parts = url.pathname.split('/').filter(Boolean), family = parts[1], action = parts[2]
  const namespace = z.string().min(1).max(512).parse(url.searchParams.get('namespace') ?? 'main')
  if (family === 'memory') {
    if(method==='GET'&&action==='refresh-groups') return windowRefreshFor(app.store)?.status()??[]
    if(method==='POST'&&action==='refresh-retry') {const owner=windowRefreshFor(app.store);if(!owner)throw new BotError('REFRESH_UNAVAILABLE','The window refresh owner is unavailable');owner.retry(z.object({id:z.string().min(1)}).strict().parse(body).id);return {ok:true}}
    const people = runtime.people.people
    if (method === 'GET' && action === 'people') return people.list(namespace, url.searchParams.get('query') ?? '',
      z.coerce.number().int().nonnegative().parse(url.searchParams.get('offset') ?? 0))
    if (method === 'GET' && action === 'person') {
      const person = z.string().min(1).parse(url.searchParams.get('person'))
      const memory = people.get(namespace, person)
      if (!memory) throw new BotError('PERSON_MEMORY_MISSING', 'Person memory is unavailable')
      return { memory, accounts: app.store.db.prepare('SELECT platform,account,name FROM memory_accounts WHERE namespace=? AND person=?').all(namespace, person),
        revisions: app.store.db.prepare('SELECT seq,operation,time,body FROM person_memory_revisions WHERE namespace=? AND person=? ORDER BY seq DESC LIMIT 100').all(namespace, person) }
    }
    if (method === 'POST' && (action === 'person-edit' || action === 'person-delete')) {
      const input = z.object({ namespace: z.string().min(1), person: z.string().min(1), revision: z.number().int().positive(),
        patch: personDescriptionSchema.optional() }).strict().parse(body)
      if (action === 'person-delete') { people.delete(input.namespace, input.person, input.revision); return { ok: true } }
      const old = people.get(input.namespace, input.person)
      if (!old || old.deleted) throw new BotError('PERSON_MEMORY_MISSING', 'Person memory is unavailable')
      return people.save(input.namespace, input.person, input.revision, personDescriptionSchema.parse(input.patch), old.through, 'edit')
    }
    if (method === 'GET' && action === 'config') return app.store.settings().eventMemory
    if (method === 'POST' && action === 'catch-up') {
      const input = z.object({ conversation:z.string().min(1),through:z.number().int().nonnegative() }).strict().parse(body)
      await runtime.catchUp(input.conversation,input.through); return {ok:true}
    }
    if (method === 'GET' && action === 'models') return app.apiChannels.models()
    if (method === 'POST' && action === 'config') {
      const config = eventMemoryConfigSchema.parse(body)
      app.store.saveSettings(settingsSchema.parse({ ...app.store.settings(), eventMemory: config })); return config
    }
    if (method === 'GET' && action === 'namespaces') return app.store.db.prepare(`SELECT c.namespace,max(v.name) name FROM memory_contexts c
      LEFT JOIN companion_conversations v ON v.id=c.conversation GROUP BY c.namespace ORDER BY c.namespace`).all()
    if (method === 'GET' && action === 'events') return events.list(namespace,
      z.coerce.number().int().nonnegative().parse(url.searchParams.get('offset') ?? 0), url.searchParams.get('status') || undefined, url.searchParams.get('query') ?? '')
    if (method === 'GET' && action === 'event') {
      const id = z.string().min(1).parse(url.searchParams.get('id'))
      return { event: events.get(id), links: app.store.db.prepare('SELECT * FROM memory_links WHERE a=? OR b=?').all(id, id),
        revisions: app.store.db.prepare('SELECT * FROM memory_revisions WHERE event=? ORDER BY seq DESC LIMIT 100').all(id) }
    }
    if (method === 'POST' && action === 'edit') {
      const input = z.object({ id: z.string(), revision: z.number().int().positive(),
        patch: z.object({ title: z.string().trim().min(1).max(240).optional(), facts: z.string().trim().min(1).max(12000).optional(), actualFeelings: z.string().max(12000).optional(), reflectionFeelings: z.string().max(12000).optional(),
          tags: z.array(z.string().trim().min(1).max(120)).min(1).max(24).optional(), heat: z.number().int().min(0).max(6).optional(),
          status: z.enum(['active','frozen','withdrawn']).optional() }).strict() }).strict().parse(body)
      return events.edit(input.id, input.revision, input.patch)
    }
    if (method === 'GET' && action === 'tasks') return app.store.db.prepare(`SELECT id,namespace,conversation,kind,state,created_at,error,
      through_seq,(SELECT recovered_at FROM memory_gaps WHERE task=memory_tasks.id) recovered_at,
      (SELECT recovered_by FROM memory_gaps WHERE task=memory_tasks.id) recovered_by FROM memory_tasks WHERE namespace=? ORDER BY created_at DESC LIMIT 100`).all(namespace)
    if (method === 'GET' && action === 'task') {
      const id = z.string().min(1).parse(url.searchParams.get('id'))
      const row = app.store.db.prepare('SELECT * FROM memory_tasks WHERE id=?').get(id)
      if (!row) throw new BotError('MEMORY_TASK_MISSING', 'Task does not exist')
      return { ...row, body: JSON.parse(String(row.body)), attempts: app.store.db.prepare('SELECT * FROM chat_jobs WHERE id LIKE ?').all(`${id}:%`) }
    }
    if (method === 'POST' && action === 'retry') { const id = z.object({ id: z.string() }).strict().parse(body).id;
      const task = app.store.db.prepare('SELECT kind,body FROM memory_tasks WHERE id=?').get(id)
      if (task?.kind === 'extract' && z.object({ protocol: z.literal(2).optional() }).loose().parse(JSON.parse(String(task.body))).protocol !== 2) return { ok: true, successor: runtime.recover(id) }
      runtime.retry(id); return { ok: true } }
  }
  if (family === 'identities') {
    if (method === 'GET' && !action) return identities.list(namespace)
    if (method === 'POST' && action === 'unlink') {
      const input = z.object({ namespace: z.string(), platform: z.string(), account: z.string() }).strict().parse(body)
      identities.unlink(input.namespace, input.platform, input.account); return { ok: true }
    }
    if (method === 'POST' && action === 'revoke') { identities.revoke(z.object({ id: z.string() }).strict().parse(body).id); return { ok: true } }
  }
  if (family === 'services') {
    if(method==='GET' && action==='timer-choices') {
      const offset=z.coerce.number().int().nonnegative().parse(url.searchParams.get('offset') ?? 0)
      return app.store.db.prepare(`SELECT m.key id,c.conversation,'timer-choice' kind,json_extract(o.value,'$.time') created_at,
        coalesce(json_extract(o.value,'$.state'),'awaiting_delivery') state,json_set(m.value,'$.outcome',json(o.value)) body
        FROM meta m JOIN conversation_meta c ON c.key=m.key LEFT JOIN meta o
        ON o.key='behavior.timer-outcome.'||substr(m.key,length('behavior.timer-choice.')+1)
        WHERE m.key LIKE 'behavior.timer-choice.%' ORDER BY m.rowid DESC LIMIT 50 OFFSET ?`).all(offset)
    }
    if (method === 'GET' && (action === 'decisions' || action === 'opportunities')) {
      const offset = z.coerce.number().int().nonnegative().parse(url.searchParams.get('offset') ?? 0)
      const table = action === 'decisions' ? 'behavior_decisions' : 'behavior_opportunities'
      return app.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid DESC LIMIT 50 OFFSET ?`).all(offset)
    }
    if (method === 'POST' && action === 'cancel-opportunity') {
      const {id}=z.object({id:z.string()}).strict().parse(body)
      const row=app.store.db.prepare('SELECT conversation,kind,body FROM behavior_opportunities WHERE id=?').get(id)
      if(row?.kind==='timer' && app.behavior)return app.behavior.cancelTimer(id)
      if(row && (row.kind==='plan' || row.kind==='backlog' && JSON.parse(String(row.body)).originTrigger==='plan') && app.behavior) return app.behavior.plans().cancel(String(row.conversation),id)
      app.store.db.prepare("UPDATE behavior_opportunities SET state='cancelled' WHERE id=? AND state IN ('pending','approved')").run(id)
      return {ok:true}
    }
    if (method === 'GET' && !action) return { services: app.services.status(), behavior: app.behavior?.status(), qqStatus: {desired:app.store.getMeta('qq.online.desired',null),error:app.store.getMeta('qq.online.error',null)}, onebot: app.store.getMeta('qq.connection', null),
      controller: { pid: process.pid, schema: Number(app.store.db.prepare('PRAGMA user_version').get()?.user_version) },
      indexPending: Number(app.store.db.prepare('SELECT count(*) n FROM memory_index').get()?.n),
      archivedTasks: Number(app.store.db.prepare("SELECT count(*) n FROM memory_tasks WHERE state='archived'").get()?.n) }
    if (method === 'GET' && action === 'logs') return app.services.logs(z.enum(['napcat','vectors','asr','laya','tts','imageFeatures']).parse(url.searchParams.get('service')),
      z.coerce.number().int().nonnegative().parse(url.searchParams.get('after') ?? 0))
    if (method === 'POST' && action === 'control') {
      const input = z.object({ service: z.enum(['napcat','vectors','asr','laya','tts','imageFeatures']), action: z.enum(['start','stop','restart']) }).strict().parse(body)
      await app.services.control(input.service, input.action); return { ok: true }
    }
    if (method === 'POST' && action === 'login') return app.services.login(z.object({ action: z.enum(['status','qr','refresh']) }).strict().parse(body).action)
  }
  throw new BotError('MEMORY_ROUTE_UNKNOWN', 'Unknown memory administration operation')
}
