/** Low-level transactional summary outbox; no window or runtime dependencies. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { BotError,digest } from './config.ts'
import { MemoryIdentities } from './memory-identities.ts'
import { continuityValueSchema } from './continuity-memory.ts'

export const personaSourceSchema = z.object({ conversation: z.string().min(1), message: z.string().min(1) }).strict()
export const personaCandidateSchema = z.object({ channel: z.enum(['facts','subjective']), value: continuityValueSchema }).strict()
export const submissionSchema = z.object({ id: z.string(), namespace: z.string(), conversation: z.string(), epoch: z.number().int(),
  kind: z.enum(['short','recent','history','event','person']), origin: z.string(), revision: z.number().int().nonnegative(),
  from: z.number().int().nonnegative(), through: z.number().int().nonnegative(), createdAt: z.number(),
  text: z.string().max(200000), sources: z.array(personaSourceSchema).max(20000), ownerOnly: z.boolean(),
  candidates: z.array(personaCandidateSchema).max(32) }).strict()
export type SummarySubmission = z.infer<typeof submissionSchema>

/** The caller's transaction makes a committed summary and its outbox entry indivisible. */
export function submitPersonaSummary(store: Store, input: Omit<SummarySubmission,'id'|'createdAt'|'epoch'|'namespace'>,
  now = Date.now()): string | null {
  if (!store.settings().personaMemory.enabled) return null
  const context = new MemoryIdentities(store).context(input.conversation)
  const id = digest({ namespace:context.namespace,kind:input.kind,origin:input.origin,revision:input.revision })
  const body = submissionSchema.parse({ ...input,id,namespace:context.namespace,epoch:store.contextEpoch(input.conversation),createdAt:now })
  const knownSources=new Set(body.sources.map(source=>source.conversation+'\0'+source.message))
  for(const candidate of body.candidates)if(candidate.value.sources.some(source=>!knownSources.has(source.conversation+'\0'+source.message)))throw new BotError('PERSONA_CANDIDATE_SOURCE','A candidate cannot acquire sources outside its summary')
  for (const source of body.sources) {
    if (new MemoryIdentities(store).context(source.conversation).namespace !== context.namespace ||
      !store.db.prepare('SELECT 1 FROM context_messages WHERE conversation=? AND id=?').get(source.conversation,source.message))
      throw new BotError('PERSONA_SOURCE_MISSING','Summary evidence must belong to this memory namespace')
  }
  const prior=store.db.prepare('SELECT body FROM persona_submissions WHERE id=?').get(id)
  if(prior){const previous=submissionSchema.parse(JSON.parse(String(prior.body)));if(JSON.stringify({...previous,createdAt:0})!==JSON.stringify({...body,createdAt:0}))throw new BotError('PERSONA_SUBMISSION_CONFLICT','A summary revision cannot be replaced with different evidence');return id}
  store.db.prepare("INSERT OR IGNORE INTO persona_submissions(id,namespace,conversation,state,created_at,body) VALUES(?,?,?,'pending',?,?)")
    .run(id,context.namespace,input.conversation,now,JSON.stringify(body))
  return id
}

/** Convert a factual local pack without pretending a legacy summary has precise provenance. */
export function submitPersonaText(store: Store, conversation: string, kind: SummarySubmission['kind'], origin: string, revision: number,
  from: number, through: number, text: string, sources: SummarySubmission['sources'], ownerOnly = false,
  candidates: SummarySubmission['candidates'] = []): string | null {
  if(!ownerOnly&&sources.length&&text.length>0&&text.length<=4000&&!candidates.length)candidates=[{channel:'facts',value:{subject:{kind:'self'},kind:'episode',content:text,epistemic:'inferred',status:'active',occurredAt:Math.max(...sources.map(source=>Number(store.db.prepare("SELECT json_extract(body,'$.time') time FROM context_messages WHERE conversation=? AND id=?").get(source.conversation,source.message)?.time??0))),sources:sources.slice(0,32),sharing:'source'}}]
  return submitPersonaSummary(store,{conversation,kind,origin,revision,from,through,text,sources,ownerOnly:ownerOnly||!sources.length,candidates})
}

/** Existing event dimensions stay separate and retain their literal, authorized source text. */
export function personaEventCandidates(sources: SummarySubmission['sources'], time: number,
  event: { facts:string;actualFeelings:string;reflectionFeelings:string;status:string }): SummarySubmission['candidates'] {
  if(!sources.length)return []
  const result:SummarySubmission['candidates']=[]
  for(const [channel,text] of [['facts',event.facts],['subjective',event.actualFeelings],['subjective',event.reflectionFeelings]] as const)
    for(const content of text.match(/[\s\S]{1,4000}/g)??[]){
      if(!content.trim())continue
      result.push({channel,value:{subject:{kind:'self'},kind:'episode',content,epistemic:'inferred',
        status:['withdrawn','merged'].includes(event.status)?'withdrawn':'active',occurredAt:time,sources:sources.slice(0,32),sharing:'source'}})
    }
  return result
}
