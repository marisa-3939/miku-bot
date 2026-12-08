/** Each role run admits complete native batches and returns results only after all tools settle. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { toolPromptDescription } from './functional-prompts.ts'
import type { MetadataStore } from './model-state.ts'
import { ToolBatchOwner, ToolBatchRejected, type ControlledTool } from './tool-batches.ts'
import type { NativeMessage } from './conversation-context.ts'

const callSchema = z.object({ id: z.string().min(1), type: z.literal('function'), function: z.object({
  name: z.string().min(1), arguments: z.string(),
}).strict() }).strict()
const stateSchema = z.object({ sequence: z.number().int().nonnegative(),
  used: z.array(z.string()), calls: callSchema.array(), settled: z.boolean(),
  batches: z.array(z.object({ sequence: z.number().int().positive(), calls: callSchema.array().min(1), content: z.string().nullable().optional(),
    reasoning_content: z.string().nullable().optional() }).strict()).default([]),
}).strict()

/** A trusted run owns this coordinator; worker requests cannot admit tool batches themselves. */
export class ToolCoordinator {
  /** Declared controlled names are selected by the controller, never a worker or model. */
  get toolNames(): string[] { return this.definitions.map(definition => definition.name) }
  /** Frozen schemas selected for inference; execution requires a validated admitted batch. */
  get toolSchemas(): { name: string; description: string; parameters: Record<string, unknown> }[] {
    return this.definitions.map(definition => ({ name: definition.name, description: definition.description ?? toolPromptDescription(definition.name),
      parameters: z.toJSONSchema(definition.parameters) }))
  }
  private state: z.infer<typeof stateSchema>
  private active: ReturnType<ToolBatchOwner['execute']> | undefined
  private key: string

  constructor(private store: MetadataStore, private owner: ToolBatchOwner, private runId: string,
    private definitions: readonly ControlledTool[],
    private validateBatch?: (calls: readonly { function: { name: string } }[]) => void) {
    if (!runId) throw new Error('Run identity must be present')
    this.key = `role.run-tools.${runId}`
    const saved = store.read(this.key)
    this.state = saved === null ? { sequence: 0, used: [], calls: [], settled: true, batches: [] } : stateSchema.parse(saved)
  }

  /** Admit the completed gateway batch without executing it; invalid batches leave no dispatch authority.
   * @param raw - Native tool_calls from the counted inference service.
   */
  accept(raw: unknown, content?: string | null, reasoningContent?: string | null): void {
    if (!this.state.settled) throw new ToolBatchRejected('PREVIOUS_BATCH_INCOMPLETE')
    this.owner.validate(raw, this.definitions)
    const calls = callSchema.array().parse(raw)
    this.validateBatch?.(calls)
    if (calls.some(call => this.state.used.includes(call.id))) throw new ToolBatchRejected('CALL_ID_REUSED')
    this.state = { sequence: this.state.sequence + 1, used: [...this.state.used, ...calls.map(call => call.id)],
      calls, settled: false, batches: [...this.state.batches, { sequence: this.state.sequence + 1, calls, ...(content === undefined ? {} : {content}),
        ...(reasoningContent === undefined ? {} : {reasoning_content:z.string().nullable().parse(reasoningContent)}) }] }
    this.active = undefined
    this.store.write(this.key, this.state)
  }

  /** Serve an admitted call; all calls execute once as one owned batch regardless of worker concurrency.
   * @param callId - Exact ID already admitted by the inference service.
   * @param name - Tool name from the controller tool registry.
   * @param argumentsValue - Parsed arguments, independently checked against the admitted call.
   * @returns One persisted result only after the complete batch settles.
   */
  async result(callId: string, name: string, argumentsValue: unknown, signal?: AbortSignal): Promise<string> {
    const call = this.state.calls.find(item => item.id === callId)
    const definition = this.definitions.find(item => item.name === name)
    if (!call || !definition || call.function.name !== name) throw new ToolBatchRejected('CALL_NOT_ADMITTED')
    const actual = definition.parameters.parse(argumentsValue)
    const expected = definition.parameters.parse(JSON.parse(call.function.arguments))
    if (!isDeepStrictEqual(actual, expected)) throw new ToolBatchRejected('CALL_ARGUMENTS_CHANGED')
    this.active ??= this.owner.execute(`${this.runId}.${this.state.sequence}`, this.state.calls, this.definitions, signal)
      .then(results => {
        this.state.settled = true
        this.store.write(this.key, this.state)
        return results
      })
    const results = await this.active
    const result = results.find(item => item.tool_call_id === callId)
    if (!result) throw new ToolBatchRejected('CALL_RESULT_MISSING')
    return result.content
  }

  /** A conclusion is available only after the complete admitted batch succeeds. */
  conclusion(): unknown {
    this.requireSettled()
    return this.state.sequence ? this.owner.conclusion(`${this.runId}.${this.state.sequence}`, this.definitions) : undefined
  }

  /** Prevent another inference while any admitted effect has not settled. */
  requireSettled(): void {
    if (!this.state.settled) throw new ToolBatchRejected('PREVIOUS_BATCH_INCOMPLETE')
  }

  /** A saved admission may resume after a definite delivery failure, while live effects must settle. */
  requireIdle(): void {
    if (this.active && !this.state.settled) throw new ToolBatchRejected('PREVIOUS_BATCH_INCOMPLETE')
  }

  /** Only a fully validated, persisted batch can be resumed without another model request. */
  get pendingCalls() { return this.state.settled ? [] : this.state.calls }

  /** Reconstruct native tool history from admitted calls and verified persisted results.
   * @returns Controller-owned history; incomplete batches never become inferred model input.
   */
  history(): NativeMessage[] {
    this.requireSettled()
    if (this.state.batches.length !== this.state.sequence) throw new ToolBatchRejected('RUN_HISTORY_INCOMPLETE')
    return this.state.batches.flatMap(batch => {
      const results = this.owner.results(`${this.runId}.${batch.sequence}`)
      if (results.length !== batch.calls.length || batch.calls.some((call, index) => results[index]?.tool_call_id !== call.id))
        throw new ToolBatchRejected('BATCH_ID_CONFLICT')
      const assistant: NativeMessage = { role: 'assistant', content: batch.content ?? null, tool_calls: batch.calls,
        ...(batch.reasoning_content === undefined ? {} : {reasoning_content:batch.reasoning_content}) }
      return [assistant, ...results]
    })
  }
}
