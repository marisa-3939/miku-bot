/** Explicit administrator cutover. Retains old evidence; admits only work after a frozen boundary. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { PersonaMemory } from './persona-memory.ts'
import { personaBlockSchema } from './persona-blocks.ts'
import { personaTokens } from './persona-tokens.ts'
import { BotError } from './config.ts'
import { PersonaQueue } from './persona-queue.ts'

export function activatePersonaSummaries(store: Store, namespace: string,
  input: z.input<typeof personaBlockSchema>['sections'], expectedRevision: number, now = Date.now(),
  boundary?: {messagesThrough:number;submissionsThrough:number}): string | null {
  const memory = new PersonaMemory(store), blocks = memory.blocks()
  const sections = personaBlockSchema.shape.sections.parse(input)
  if (personaTokens(blocks.text(sections)) > store.settings().personaMemory.longTokens)
    throw new BotError('PERSONA_LONG_LIMIT', 'The administrator seed exceeds the long memory allowance')
  return store.transaction(() => {
    const previous = memory.state(namespace)
    if (previous.revision !== expectedRevision || previous.format === 2)
      throw new BotError('PERSONA_STATE_CONFLICT', 'Reload the exact pre-cutover revision')
    for (const section of sections) for (const id of section.submissions)
      if (memory.submission(id).namespace !== namespace) throw new BotError('PERSONA_SOURCE_SCOPE', 'A seed cannot cross namespaces')
    const submissionsThrough = boundary?.submissionsThrough??Number(store.db.prepare('SELECT coalesce(max(seq),0) n FROM persona_submissions WHERE namespace=?').get(namespace)!.n)
    const historical=previous.journal.length>0||previous.checkpoint!==null||sections.length>0
    if(historical)new PersonaQueue(store).reset(namespace, new PersonaQueue(store).state(namespace).generation, null, 'PERSONA_FORMAT_CUTOVER', now)
    else store.db.prepare("UPDATE persona_submissions SET state='discarded' WHERE namespace=? AND seq<=? AND state='pending'").run(namespace,submissionsThrough)
    const times=sections.flatMap(section=>section.submissions.flatMap(id=>memory.submission(id).sources.flatMap(source=>{
      const row=store.db.prepare("SELECT json_extract(body,'$.time') time FROM context_messages WHERE conversation=? AND id=?").get(source.conversation,source.message)
      return row?[Number(row.time)]:[]
    })))
    const seed = sections.some(section => section.facts || section.subjective) ? blocks.create({namespace, tier:'long', occurredAt:times.length?Math.min(...times):now,
      throughAt:times.length?Math.max(...times):now, sections, parents:[], createdAt:now, submission:null}) : null
    store.db.prepare('INSERT INTO persona_layouts VALUES(?,?)').run(namespace, JSON.stringify({format:2,at:now,submissionsThrough,previousRevision:expectedRevision}))
    memory.saveState(namespace, {format:2,revision:expectedRevision,generation:previous.generation+(historical?1:0),
      longTerm:seed?.id??null,middle:[],window:[],checkpoint:null,journal:[],consumed:previous.consumed}, expectedRevision)
    for (const row of store.db.prepare('SELECT conversation FROM memory_contexts WHERE namespace=?').all(namespace)) {
      const conversation = String(row.conversation), through = Math.min(store.messageSequence(conversation),boundary?.messagesThrough??Number.MAX_SAFE_INTEGER)
      for (const kind of ['short','guidance']) store.db.prepare(`INSERT INTO persona_pressure VALUES(?,?,?,?,NULL,?)
        ON CONFLICT(conversation,kind) DO UPDATE SET epoch=excluded.epoch,through_seq=excluded.through_seq,due_at=NULL,body=excluded.body`)
        .run(conversation,kind,store.contextEpoch(conversation),through,JSON.stringify({count:0,first:now,last:now}))
      store.db.prepare('DELETE FROM persona_prefixes WHERE conversation=?').run(conversation)
      store.db.prepare('DELETE FROM persona_guide_checks WHERE conversation=?').run(conversation)
    }
    store.audit('persona_summary_cutover',{namespace,previousRevision:expectedRevision,submissionsThrough,seed:seed?.id??null})
    return seed?.id??null
  })
}
