/** Bounded controller diagnostics distinguish repairable output from provider and host failures. */
import { z } from 'zod'
import { renderPrompt } from './functional-prompts.ts'
import { BotError } from './config.ts'
import { GatewayFailure } from './scheduler.ts'
import { ToolBatchRejected } from './tool-batches.ts'

export const inferenceFailureSchema = z.object({
  category: z.enum(['provider', 'output']), code: z.string().regex(/^[A-Za-z0-9_]+$/).max(100),
  stage: z.enum(['transport', 'envelope', 'content', 'tools', 'business']),
  issues: z.array(z.object({ path: z.string().max(120), requirement: z.string().max(160) }).strict()).max(3),
  callId: z.string().max(100).optional(), outputLimit: z.number().int().positive().optional(),
}).strict()
export type InferenceFailureDetail = z.infer<typeof inferenceFailureSchema>
export const retryStateSchema = z.object({ version: z.literal(1), repairUsed: z.boolean(),
  feedback: inferenceFailureSchema.optional(), outputLimit: z.literal(24576).optional() }).strict()
export type RetryState = z.infer<typeof retryStateSchema>

/** Only errors explicitly raised at an output boundary carry this repair authority. */
export class InferenceFailure extends BotError {
  readonly detail: InferenceFailureDetail
  constructor(detail: InferenceFailureDetail, cause?: unknown) {
    super(detail.code, detail.code, { cause })
    this.detail = inferenceFailureSchema.parse(detail)
  }
}

const requirements: Record<string, string> = {
  invalid_type: 'Use the required type; include this field if missing.',
  invalid_value: 'Use a value allowed by the original schema.',
  too_small: 'Meet the original minimum size or value.',
  too_big: 'Stay within the original maximum size or value.',
  invalid_union: 'Use one complete form allowed by the original schema.',
  unrecognized_keys: 'Remove unexpected fields from this object.',
}
// Model-controlled keys and values are never copied into an instruction.
const safePath = (path: PropertyKey[]) => ('$' + path.map(part => typeof part === 'number' ? `[${part}]`
  : /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(String(part)) ? `.${String(part)}` : '.<?>').join('')).slice(0,120)
const businessRequirements: Record<string, string> = {
  STORY_DIARY_INVALID: 'Return a nonempty natural-language diary without JSON or code fences.',
  STORY_DIARY_RESULT_INVALID: 'Return JSON with a nonempty prose diary string and an optional emotionDelta object.',
  CHAT_REPLY_INVALID: 'Return complete reply JSON matching the selected preset.',
  CHAT_REPLY_TOO_LONG: 'Keep the reply within the selected preset limits.',
  CHAT_TIMER_LABELS_REQUIRED: 'Include reply.behaviorActions.nextTimer with interval and motivation.',
  CHAT_FINAL_REQUIRED: 'Return a final reply without tools in this last request.',
  TOOL_PHASE_INVALID: 'Follow the current tool phase and the loaded tool schemas.',
  TOOL_CALL_REQUIRED: 'Submit the selected native tool calls.',
  MEMORY_EDIT_SCOPE: 'Use the supplied editable IDs and revisions once each.',
  MEMORY_SOURCE_DUPLICATE: 'A new event must cite at least one newly covered message.',
  MEMORY_TEXT_TOO_LONG: 'Keep the combined event text within 12000 characters.',
  MEMORY_OUTPUT_INVALID: 'Return the complete event JSON required by this task.',
  MEMORY_SOURCE_INVALID: 'Use only sources from the frozen evidence range.',
  MEMORY_EDIT_INVALID: 'Use only editable events supplied in this task.',
  MEMORY_REVISION_INVALID: 'Use the supplied current revision without incrementing it.',
  MEMORY_LINK_INVALID: 'Link only the supplied batch IDs using its new evidence.',
  MEMORY_MERGE_INVALID: 'Merge only the supplied batch IDs using its new evidence.',
  PERSON_MEMORY_OUTPUT_INVALID: 'Return each selected person exactly once.',
  STICKER_OCR_MISMATCH: 'Match the confident OCR text exactly.',
  STICKER_PREVIEW_REQUIRED: 'Disclose that an animated image is represented by a static preview.',
  STICKER_DESCRIPTION_LIMIT: 'Keep each description within its configured character limit.',
  PERSONA_SHORT_CONTENT: 'Evidence annotations must quote the corresponding summary.',
  PERSONA_SHORT_SOURCE: 'Cite only newly covered real messages supplied in this task.',
  PERSONA_SHORT_SUBJECT: 'Use only subjects present in the frozen source range.',
  PERSONA_CANDIDATE_MISSING: 'Select evidence-backed candidate references in the current batch.',
  PERSONA_STALE_DECISION: 'Use only prior items represented in the frozen summary view.',
  PERSONA_DUPLICATE_UPDATE: 'Update each memory item at most once per batch.',
  PERSONA_SUMMARY_SHAPE: 'Return a natural-language summary without JSON or code fences.',
  PERSONA_SUMMARY_LIMIT: 'Keep the visible summary within its supplied token budget.',
  PERSONA_GUIDANCE_LIMIT: 'Keep the subjective guidance within its supplied byte budget.',
}
const safeToolCodes = new Set(['INVALID_TOOL_JSON','DUPLICATE_CALL_ID','FINAL_MUST_BE_ONLY_CALL','WRITE_REQUIRES_SEPARATE_BATCH'])

/** This function must only wrap model output validation, never storage or tool execution. */
export function outputFailure(error: unknown, stage: InferenceFailureDetail['stage'] = 'content'): unknown {
  if (error instanceof InferenceFailure) return error
  if (error instanceof z.ZodError) {
    const issues = error.issues.slice(0,3).map(issue => {
      if (stage==='content' && issue.code === 'unrecognized_keys' && issue.path.length === 0 && issue.keys.includes('behaviorActions'))
        return {path:'$.behaviorActions',requirement:'Move behaviorActions inside reply.behaviorActions.'}
      if (stage==='content' && issue.code === 'unrecognized_keys' && issue.path.length === 0 && issue.keys.includes('tool_calls'))
        return {path:'$.tool_calls',requirement:'Use native message.tool_calls for tool invocation; never put tool_calls inside content JSON.'}
      return {path:safePath(issue.code==='unrecognized_keys'?[...issue.path,issue.keys[0]??'<?>']:issue.path),requirement:requirements[issue.code] ?? 'Follow the original output schema.'}
    })
    return new InferenceFailure({category:'output',code:'MODEL_OUTPUT_INVALID',stage,issues},error)
  }
  if (error instanceof SyntaxError) return new InferenceFailure({category:'output',code:'MODEL_OUTPUT_INVALID',stage,
    issues:[{path:'$',requirement:'Return valid complete JSON without code fences.'}]},error)
  if(error instanceof BotError&&error.code==='CHAT_REPLY_INVALID'&&(error.cause instanceof z.ZodError||error.cause instanceof SyntaxError))
    return outputFailure(error.cause,stage)
  const code = error instanceof BotError || error instanceof ToolBatchRejected ? error.code : null
  if (code && (businessRequirements[code] || safeToolCodes.has(code))) return new InferenceFailure({category:'output',code,stage,
    issues:[{path:'$',requirement:businessRequirements[code] ?? 'Return a complete valid batch using the selected tool schemas.'}]},error)
  return error
}

export function validateOutput<T>(perform: () => T, stage: InferenceFailureDetail['stage'] = 'business'): T {
  try { return perform() } catch (error) { throw outputFailure(error,stage) }
}

/** Preserve explicit rejection status; ambiguous network outcomes are stopped by counted inference. */
export function providerFailure(error: unknown): InferenceFailureDetail | null {
  if (error instanceof InferenceFailure) return error.detail
  if(error instanceof BotError&&error.code==='ROLE_WAITING'&&'reason' in error&&error.reason!=='authentication')
    return {category:'provider',code:'ROLE_WAITING',stage:'transport',issues:[]}
  if (!(error instanceof GatewayFailure)) return null
  if (error.httpStatus === 429 || error.httpStatus !== undefined && error.httpStatus >= 500 ||
    ['invalid_gateway_json','invalid_gateway_completion','invalid_gateway_response','upstream_rate_limit_exceeded','model_not_available','rate_limit_exceeded'].includes(error.code))
    return {category:'provider',code:/^[A-Za-z0-9_]{1,100}$/.test(error.code)?error.code:'PROVIDER_RESPONSE_INVALID',stage:'transport',issues:[]}
  return null
}

/** One suffix replaces the prior suffix, independent of whether the task expects JSON or prose. */
export function retrySuffix(detail: InferenceFailureDetail): string {
  return Array.from(renderPrompt('format-repair',{reason:detail.issues.map(issue=>`${issue.path}: ${issue.requirement}`).join(' ')})).slice(0,512).join('')
}
