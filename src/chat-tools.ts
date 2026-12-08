/** Conversation-scoped implementations of application-delivered tools. */
import { z } from 'zod'
import { voiceTool } from './voice-tool.ts'
import type { TimerChoice } from './timer-policy.ts'
import type { ReplyDelivery, SpeechSynthesis } from './speech.ts'
import { planTool } from './plan-tool.ts'
import { BotError } from './config.ts'
import { KnownToolFailure, type ControlledTool } from './tool-batches.ts'
import type { Store } from './store.ts'
import type { AttachmentStore } from './attachments.ts'
import type { MemoryRuntime } from './memory-runtime.ts'
import { memorySearchSchema, type MemoryVectorSearch } from './event-memory.ts'
import type { MetadataStore } from './model-state.ts'
import { toolsFor } from './tool-registry.ts'
import { toolPromptDescription } from './functional-prompts.ts'
/** Compose installed tools before accepting conversations. */
export async function installChatTools(store: Store): Promise<void> {
  const registry = toolsFor(store)
  if (!registry.list().some(tool => tool.id === 'send_voice')) registry.register(voiceTool())
  const addedPlan = !registry.list().some(tool=>tool.id==='plan_opportunity')
  if (addedPlan) registry.register(planTool())
  const builtins = [
    ['read_files', '文件读取', '读取当前会话附件中的文字'],
    ['search_memory', '记忆检索', '搜索获准访问的长期记忆；主人私聊必要时可再检索一次'],
    ['request_identity_binding', '申请身份关联', '为精确平台账号发起身份关联申请'],
    ['confirm_identity_binding', '确认身份关联', '按当前账号明确同意或拒绝处理身份关联']
  ] as const
  const pending = builtins.filter(([id]) => !registry.list().some(tool => tool.id === id))
  if (!pending.length) { if (addedPlan) await registry.start(); return }
  for (const [id, name, summary] of pending)
    registry.register({
      id: id!,
      name: name!,
      summary: summary!,
      version: 1,
      description: toolPromptDescription(id!),
      bind: (context) => chatToolDefinitions(context).find((tool) => tool.name === id),
      configuration: z.object({}).strict(),
      defaults: {},
      fields: []
    })
  await registry.start()
}
/** Bind existing access checks and effects to one frozen reply task. */
export interface ChatToolContext {
  readonly stageVoiceTimer?: (choice: TimerChoice) => void
  readonly stageVoiceEmotion?: (delta: unknown, callId: string) => void
  readonly delivery?: ReplyDelivery
  readonly speech?: SpeechSynthesis
  readonly signal?: AbortSignal
  readonly store: Store
  readonly attachments: AttachmentStore
  readonly conversation: string
  readonly dispatchId: string
  readonly authorize: () => void
  readonly memoryRuntime: MemoryRuntime | undefined
  readonly vectors: MemoryVectorSearch | undefined
  readonly metadata: MetadataStore
  readonly policyKey: string
  readonly updateRevision: (revision: unknown) => void
}
/** Create built-in implementations using only controller-issued conversation access. */
export function chatToolDefinitions(context: ChatToolContext): ControlledTool[] {
  const {
    store,
    attachments,
    conversation,
    dispatchId,
    authorize,
    memoryRuntime,
    vectors,
    metadata,
    policyKey,
    updateRevision
  } = context
  const memory = store.settings().eventMemory.enabled ? memoryRuntime?.events : undefined
  return [
    attachments.tool(conversation, authorize, () => store.chatTurnContext(dispatchId)),
    ...(memory
      ? [
          {
            continuations: [
              {
                tools: ['search_memory'],
                maximum: 1,
                allowed: () =>
                  memory.identities.scene(conversation) === 'owner_private' &&
                  Number(
                    store.db.prepare('SELECT count(*) n FROM memory_searches WHERE dispatch=?').get(dispatchId)?.n
                  ) === 1
              }
            ],
            name: 'search_memory',
            parameters: memorySearchSchema,
            effect: 'read' as const,
            authorize,
            execute: async (raw: unknown, invocation?: {callId:string;signal?:AbortSignal}) => {
              authorize()
              try {
                return JSON.stringify(await memory.search(dispatchId, conversation, raw, vectors, invocation?.signal ?? context.signal))
              } catch (error) {
                if (error instanceof BotError) throw new KnownToolFailure(error.code)
                throw error
              }
            }
          },
          {
            name: 'request_identity_binding',
            parameters: z.object({ platform: z.string().min(1), account: z.string().min(1) }).strict(),
            effect: 'write' as const,
            authorize,
            execute: async (raw: unknown) => {
              const input = z.object({ platform: z.string(), account: z.string() }).parse(raw)
              if (!memoryRuntime?.notify) throw new KnownToolFailure('IDENTITY_PLATFORM_UNAVAILABLE')
              try {
                return JSON.stringify({
                  request: await memory.identities.request(
                    conversation,
                    input.platform,
                    input.account,
                    memoryRuntime.notify
                  )
                })
              } catch (error) {
                if (error instanceof BotError && error.code !== 'IDENTITY_SEND_UNKNOWN')
                  throw new KnownToolFailure(error.code)
                throw error
              }
            }
          },
          {
            name: 'confirm_identity_binding',
            parameters: z.object({ request: z.string().optional(), decision: z.enum(['accept', 'reject']) }).strict(),
            effect: 'write' as const,
            authorize,
            execute: async (raw: unknown) => {
              const input = z
                .object({ request: z.string().optional(), decision: z.enum(['accept', 'reject']) })
                .parse(raw)
              const latest = store
                .chatTurnContext(dispatchId)
                .findLast(
                  (message) =>
                    message.direction === 'in' && !message.segments.some((segment) => segment.type === 'system')
                )
              const text =
                latest?.segments
                  .filter((segment) => segment.type === 'text')
                  .map((segment) => String(segment.data.text ?? ''))
                  .join('') ?? ''
              const reject = /拒绝|不同意|别绑定|不要绑定/.test(text),
                accept = /同意|接受|确认绑定|绑定吧|没问题|是我/.test(text)
              if (input.decision === 'accept' ? !accept || reject : !reject)
                throw new KnownToolFailure('IDENTITY_EXPLICIT_CONSENT_REQUIRED')
              try {
                const request = memory.identities.decide(conversation, input.request, input.decision)
                const revision = memory.identities.policyRevision(memory.identities.context(conversation).namespace)
                updateRevision(revision)
                metadata.write(policyKey, revision)
                return JSON.stringify({ request })
              } catch (error) {
                if (error instanceof BotError) throw new KnownToolFailure(error.code)
                throw error
              }
            }
          }
        ]
      : [])
  ]
}
