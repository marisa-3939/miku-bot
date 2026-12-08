/** A compact model view backed by immutable local evidence and source-restricted lineage. */
import { z } from 'zod'
import type { Store } from './store.ts'
import type { NativeMessage } from './conversation-context.ts'
import { BotError } from './config.ts'
import { personaTokens } from './persona-tokens.ts'
import { submissionSchema, type SummarySubmission } from './persona-outbox.ts'

const sectionSchema = z.object({ facts: z.string(), subjective: z.string(), submissions: z.array(z.string()) }).strict()
export const personaBlockSchema = z.object({
  id: z.string().regex(/^b[0-9a-z]+$/), namespace: z.string(), tier: z.enum(['source', 'middle', 'long']),
  occurredAt: z.number().int().nonnegative(), throughAt: z.number().int().nonnegative(),
  sections: z.array(sectionSchema), parents: z.array(z.string()), createdAt: z.number().int().nonnegative(),
  submission: z.string().nullable(),
  batchStart: z.boolean().optional(),
}).strict()
export type PersonaBlock = z.infer<typeof personaBlockSchema>

function summaryText(text: string): { facts: string; subjective: string } {
  let value: unknown
  try { value = JSON.parse(text) } catch { return { facts: text.trim(), subjective: '' } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { facts: '', subjective: '' }
  const object = value as Record<string, unknown>
  const string = (key: string) => typeof object[key] === 'string' ? String(object[key]).trim() : ''
  if (typeof object.facts === 'string' || typeof object.subjective === 'string')
    return { facts: string('facts'), subjective: string('subjective') || [string('actualFeelings'), string('reflectionFeelings')].filter(Boolean).join('\n') }
  if (Array.isArray(object.items)) {
    const items = z.array(z.object({ channel: z.enum(['facts', 'subjective']), content: z.string() }).loose()).parse(object.items)
    return { facts: items.filter(item => item.channel === 'facts').map(item => item.content).join('\n'),
      subjective: items.filter(item => item.channel === 'subjective').map(item => item.content).join('\n') }
  }
  if (typeof object.description === 'string')
    return { facts: string('description'), subjective: [string('impression'), string('recentChange')].filter(Boolean).join('\n') }
  const recent = Array.isArray(object.recent) ? z.array(z.object({ text: z.string() }).loose()).parse(object.recent).map(pack => pack.text) : []
  return { facts: [string('history'), ...recent].filter(Boolean).join('\n'), subjective: '' }
}

export class PersonaBlocks {
  constructor(readonly store: Store, private visible: (conversation: string, submission: SummarySubmission) => boolean) {}

  get(id: string): PersonaBlock {
    const row = this.store.db.prepare('SELECT body FROM persona_blocks WHERE id=?').get(id)
    if (!row) throw new BotError('PERSONA_BLOCK_MISSING', 'The memory block is unavailable')
    return personaBlockSchema.parse(JSON.parse(String(row.body)))
  }

  create(input: Omit<PersonaBlock, 'id'>): PersonaBlock {
    if (!this.store.db.isTransaction) return this.store.transaction(() => this.create(input))
    for(const parent of input.parents)if(this.get(parent).namespace!==input.namespace)
      throw new BotError('PERSONA_SOURCE_SCOPE','A block cannot adopt another namespace')
    for(const section of input.sections)for(const id of section.submissions){
      const row=this.store.db.prepare('SELECT namespace FROM persona_submissions WHERE id=?').get(id)
      if(row?.namespace!==input.namespace)throw new BotError('PERSONA_SOURCE_SCOPE','Block evidence must belong to the same namespace')
    }
    const row = this.store.db.prepare('INSERT INTO persona_blocks(namespace,body) VALUES(?,NULL)').run(input.namespace)
    const id = `b${Number(row.lastInsertRowid).toString(36)}`
    const block = personaBlockSchema.parse({ ...input, id })
    this.store.db.prepare('UPDATE persona_blocks SET id=?,body=? WHERE seq=?').run(id, JSON.stringify(block), row.lastInsertRowid)
    return block
  }

  fromSubmission(source: SummarySubmission, now: number): PersonaBlock | null {
    const prior = this.store.db.prepare('SELECT id FROM persona_blocks WHERE submission=?').get(source.id)
    if (prior) return this.get(String(prior.id))
    let text = summaryText(source.text)
    if (!text.facts && !text.subjective && source.candidates.length) text = {
      facts: source.candidates.filter(item => item.channel === 'facts').map(item => item.value.content).join('\n'),
      subjective: source.candidates.filter(item => item.channel === 'subjective').map(item => item.value.content).join('\n'),
    }
    if (!text.facts && !text.subjective) return null
    const times = source.sources.flatMap(ref => {
      const row = this.store.db.prepare("SELECT json_extract(body,'$.time') time FROM context_messages WHERE conversation=? AND id=?").get(ref.conversation, ref.message)
      return row ? [Number(row.time)] : []
    })
    const block = this.create({ namespace: source.namespace, tier: 'source', occurredAt: Math.min(...(times.length ? times : [source.createdAt])),
      throughAt: Math.max(...(times.length ? times : [source.createdAt])), sections: [{ ...text, submissions: [source.id] }], parents: [],
      createdAt: now, submission: source.id })
    this.store.db.prepare('UPDATE persona_blocks SET submission=? WHERE id=?').run(source.id, block.id)
    return block
  }

  /** Short references resolve to exact immutable evidence, never a guessed global sequence interval. */
  evidence(id: string): SummarySubmission[] {
    const ids = new Set<string>(), visited = new Set<string>()
    const walk = (blockId: string) => {
      if (visited.has(blockId)) return
      visited.add(blockId)
      const block = this.get(blockId)
      for (const section of block.sections) for (const source of section.submissions) ids.add(source)
      for (const parent of block.parents) walk(parent)
    }
    walk(id)
    return [...ids].map(source => {
      const row = this.store.db.prepare('SELECT body FROM persona_submissions WHERE id=?').get(source)
      if (!row) throw new BotError('PERSONA_SOURCE_MISSING', 'Retained memory evidence is unavailable')
      return submissionSchema.parse(JSON.parse(String(row.body)))
    })
  }

  private authorized(conversation: string, source: string): boolean {
    const row = this.store.db.prepare('SELECT body FROM persona_submissions WHERE id=?').get(source)
    if (!row) return false
    const submission = submissionSchema.parse(JSON.parse(String(row.body)))
    return submission.epoch === this.store.contextEpoch(submission.conversation) && this.visible(conversation, submission)
  }

  /** Mixed generated prose inherits every contributing permission. Restricted readers receive safe leaf summaries. */
  sections(id: string, conversation?: string): z.infer<typeof sectionSchema>[] {
    const block = this.get(id)
    if (conversation === undefined) return block.sections.filter(section => section.submissions.every(id => {
      const row=this.store.db.prepare('SELECT body FROM persona_submissions WHERE id=?').get(id)
      if(!row)return false
      const source=submissionSchema.parse(JSON.parse(String(row.body)))
      return source.epoch===this.store.contextEpoch(source.conversation)
    }))
    const allowed = block.sections.filter(section => section.submissions.length > 0 && section.submissions.every(source => this.authorized(conversation, source)))
    if (allowed.length === block.sections.length || !block.parents.length) return allowed
    const seen = new Set(allowed.flatMap(section => section.submissions))
    const extra = block.parents.flatMap(parent => this.sections(parent, conversation)).filter(section => {
      if (section.submissions.every(source => seen.has(source))) return false
      for (const source of section.submissions) seen.add(source)
      return true
    })
    const budget = block.tier === 'long' ? this.store.settings().personaMemory.longTokens : this.store.settings().personaMemory.middleTokens
    const output = [...allowed]
    for (const section of extra.reverse()) {
      if (personaTokens(this.text([...output, section])) > budget) continue
      output.push(section)
    }
    return output
  }

  text(sections: z.infer<typeof sectionSchema>[]): string {
    return sections.flatMap(section => [section.facts ? `事实 ${section.facts}` : '', section.subjective ? `感受 ${section.subjective}` : '']).filter(Boolean).join('\n')
  }

  message(id: string, conversation?: string): NativeMessage | null {
    const block = this.get(id), sections = this.sections(id, conversation)
    let text = this.text(sections)
    if (!text) return null
    if (block.submission) {
      const source = this.evidence(id)[0]!
      if(!source.ownerOnly)for (const [index, candidate] of source.candidates.entries()) {
        const subject=candidate.value.subject.kind==='self'?'Miku':candidate.value.subject.account
        text = text.replace(candidate.value.content, `[${index} ${subject} ${candidate.value.status}] ${candidate.value.content}`)
      }
    }
    const stamp=(value:number)=>new Date(value).toISOString().replace('T',' ').slice(0,16)+'Z'
    const time=stamp(block.occurredAt),end=stamp(block.throughAt)
    const tier={source:'摘要',middle:'中期',long:'长期'}[block.tier]
    return { role: 'user', content: `[${id} ${tier} ${time}${time===end?'':`..${end}`}${block.batchStart?' 批首':''}]\n${text}` }
  }

  messages(ids: string[], conversation?: string): NativeMessage[] {
    return ids.flatMap(id => { const message = this.message(id, conversation); return message ? [message] : [] })
  }

  resolve(conversation: string, id: string): SummarySubmission[] {
    const block = this.get(id), context = this.store.db.prepare('SELECT namespace FROM memory_contexts WHERE conversation=?').get(conversation)
    if (block.namespace !== context?.namespace || !this.sections(id, conversation).length)
      throw new BotError('PERSONA_SOURCE_REVOKED', 'The block is outside this conversation view')
    return this.evidence(id).filter(source => this.authorized(conversation, source.id))
  }
}
