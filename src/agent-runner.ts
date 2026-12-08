/** In-process agent execution with durable ownership and no framework or subprocess dependency. */
import { z } from 'zod'
import { BotError } from './config.ts'
import type { MetadataStore } from './model-state.ts'
import type { RoleRun, RunLeaseOptions } from './run-owner.ts'
import { CountedInference } from './counted-inference.ts'
import { ToolOutcomeUnknown } from './tool-batches.ts'

/** Administrator-selected execution limits and installed build fingerprint. */
export const agentConfigSchema = z.object({
  runtimeVersion: z.string().regex(/^[a-f0-9]{64}$/),
  executionTimeoutMs: z.number().int().positive(),
  maxExecutionEvents: z.number().int().positive(),
  contextLimit: z.number().int().positive(), outputLimit: z.number().int().positive(),
}).strict().refine(value => value.outputLimit < value.contextLimit, 'Output limit must be smaller than context limit')

/** One lane owns its active execution until all network and tool work has settled. */
export class AgentRunner {
  private busy = false
  constructor(private metadata: MetadataStore, private inference: CountedInference,
    private config: z.infer<typeof agentConfigSchema>) {}

  /** Refuse database teardown while this lane is still running. */
  requireSettled(): void {
    if (this.busy) throw new BotError('RUNTIME_CLEANUP_UNKNOWN', 'Agent execution has not settled')
  }

  /** Execute frozen inference and complete tool batches without adding implicit retries.
   * @param run - Persisted run with its original budget and model selection.
   * @param options - Request renderer, authorization and controlled tools.
   * @param input - Initial task text; the owning renderer supplies the complete model context.
   * @param signal - Cancellation propagated to network and tool owners.
   * @returns Persisted final result after all admitted effects settle.
   */
  async execute(run: RoleRun, options: RunLeaseOptions,
    input: { prompt: string; text: string; images: boolean; finalSchema?: Record<string, unknown> },
    signal: AbortSignal): Promise<unknown> {
    run.authorize(); signal.throwIfAborted()
    if (run.snapshot.engine !== 'miku') throw new BotError('LEGACY_RUN_READ_ONLY', 'Historical execution cannot resume')
    if (run.snapshot.localRuntimeVersion !== this.config.runtimeVersion)
      throw new BotError('RUNTIME_CHANGED', 'The frozen run belongs to another build')
    if (this.busy) throw new BotError('RUNTIME_BUSY', 'Agent lane is occupied')
    const id = run.snapshot.executionId, key = `role.execution.${id}`
    if (this.metadata.read(key) !== null) throw new BotError('EXECUTION_ALREADY_STARTED', 'Inspect the existing execution before retrying')
    const timeout = AbortSignal.timeout(this.config.executionTimeoutMs)
    const lifetime = AbortSignal.any([signal, timeout])
    let sequence = 0
    const checkpoint = (state: 'running' | 'completed' | 'failed' | 'unknown') =>
      this.metadata.write(key, { state, runtimeVersion: this.config.runtimeVersion, events: sequence })
    const event = (type: string, data: unknown) => {
      if (sequence >= this.config.maxExecutionEvents) throw new BotError('EXECUTION_EVENT_LIMIT', 'Execution event limit reached')
      this.metadata.write(`role.execution-event.${id}.${sequence}`, { seq: sequence, time: Date.now(), type, data })
      sequence++; checkpoint('running')
    }
    this.busy = true
    try {
      event('execution/start', { runId: run.snapshot.id, model: run.snapshot.model })
      const lease = run.lease({...options,contextLimit:this.config.contextLimit})
      for (;;) {
        lifetime.throwIfAborted(); lease.authorize()
        await options.beforeStep?.()
        const pending = options.coordinator?.pendingCalls ?? []
        if (pending.length) {
          if (!lease.toolResult) throw new BotError('TOOL_EXECUTOR_REQUIRED', 'Execution has no tool owner')
          for (const call of pending) {
            lifetime.throwIfAborted(); lease.authorize()
            await lease.toolResult(call.id, call.function.name, JSON.parse(call.function.arguments), lifetime)
          }
          options.coordinator?.requireSettled()
          event('tools/settled', {})
          if (run.snapshot.final === undefined) continue
          run.complete(); event('execution/end', { state: 'completed' }); checkpoint('completed')
          return run.snapshot.final
        }
        const step = await this.inference.complete(lease, {
          model: run.snapshot.model, messages: [{ role: 'user', content: input.text }],
          tools: options.coordinator?.toolSchemas.map(tool => ({ type: 'function', function: tool })) ?? [],
          max_tokens: this.config.outputLimit,
        }, lifetime)
        event('inference/settled', { kind: step.kind, attempts: run.snapshot.attempts })
        await options.beforeStep?.()
        if (step.kind !== 'final') continue
        run.complete(); event('execution/end', { state: 'completed' }); checkpoint('completed')
        return run.snapshot.final
      }
    } catch (error) {
      const state = run.snapshot
      checkpoint(error instanceof ToolOutcomeUnknown || state.activeCall !== null || state.state === 'interrupted' ||
        error instanceof BotError && /UNKNOWN|CHECKPOINT/.test(error.code) ? 'unknown' : 'failed')
      throw error
    } finally { this.busy = false }
  }
}
