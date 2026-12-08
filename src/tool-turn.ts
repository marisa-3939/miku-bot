/** Lazy tool selection keeps parameter documentation out of ordinary Chat requests. */
import { z } from 'zod'
import type { MetadataStore } from './model-state.ts'
import type { NativeMessage } from './conversation-context.ts'
import type { ControlledTool } from './tool-batches.ts'
import type { ToolCoordinator } from './tool-coordinator.ts'
import type { ToolRegistry } from './tool-registry.ts'
import { BotError } from './config.ts'
import { renderPrompt } from './functional-prompts.ts'

const choiceSchema = z.discriminatedUnion('is_main_text', [
  z.object({ is_main_text: z.literal(false), tools: z.array(z.string().min(1)).min(1) }).strict(),
  z.object({ is_main_text: z.literal(true), reply: z.union([z.string(), z.record(z.string(), z.unknown())]) }).strict()
])
/** Text and tool selection are independent in the scene-limited protocol. */
const turnChoiceSchema = z.discriminatedUnion('is_main_text', [
  z.object({ is_main_text: z.literal(false), tools: z.array(z.string().min(1)).optional() }).strict(),
  z.object({ is_main_text: z.literal(true), reply: z.union([z.string(), z.record(z.string(), z.unknown())]),
    tools: z.array(z.string().min(1)).optional() }).strict(),
])
const emotionChoiceSchema = z.discriminatedUnion('is_main_text', [
  turnChoiceSchema.options[0].extend({ emotionDelta: z.unknown().optional() }),
  turnChoiceSchema.options[1].extend({ emotionDelta: z.unknown().optional() }),
])
const messageSchema = z.object({
  role: z.enum(['system', 'assistant', 'tool', 'user', 'developer']),
  content: z.union([z.string(), z.array(z.record(z.string(), z.unknown())), z.null()]),
  reasoning_content: z.string().nullable().optional(),
  tool_calls: z
    .array(
      z.object({
        id: z.string(),
        type: z.literal('function'),
        function: z.object({ name: z.string(), arguments: z.string() })
      })
    )
    .optional(),
  tool_call_id: z.string().optional()
})
const stateSchema = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  finalOnly: z.boolean().default(false),
  responses: z.number().int().nonnegative().default(0),
  output: z.object({ sequence: z.number().int().positive(), final: z.boolean(), delivered: z.boolean(),
    reply: z.union([z.string(), z.record(z.string(), z.unknown())]).optional() }).strict().optional(),
  deferred: z.array(z.string()).default([]),
  textFallback: z.boolean().default(false),
  phase: z.enum(['decision', 'parameters', 'waiting']),
  selected: z.array(z.string()),
  loaded: z.array(z.string()),
  allowed: z.array(z.string()),
  rounds: z.number().int().nonnegative(),
  nativeOffset: z.number().int().nonnegative(),
  transcript: z.array(messageSchema),
  catalog: z.array(
    z.object({
      id: z.string(),
      terminal: z.boolean().optional(),
      version: z.number(),
      revision: z.number(),
      summary: z.string(),
      description: z.string(),
      parameters: z.record(z.string(), z.unknown())
    })
  )
})
/** Frozen selector state and complete on-demand documentation survive queue retries. */
export class ToolTurn {
  private state: z.infer<typeof stateSchema>
  private key: string
  constructor(
    private metadata: MetadataStore,
    id: string,
    private definitions: readonly ControlledTool[],
    registry: ToolRegistry,
    private remaining: () => number = () => Number.MAX_SAFE_INTEGER,
    private validateFinal?: (reply: unknown, final?: boolean) => void,
    version: 2 | 3 | 4 = 2
  ) {
    this.key = `chat.tool-turn.${id}`
    const saved = metadata.read(this.key)
    this.state =
      saved === null
        ? {
            version,
            finalOnly: false,
            responses: 0,
            deferred: [],
            textFallback: false,
            phase: 'decision',
            selected: [],
            loaded: [],
            allowed: definitions.map((tool) => tool.name),
            rounds: 0,
            nativeOffset: 0,
            transcript: [],
            catalog: definitions
              .map((tool) => {
                const item = registry.describe(tool.name)
                return {
                  id: item.id,
                  terminal: tool.effect === 'final',
                  version: item.version,
                  revision: registry.list().find((row) => row.id === item.id)!.revision,
                  summary: item.summary,
                  description: item.description,
                  parameters: z.toJSONSchema(tool.parameters)
                }
              })
              .sort((a, b) => a.id.localeCompare(b.id))
          }
        : stateSchema.parse(saved)
    if ((version >= 3) !== (this.state.version >= 3) || (version === 4) !== (this.state.version === 4))
      throw new BotError('CHAT_CONTEXT_POLICY_CHANGED', 'Tool response protocol differs from the frozen dispatch')
    for (const tool of this.state.catalog) {
      const current = registry.list().find(item => item.id === tool.id)
      if (!current || current.version !== tool.version || current.revision !== tool.revision)
        throw new BotError('TOOL_REVISION_CHANGED', 'Tool settings changed; inspect the frozen reply before resuming')
    }
    this.save()
  }
  private save() {
    this.metadata.write(this.key, this.state)
  }
  /** Failed terminal tools permit only a text reply for the rest of this dispatch. */
  get textFallback(): boolean { return this.state.textFallback }
  /** An acknowledged intermediate body is never emitted again on a safe retry. */
  get pendingReply() {
    const output = this.state.output
    return output && !output.final && !output.delivered && output.reply !== undefined ? output : undefined
  }
  acknowledgeReply(): void {
    if (this.state.output) { this.state.output.delivered = true; this.save() }
  }
  /** Validate the complete textual envelope before admitting any native batch. */
  validateResponse(content: string | null, native: boolean): void {
    const choice = this.readChoice(content, native)
    const tools = choice.tools ?? []
    if (this.state.finalOnly && (native || tools.length || !choice.is_main_text))
      throw new BotError('CHAT_FINAL_REQUIRED', 'The last request requires a final reply without tools')
    if (native && (this.state.phase !== 'parameters' || tools.length))
      throw new BotError('TOOL_PHASE_INVALID', 'Submit native calls for the loaded tools')
    if (tools.length) {
      if (this.state.phase !== 'decision' || new Set(tools).size !== tools.length ||
        tools.some(name => !this.state.allowed.includes(name)) || this.remaining() < 2)
        throw new BotError('TOOL_SELECTION_DENIED', 'Reserve parameters and a final reply for admitted tools')
      const terminal = this.state.catalog.filter(tool => tool.terminal && tools.includes(tool.id))
      if (terminal.length > 1 || (terminal.length && tools.length > 1 && this.remaining() < 3))
        throw new BotError('TOOL_BUDGET_REQUIRED', 'Reserve the final tool and a text fallback')
    }
    if (choice.is_main_text) this.validateFinal?.(choice.reply, !native && tools.length === 0)
  }
  private readChoice(content: string | null, native: boolean): z.infer<typeof turnChoiceSchema> {
    return (this.state.version === 4 ? emotionChoiceSchema : turnChoiceSchema)
      .parse(native && !content?.trim() ? {is_main_text:false} : JSON.parse(z.string().parse(content)))
  }
  /** Stable names and summaries become part of the conversation's cached prefix. */
  catalog(): string {
    return this.state.catalog.map((tool) => `${tool.id}: ${tool.summary}`).join('\n')
  }
  /** Model response classification occurs before the broker accepts any side effect. */
  response(content: string | null, native: boolean, reasoningContent?: string | null): boolean {
    const reasoning = reasoningContent === undefined ? {} : {reasoning_content:z.string().nullable().parse(reasoningContent)}
    if (this.state.version >= 3) {
      this.validateResponse(content, native)
      const choice = this.readChoice(content, native), tools = choice.tools ?? []
      this.state.responses++
      this.state.output = {sequence:this.state.responses, final:!native && tools.length === 0, delivered:false,
        ...(choice.is_main_text ? {reply:choice.reply} : {})}
      if (native) this.state.phase = 'waiting'
      else if (tools.length) {
        this.state.deferred = tools.length > 1 ? this.state.catalog.filter(tool => tool.terminal && tools.includes(tool.id)).map(tool => tool.id) : []
        this.state.selected = tools.filter(name => !this.state.deferred.includes(name))
        this.state.phase = 'parameters'
        this.state.transcript.push({role:'assistant',content:content!,...reasoning})
        this.loadSelected()
      }
      this.save()
      return tools.length > 0
    }
    if (native) {
      if (this.state.phase !== 'parameters' || content?.trim())
        throw new BotError('TOOL_PHASE_INVALID', 'Only native calls are accepted in the parameter phase')
      this.state.phase = 'waiting'
      this.save()
      return false
    }
    if (this.state.phase !== 'decision') throw new BotError('TOOL_CALL_REQUIRED', 'Submit a native tool batch')
    const choice = choiceSchema.parse(JSON.parse(z.string().parse(content)))
    if (choice.is_main_text) {
      this.validateFinal?.(choice.reply)
      return false
    }
    if (
      new Set(choice.tools).size !== choice.tools.length ||
      choice.tools.some((name) => !this.state.allowed.includes(name))
    )
      throw new BotError('TOOL_SELECTION_DENIED', 'Select only admitted tools')
    const terminal = this.state.catalog.filter(tool => tool.terminal && choice.tools.includes(tool.id)).map(tool => tool.id)
    if (terminal.length > 1 || (terminal.length && this.remaining() + 1 < (choice.tools.length > 1 ? 4 : 3)))
      throw new BotError('TOOL_BUDGET_REQUIRED', 'Reserve the final tool and a text fallback before selection')
    this.state.deferred = choice.tools.length > 1 ? terminal : []
    this.state.selected = choice.tools.filter(name => !this.state.deferred.includes(name))
    this.state.phase = 'parameters'
    this.state.transcript.push({ role: 'assistant', content: content!, ...reasoning })
    const fresh = this.state.catalog.filter(
      (tool) => this.state.selected.includes(tool.id) && !this.state.loaded.includes(tool.id)
    )
    this.state.transcript.push({
      role: 'system',
      content: renderPrompt('tool-usage', {
        tools: fresh.map((tool) => `${tool.id}: ${tool.description}\n${JSON.stringify(tool.parameters)}`).join('\n')
      })
    })
    this.state.loaded.push(...fresh.map((tool) => tool.id))
    this.save()
    return true
  }
  /** Reject native calls outside the selected parameter phase before batch admission. */
  validate(calls: readonly { function: { name: string } }[]): void {
    if (this.state.selected.some(name => this.state.catalog.find(tool => tool.id === name)?.terminal) && calls.length !== 1)
      throw new BotError('FINAL_MUST_BE_ONLY_CALL', 'The final tool must be the sole call')
    if (this.state.finalOnly || this.state.phase !== 'parameters' || calls.some((call) => !this.state.selected.includes(call.function.name)))
      throw new BotError('TOOL_SELECTION_DENIED', 'Native calls must belong to the selected tools')
  }
  /** Reconstruct ordered selector, documentation and native result history after settlement. */
  prepare(coordinator: ToolCoordinator): {
    history: NativeMessage[]
    tools: ReturnType<ToolCoordinator['toolSchemas']['slice']>
    hint: string
  } {
    if (this.state.phase === 'waiting') {
      const history = coordinator.history()
      this.state.transcript.push(...history.slice(this.state.nativeOffset))
      this.state.nativeOffset = history.length
      this.state.rounds++
      const last = history.findLast((message) => message.role === 'assistant')
      const used = new Set(last?.tool_calls?.map((call) => call.function.name) ?? [])
      this.state.allowed = [
        ...new Set(
          this.definitions
            .filter((tool) => used.has(tool.name))
            .flatMap((tool) =>
              (tool.continuations ?? [])
                .filter((rule) => this.state.rounds <= rule.maximum && rule.allowed())
                .flatMap((rule) => rule.tools)
            )
        )
      ]
      if (this.state.selected.some(name => this.state.catalog.find(tool => tool.id === name)?.terminal)) this.state.textFallback = true
      this.state.selected = []
      if (this.state.deferred.length) {
        this.state.selected = this.state.deferred
        this.state.deferred = []
        this.state.phase = 'parameters'
        const tools = this.state.catalog.filter(tool => this.state.selected.includes(tool.id))
        this.state.transcript.push({role:'system',content:renderPrompt(this.state.version >= 3 ? 'tool-usage-text' : 'tool-usage', {
          tools: tools.map(tool => `${tool.id}: ${tool.description}\n${JSON.stringify(tool.parameters)}`).join('\n')
        })})
        this.state.loaded.push(...tools.map(tool => tool.id))
      } else if (this.state.version >= 3 && this.remaining() >= 2 && this.state.allowed.some(name => this.state.loaded.includes(name))) {
        this.state.selected = this.state.allowed.filter(name => this.state.loaded.includes(name))
        this.state.phase = 'parameters'
      } else this.state.phase = 'decision'
      this.save()
    }
    if (this.state.version >= 3) {
      this.state.finalOnly = this.remaining() <= 1
      if (this.state.finalOnly) { this.state.selected = []; this.state.allowed = []; this.state.phase = 'decision' }
      this.save()
    }
    if (this.state.phase === 'decision' && this.remaining() < 3) {
      this.state.allowed = []
      this.save()
    }
    return {
      history: this.state.transcript.map((message) => ({ ...message })),
      tools:
        this.state.phase === 'parameters'
          ? coordinator.toolSchemas.filter((tool) => this.state.selected.includes(tool.name))
          : [],
      hint:
        this.state.phase === 'parameters'
          ? renderPrompt(this.state.version >= 3 ? 'tool-parameter-text' : 'tool-parameter-attention')
          : this.state.version >= 3 ? renderPrompt('tool-turn-text', {final:this.state.finalOnly ? '这是最后一次模型请求，必须输出非空正文，禁止工具和静默。' : '可以直接回答或明确静默结束。',available:this.state.allowed.join(',') || '无'})
            : renderPrompt('tool-attention', { phase: this.state.phase, available: this.state.allowed.join(',') || '无' })
    }
  }
  private loadSelected(): void {
    const fresh = this.state.catalog.filter(tool => this.state.selected.includes(tool.id) && !this.state.loaded.includes(tool.id))
    if (!fresh.length) return
    this.state.transcript.push({role:'system',content:renderPrompt('tool-usage-text',{
      tools:fresh.map(tool => `${tool.id}: ${tool.description}\n${JSON.stringify(tool.parameters)}`).join('\n')
    })})
    this.state.loaded.push(...fresh.map(tool => tool.id))
  }
}
