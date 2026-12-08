/** Persisted tool batches complete before the next inference; unknown write outcomes require reconciliation. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { MetadataStore } from './model-state.ts'

const callSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({ name: z.string().min(1), arguments: z.string() }).strict(),
}).strict()

const resultSchema = z.object({
  id: z.string(),
  name: z.string(),
  digest: z.string(),
  status: z.enum(['pending', 'running', 'success', 'failed', 'denied', 'unknown']),
  content: z.string().nullable(),
}).strict()

const batchSchema = z.object({
  results: z.array(resultSchema),
}).strict()

/** Project tools validate their own JSON arguments before any batch member executes. */
export interface ControlledTool {
  readonly description?: string
  readonly continuations?: readonly import('./tool-registry.ts').ToolContinuation[]
  readonly conclude?: (content: string) => unknown
  readonly name: string
  readonly parameters: z.ZodType
  readonly effect: 'read' | 'write' | 'final'
  /** Recheck the current run and conversation scope before execution. */
  readonly authorize: (argumentsValue: unknown) => void
  /** Return only after all owned effects and child processes have settled. */
  readonly execute: (argumentsValue: unknown, invocation?: {callId:string; signal?:AbortSignal}) => Promise<string>
}

/** Batch rejection occurs before any tool effect. */
export class ToolBatchRejected extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options)
    this.name = 'ToolBatchRejected'
  }
}

/** A previous write might have committed; callers must reconcile it rather than retry it. */
export class ToolOutcomeUnknown extends Error {
  constructor(readonly callId: string) {
    super('A tool outcome requires reconciliation')
    this.name = 'ToolOutcomeUnknown'
  }
}

/** The handler guarantees that its failed operation did not leave an unknown effect. */
export class KnownToolFailure extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'KnownToolFailure'
  }
}

/** The controller owns results and their persistence, independently of agent claims. */
export class ToolBatchOwner {
  constructor(private store: MetadataStore, private maxCalls: number, private ordering: 'read-parallel' | 'ordered' = 'read-parallel') {
    if (!Number.isInteger(maxCalls) || maxCalls < 1) throw new Error('Tool batch capacity must be positive')
  }

  /** Validate native function names, arguments and authority without executing or persisting results.
   * @param raw - Completed native tool_calls array, never ordinary reply text.
   * @param definitions - Controller-owned tools with frozen argument validators.
   */
  validate(raw: unknown, definitions: readonly ControlledTool[]): void {
    this.prepare(raw, definitions)
  }

  /** Read settled controller-owned results without running tools again.
   * @param batchId - Controller-issued run and step identity.
   * @returns Ordered native tool result messages from the protected store.
   */
  results(batchId: string) {
    const saved = this.store.read(`role.tool-batch.${batchId}`)
    if (saved === null) throw new ToolBatchRejected('TOOL_RESULTS_MISSING')
    const batch = batchSchema.parse(saved)
    const incomplete = batch.results.find(result => !['success', 'failed', 'denied'].includes(result.status))
    if (incomplete) throw new ToolOutcomeUnknown(incomplete.id)
    return batch.results.map(result => ({ role: 'tool' as const, tool_call_id: result.id, content: result.content ?? '' }))
  }

  /** Validate an entire native tool batch, execute it and return exactly one result per ID.
   * @param batchId - Controller-owned run and step identity.
   * @param raw - Complete tool_calls array from the validated gateway response.
   * @param definitions - Frozen role-owned tools, never model-provided definitions.
   * @returns Ordered settled tool results; unknown outcomes throw without automatic re-execution.
   */
  async execute(batchId: string, raw: unknown, definitions: readonly ControlledTool[], signal?: AbortSignal) {
    const prepared = this.prepare(raw, definitions)
    const key = `role.tool-batch.${batchId}`
    const saved = this.store.read(key)
    const batch = saved === null
      ? { results: prepared.map(item => ({
        id: item.call.id, name: item.call.function.name, digest: item.digest,
        status: 'pending' as const, content: null,
      })) }
      : batchSchema.parse(saved)
    if (batch.results.length !== prepared.length || prepared.some((item, index) => {
      const result = batch.results[index]
      return result?.id !== item.call.id || result.digest !== item.digest
    })) throw new ToolBatchRejected('BATCH_ID_CONFLICT')
    for (const result of batch.results) {
      if (result.status === 'running') result.status = 'unknown'
      if (result.status === 'unknown') {
        this.store.write(key, batch)
        throw new ToolOutcomeUnknown(result.id)
      }
    }
    this.store.write(key, batch)

    const executeOne = async (index: number) => {
      const item = prepared[index]
      if (!item) throw new ToolBatchRejected('BATCH_ID_CONFLICT')
      const result = batch.results[index]
      if (!result) throw new ToolBatchRejected('BATCH_ID_CONFLICT')
      if (result.status !== 'pending') return
      try {
        signal?.throwIfAborted()
        item.definition.authorize(item.checked)
      } catch (error) {
        result.status = 'denied'
        result.content = JSON.stringify({ error: 'AUTHORIZATION_REVOKED' })
        this.store.write(key, batch)
        return
      }
      result.status = 'running'
      this.store.write(key, batch)
      try {
        result.content = await item.definition.execute(item.checked, {callId:item.call.id, ...(signal ? {signal} : {})})
        result.status = 'success'
      } catch (error) {
        const known = error instanceof KnownToolFailure
        result.status = known || item.definition.effect === 'read' ? 'failed' : 'unknown'
        result.content = JSON.stringify({ error: known ? error.code : 'TOOL_EXECUTION_FAILED' })
      }
      this.store.write(key, batch)
    }
    const settlements: PromiseSettledResult<void>[] = []
    if (this.ordering === 'ordered') {
      for (let index = 0; index < prepared.length; index++) {
        const result = batch.results[index]
        if (!result) throw new ToolBatchRejected('BATCH_ID_CONFLICT')
        if (batch.results.slice(0, index).some(previous => previous.status === 'unknown') || settlements.some(previous => previous.status === 'rejected')) {
          result.status = 'denied'; result.content = JSON.stringify({ error: 'PRIOR_TOOL_OUTCOME_UNKNOWN' })
          this.store.write(key, batch)
          continue
        }
        settlements.push(...await Promise.allSettled([executeOne(index)]))
      }
    } else settlements.push(...await Promise.allSettled(prepared.map((_item, index) => executeOne(index))))
    const failure = settlements.find(item => item.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
    const unknown = batch.results.find(result => result.status === 'unknown')
    if (unknown) throw new ToolOutcomeUnknown(unknown.id)
    return batch.results.map(result => ({
      role: 'tool' as const, tool_call_id: result.id,
      content: result.content ?? '', status: result.status,
    }))
  }

  /** Return a successful sole final tool's controller-validated conclusion. */
  conclusion(batchId: string, definitions: readonly ControlledTool[]): unknown {
    const batch = batchSchema.parse(this.store.read(`role.tool-batch.${batchId}`))
    const result = batch.results[0]
    if (batch.results.length !== 1 || result?.status !== 'success' || result.content === null) return undefined
    const definition = definitions.find(item => item.name === result.name)
    return definition?.effect === 'final' ? definition.conclude?.(result.content) : undefined
  }

  private prepare(raw: unknown, definitions: readonly ControlledTool[]) {
    const calls = callSchema.array().min(1).max(this.maxCalls).parse(raw)
    if (new Set(calls.map(call => call.id)).size !== calls.length) throw new ToolBatchRejected('DUPLICATE_CALL_ID')
    if (new Set(definitions.map(tool => tool.name)).size !== definitions.length)
      throw new ToolBatchRejected('DUPLICATE_TOOL_DEFINITION')
    const prepared = calls.map(call => {
      const definition = definitions.find(tool => tool.name === call.function.name)
      if (!definition) throw new ToolBatchRejected('TOOL_DENIED')
      let argumentsValue: unknown
      try {
        argumentsValue = JSON.parse(call.function.arguments)
      } catch (error) {
        throw new ToolBatchRejected('INVALID_TOOL_JSON', { cause: error })
      }
      const checked = definition.parameters.parse(argumentsValue)
      definition.authorize(checked)
      return {
        call, definition, checked,
        digest: createHash('sha256').update(JSON.stringify([call.function.name, checked])).digest('hex'),
      }
    })
    if (prepared.length > 1 && prepared.some(item => item.definition.effect === 'final'))
      throw new ToolBatchRejected('FINAL_MUST_BE_ONLY_CALL')
    if (this.ordering !== 'ordered' && prepared.length > 1 && prepared.some(item => item.definition.effect === 'write'))
      throw new ToolBatchRejected('WRITE_REQUIRES_SEPARATE_BATCH')

    return prepared
  }
}
