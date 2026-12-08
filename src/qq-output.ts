/** Versioned QQ replies reference conversation-owned attachments instead of transport paths. */
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Segment } from './store.ts'

/** Audio has a declared extension slot but is rejected until an output provider is installed. */
export const replySegmentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().min(1) }).strict(),
  z.object({ type: z.literal('image'), attachmentId: z.uuid() }).strict(),
  z.object({ type: z.literal('face'), id: z.string().regex(/^\d+$/) }).strict(),
  z.object({ type: z.literal('audio'), attachmentId: z.uuid() }).strict(),
])
/** One ordered QQ message, independently acknowledged by the transport. */
export const richReplySchema = z.object({ segments: z.array(replySegmentSchema).min(1) }).strict()
/** Legacy strings remain readable in queued work and internal conversations. */
export const generatedReplySchema = z.union([z.string().min(1), richReplySchema])
/** Controller-owned reply content before conversion to OneBot segments. */
export type RichReply = z.infer<typeof richReplySchema>
/** Versioned final output used only by the QQ adapter. */
export const qqReplySchema = z.object({ version: z.literal('qq-reply-v1'), brief: z.string(),
  messages: z.array(richReplySchema).min(1) }).strict()
/** Group models choose delivery style, never executable routing identities. */
export const qqGroupReplySchema = qqReplySchema.extend({ version: z.literal('qq-reply-v2'), replyToTrigger: z.boolean() })
/** Only a controller-confirmed native QQ message and its original author may be addressed. */
export const qqReplyTargetSchema = z.object({ messageId: z.string().regex(/^-?\d+$/), senderId: z.string().regex(/^\d+$/) }).strict()
/** Durable normalized output keeps the decision and frozen target through job recovery. */
export const generatedGroupReplySchema = z.object({ messages: z.array(richReplySchema).min(1),
  replyToTrigger: z.boolean(), replyTarget: qqReplyTargetSchema.nullable() }).strict()
export type GeneratedGroupReply = z.infer<typeof generatedGroupReplySchema>

/** Validate a complete v2 group response, including every message before delivery.
 * @param value - Untrusted complete model output inside the ordinary reply envelope.
 * @param maximumBriefCharacters - Optional frozen historical brief limit.
 * @returns Validated group response retaining its required boolean decision.
 */
export function parseQqGroupReply(value: unknown, maximumBriefCharacters?: number): z.infer<typeof qqGroupReplySchema> {
  const reply = qqGroupReplySchema.parse(JSON.parse(z.string().parse(value)))
  validateQqContent(reply, maximumBriefCharacters)
  return reply
}

function validateQqContent(reply: z.infer<typeof qqReplySchema> | z.infer<typeof qqGroupReplySchema>, maximumBriefCharacters?: number): void {
  if (maximumBriefCharacters !== undefined && Array.from(reply.brief).length > maximumBriefCharacters)
    throw new BotError('CHAT_REPLY_TOO_LONG', 'QQ brief exceeds its preset character limit')
  if (reply.messages.some(message => message.segments.some(segment => segment.type === 'audio')))
    throw new BotError('QQ_AUDIO_OUTPUT_DISABLED', 'Audio output is not enabled')
}

/** Validate the whole reply before any external effect.
 * @param value - Complete untrusted model output.
 * @param maximumBriefCharacters - Frozen preset's backend brief limit.
 * @returns Rich messages, or null when the output uses a legacy format.
 */
export function parseQqReply(value: unknown, maximumBriefCharacters?: number): RichReply[] | null {
  const parsed: unknown = JSON.parse(z.string().parse(value))
  if (!z.object({ version: z.literal('qq-reply-v1') }).loose().safeParse(parsed).success) return null
  const reply = qqReplySchema.parse(parsed)
  validateQqContent(reply, maximumBriefCharacters)
  return reply.messages
}

/** Convert validated reply data to stored message segments.
 * @param reply - Parsed text or rich content.
 * @returns Platform-neutral segments with opaque media handles.
 */
export function replySegments(reply: string | RichReply): Segment[] {
  if (typeof reply === 'string') return [{ type: 'text', data: { text: reply } }]
  return reply.segments.map(segment => ({ type: segment.type === 'audio' ? 'record' : segment.type,
    data: segment.type === 'text' ? { text: segment.text } : segment.type === 'face' ? { id: segment.id }
      : { attachmentId: segment.attachmentId } }))
}
