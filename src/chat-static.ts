/** Shared static protocol framing for ordinary replies and cold story entry. */
import type { FrozenSettings } from './config.ts'
import type { NativeMessage } from './conversation-context.ts'
import { renderPrompt } from './functional-prompts.ts'

/** Capture display-only framing without a Chat request, mood capture or executable tools. */
export type PrepareChatStatic = (conversation: string, signal: AbortSignal, settings: FrozenSettings, audioOutput: boolean) => Promise<NativeMessage[]>

/** Keep tool descriptions and ordinary reply examples identical across context entry paths. */
export function chatStaticMessages(conversation: string, input: {
  catalog: string; modernTools: boolean; emotion: boolean; timer: boolean; memory: boolean; qqReplyProtocol?: 2
  policies: FrozenSettings['functionalPrompts']
}): NativeMessage[] {
  const exampleContent = conversation.startsWith('qq:')
    ? { version: input.qqReplyProtocol === 2 ? 'qq-reply-v2' : 'qq-reply-v1', brief: '简述',
      ...(input.qqReplyProtocol === 2 ? { replyToTrigger: false } : {}), messages: [{ segments: [{ type: 'text', text: '正文' }] }] }
    : { brief: '简述', messages: ['正文'] }
  const exampleReply = input.memory ? { version: 'miku-memory-v1', reply: exampleContent, memoryActions: { thaw: [] } } : exampleContent
  return [
    ...(input.emotion ? [{ role: 'system' as const, content: renderPrompt('emotion-rules') }] : []),
    { role: 'system', content: renderPrompt(input.modernTools ? 'tool-selector-text' : 'tool-selector', { catalog: input.catalog }) },
    { role: 'system', content: renderPrompt('tool-final-example', { example: JSON.stringify({ is_main_text: true,
      ...(input.emotion ? { emotionDelta: {} } : {}), reply: { ...exampleReply,
        ...(input.timer ? { behaviorActions: { nextTimer: { interval: 'off', motivation: 'rare' } } } : {}) } }) }) },
    ...(input.timer ? [{ role: 'system' as const, content: renderPrompt('behavior-timer-choice') }] : []),
    ...(conversation.startsWith('qq:') ? [{ role: 'system' as const, content: renderPrompt(input.qqReplyProtocol === 2 ? 'qq-group-reply-static' : 'qq-reply-static') }] : []),
    ...(input.memory ? [{ role: 'system' as const, content: renderPrompt('memory-static', {}, input.policies) }] : []),
  ]
}
