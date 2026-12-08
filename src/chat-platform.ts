/** Platform-neutral identities and accepted message vocabulary for companion adapters. */
import type { Branded } from './shared/brand/index.ts'
import type { Segment } from './store.ts'
/** Registered platform identity. */
export type AdapterId = Branded<'CompanionAdapter'>
/** Durable platform conversation identity. */
export type ConversationId = Branded<'CompanionConversation'>
/** Platform participant identity. */
export type ParticipantId = Branded<'CompanionParticipant'>
/** Accepted platform message identity. */
export type MessageId = Branded<'CompanionMessage'>
/** Conversation-owned immutable attachment identity. */
export type CompanionAttachmentId = Branded<'CompanionAttachment'>
/** Validated input supplied by an adapter; role is never inferred from a display name. */
export interface PlatformMessage {
  adapter: AdapterId
  conversation: ConversationId
  id: MessageId
  participant: ParticipantId
  role: 'user' | 'assistant'
  name: string
  time: number
  segments: Segment[]
}
