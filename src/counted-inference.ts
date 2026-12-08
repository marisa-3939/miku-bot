/** Counted in-process inference. Credentials remain inside the configured channel client. */
import { GatewayClient, gatewayClientConfigSchema } from './gateway-client.ts'
import { z } from 'zod'
import { ModelScheduler, GatewayFailure } from './scheduler.ts'
import { BotError } from './config.ts'
import { InferenceFailure, outputFailure, providerFailure } from './inference-failure.ts'
const callSchema = z.object({ id: z.string().min(1), type: z.literal('function'), function: z.object({
  name: z.string().min(1), arguments: z.string(),
}).strict() }).strip()
const messageSchema = z.object({
  role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(z.record(z.string(), z.unknown())), z.null()]).optional(),
  reasoning_content: z.string().nullable().optional(),
  tool_calls: z.array(callSchema).optional(),
  tool_call_id: z.string().optional(),
  name: z.string().optional(),
}).strict()
const completionSchema = z.object({
  id: z.string(), created: z.number(), model: z.string(),
  choices: z.array(z.object({ index: z.literal(0), message: z.object({
    role: z.literal('assistant'), content: z.string().nullable(), tool_calls: callSchema.array().optional(),
    reasoning_content: z.string().nullable().optional(),
  }).loose(), finish_reason: z.enum(['stop', 'tool_calls', 'length']) }).loose()).length(1),
}).loose()
export const requestSchema = z.object({
  model: z.string(), messages: z.array(messageSchema).min(1),
  stream: z.boolean().optional(), tools: z.array(z.object({ type: z.literal('function'), function: z.object({
    name: z.string(), parameters: z.record(z.string(), z.unknown()),
  }).loose() }).strict()).optional(),
  conversation_id: z.never().optional(),
}).loose()
const tokenCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().catch(undefined)
const failureMetadataSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.enum(['stop', 'tool_calls', 'length', 'content_filter', 'function_call', 'error', 'unknown']).catch('unknown'),
  })).length(1).optional().catch(undefined),
  usage: z.object({ prompt_tokens: tokenCountSchema, completion_tokens: tokenCountSchema, total_tokens: tokenCountSchema,
    prompt_cache_hit_tokens: tokenCountSchema, prompt_cache_miss_tokens: tokenCountSchema,
    prompt_tokens_details: z.object({ cached_tokens: tokenCountSchema }).optional().catch(undefined),
    completion_tokens_details: z.object({ reasoning_tokens: tokenCountSchema }).optional().catch(undefined),
  }).optional().catch(undefined),
})

/** Validated controller run callbacks; an ordinary management request cannot register a lease. */
export interface ModelLease {
  readonly callId?: () => string | null
  readonly model: string
  readonly priority: 'chat' | 'background'
  readonly analysisGroup?: string
  readonly tools: readonly string[]
  readonly structuredFinal: boolean
  readonly classifyResponse?: (content: string | null, native: boolean, reasoningContent?: string | null) => boolean
  readonly validateResponse?: (content: string | null, native: boolean) => void
  /** Check the current approved revision before any request is admitted. */
  readonly authorize: () => void
  /** Recheck run authorization and reserve one durable, counted request just before sending it. */
  readonly reserve: () => void
  /** Prepare model-visible input from the frozen retained conversation window. */
  readonly prepare: (body: z.infer<typeof requestSchema>) => z.infer<typeof requestSchema> | Promise<z.infer<typeof requestSchema>>
  /** Apply purpose-specific limits after final reasoning and transport fields, before accounting or dispatch. */
  readonly validatePrepared?: (body: z.infer<typeof requestSchema>) => void
  /** Validate all native function arguments and scopes before forwarding the completed batch. */
  readonly validateCalls: (calls: z.infer<typeof callSchema>[], content?: string | null, reasoningContent?: string | null) => void
  /** Refuse another inference while admitted tool effects remain incomplete. */
  readonly beforeInference?: () => void
  /** Return one result from a previously admitted batch; workers cannot register batches. */
  readonly toolResult?: (callId: string, name: string, argumentsValue: unknown, signal?: AbortSignal) => Promise<string | { content: string; conclude: boolean }>
  /** Notify the controller only when scheduled inference is about to reach the gateway. */
  readonly inferenceStarted?: () => void
  /** Persist actual request/response evidence without Authorization headers. */
  readonly record: (phase: 'request' | 'received' | 'response' | 'failed', value: unknown, continuing?: boolean) => void
}


/** A validated step either requests another selection, a complete tool batch, or a final reply. */
export type InferenceResult = { kind: 'continue' | 'tools' | 'final'; response: z.infer<typeof completionSchema> }

/** Owns one network attempt at a time per scheduler lane; retry belongs to the durable chat job. */
export class CountedInference {
  constructor(private scheduler: ModelScheduler, private config: z.infer<typeof gatewayClientConfigSchema>,
    private gateway: Pick<GatewayClient, 'complete'> & { route?: (reference: string) => unknown; validateRequest?: (body: unknown) => void }) {}

  /** Freeze, count and persist a request before dispatch, and retain the response before tool admission.
   * @param lease - Execution callbacks owned by the controller.
   * @param input - Input to the frozen request renderer.
   * @param signal - Cancellation of this execution.
   * @returns Validated disposition without executing tools.
   */
  async complete(lease: ModelLease, input: z.infer<typeof requestSchema>, signal: AbortSignal): Promise<InferenceResult> {
    let body: z.infer<typeof requestSchema> | undefined
    return this.scheduler.submit({ model: lease.model, priority: lease.priority, ...(lease.analysisGroup ? {analysisGroup:lease.analysisGroup} : {}), signal, reserve: async () => {
      signal.throwIfAborted(); lease.authorize(); lease.beforeInference?.()
      body = requestSchema.parse({ ...await lease.prepare(input), stream: false })
      if (body.model !== lease.model || body.tools?.some(tool => !lease.tools.includes(tool.function.name)))
        throw new BotError('PREPARED_REQUEST_SCOPE', 'Prepared request changed its model or tools')
      lease.validatePrepared?.(body)
      if (Buffer.byteLength(JSON.stringify(body)) > this.config.maxRequestBytes)
        throw new BotError('MODEL_INPUT_LIMIT', 'Prepared request exceeds its byte limit')
      this.gateway.validateRequest?.(body)
      signal.throwIfAborted(); lease.authorize(); lease.beforeInference?.(); lease.reserve()
    } }, async () => {
      if (!body) throw new Error('Request was not prepared')
      lease.record('request', this.gateway.route ? { ...body, evolveRoute: this.gateway.route(lease.model) } : body)
      let received: unknown
      let dispatched = false
      let recorded = false
      try {
        signal.throwIfAborted(); lease.authorize(); lease.inferenceStarted?.()
        dispatched = true
        received = await this.gateway.complete(body, signal)
        try { lease.record('received', received) }
        catch (error) { throw new BotError('RESPONSE_CHECKPOINT_FAILED', 'The received response could not be persisted', { cause: error }) }
        signal.throwIfAborted(); lease.authorize()
        const envelope = completionSchema.safeParse(received)
        if (!envelope.success) throw new InferenceFailure({category:'provider',code:'PROVIDER_RESPONSE_INVALID',stage:'envelope',issues:[]},envelope.error)
        const response = envelope.data
        const choice = response.choices[0]!
        if (response.model !== lease.model) throw new GatewayFailure('invalid_gateway_completion')
        if (choice.finish_reason === 'length') throw new InferenceFailure({category:'output',code:'MODEL_OUTPUT_EXHAUSTED',stage:'content',
          issues:[{path:'$',requirement:'The output limit was exhausted. Produce a concise complete result within the request allowance.'}]})
        const calls = choice.message.tool_calls ?? []
        if (choice.finish_reason === 'tool_calls') {
          if (!calls.length || calls.some(call => !lease.tools.includes(call.function.name)) || new Set(calls.map(call => call.id)).size !== calls.length)
            throw new InferenceFailure({category:'output',code:'MODEL_TOOL_BATCH_INVALID',stage:'tools',issues:[{path:'$.tool_calls',requirement:'Use unique call IDs and only the admitted tool names.'}]})
          if (calls.length > 1 && calls.some(call => call.function.name === 'StructuredOutput')) throw new InferenceFailure({category:'output',code:'MODEL_TOOL_BATCH_INVALID',stage:'tools',issues:[{path:'$.tool_calls',requirement:'Submit StructuredOutput as the only call.'}]})
          if (lease.classifyResponse && !lease.validateResponse && choice.message.content?.trim()) throw new InferenceFailure({category:'output',code:'MODEL_OUTPUT_INVALID',stage:'content',issues:[{path:'$',requirement:'Do not include text during the native tool parameter phase.'}]})
        } else if (calls.length || lease.structuredFinal || !choice.message.content?.trim()) throw new InferenceFailure({category:'output',code:'MODEL_OUTPUT_INVALID',stage:'content',issues:[{path:'$',requirement:'Return nonempty final text or the required native tool call in the current phase.'}]})
        let continuing: boolean
        try {
          lease.validateResponse?.(choice.message.content, choice.finish_reason === 'tool_calls')
          if (calls.length) lease.validateCalls(calls, choice.message.content, choice.message.reasoning_content)
          continuing = lease.classifyResponse?.(choice.message.content, choice.finish_reason === 'tool_calls', choice.message.reasoning_content) ?? false
        } catch (error) { throw outputFailure(error, calls.length ? 'tools' : 'content') }
        lease.record('response', received, continuing)
        recorded = true
        return { kind: continuing ? 'continue' : calls.length ? 'tools' : 'final', response }
      } catch (error) {
        if (recorded) throw error
        if (error instanceof BotError && error.code === 'RESPONSE_CHECKPOINT_FAILED') throw error
        if(received===undefined&&error instanceof GatewayFailure&&error.response!==undefined){
          received=error.response
          try{lease.record('received',received)}catch(checkpointError){throw new BotError('RESPONSE_CHECKPOINT_FAILED','The rejected response could not be persisted',{cause:checkpointError})}
        }
        const unknown = dispatched && received === undefined && (signal.aborted || error instanceof GatewayFailure && /connection|timeout|interrupted|response_too_large/.test(error.code))
        const diagnostic = failureMetadataSchema.safeParse(received ?? (error instanceof GatewayFailure ? { usage: error.usage } : undefined))
        const code = unknown ? 'MODEL_OUTCOME_UNKNOWN' : signal.aborted ? 'RUN_STOPPED' : error instanceof GatewayFailure || error instanceof BotError ? error.code : 'invalid_gateway_response'
        const failure = providerFailure(error)
        if (failure) { failure.outputLimit = typeof body.max_tokens === 'number' ? body.max_tokens : undefined; failure.callId = lease.callId?.() ?? undefined }
        lease.record('failed', { code, ...(failure ? {diagnostic:failure} : {}), ...(diagnostic.success ? { gateway: diagnostic.data } : {}),
          ...(error instanceof GatewayFailure && error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
          ...(error instanceof z.ZodError ? { validation: error.issues.map(issue => ({ path: issue.path, code: issue.code })) } : {}) })
        if (unknown) throw new BotError(code, 'The provider outcome is unknown; automatic retry is stopped', { cause: error })
        // The scheduler must still observe provider quota/cooldown errors as GatewayFailure.
        if (failure?.category==='provider' && error instanceof GatewayFailure) throw error
        if (failure) throw new InferenceFailure(failure,error)
        throw error
      }
    })
  }
}
