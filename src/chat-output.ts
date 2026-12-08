/** Final Chat text is validated before any QQ send; full model evidence remains in the counted request record. */
import { z } from 'zod'
import { BotError } from './config.ts'
import { cleanChatReply, type SelectedChatPreset } from './chat-presets.ts'

const replySchema = z.object({ brief: z.string().trim(), body: z.string().trim().min(1) }).strict()
const messagesSchema = z.object({ brief: z.string().trim(), messages: z.array(z.string().trim().min(1)).min(1) }).strict()

/** Parse independently sendable QQ messages; message lengths and counts in v2 are prompt targets.
 * @param value - Untrusted complete model output.
 * @param preset - Frozen output protocol.
 * @returns Ordered message bodies with no backend brief.
 */
export function parseChatMessages(value: unknown, preset: SelectedChatPreset): string[] {
  if (!('scene' in preset) && preset.output?.format !== 'miku-json-v2') return [parseChatOutput(value, preset)]
  let reply: z.infer<typeof messagesSchema>
  try { reply = messagesSchema.parse(JSON.parse(z.string().parse(value))) }
  catch (error) { throw new BotError('CHAT_REPLY_INVALID', 'Chat reply requires brief/messages JSON; nothing was sent.', { cause: error }) }
  if (!('scene' in preset) && preset.output?.format === 'miku-json-v2' && Array.from(reply.brief).length > preset.output.maxBriefCharacters)
    throw new BotError('CHAT_REPLY_TOO_LONG', 'Chat brief exceeds its preset character limit; nothing was sent.')
  return reply.messages
}

/** Extract the QQ body using the same frozen preset in live Chat and semantic evaluation.
 * @param value - Untrusted final model text, after normal completion settlement.
 * @param preset - Frozen output format and character limits; omitted output retains plain replies.
 * @returns Legacy body or newline-joined v2 messages for text comparisons; backend briefs are excluded.
 * @throws BotError for invalid JSON replies or exceeded historical hard limits.
 */
export function parseChatOutput(value: unknown, preset: SelectedChatPreset): string {
  if ('scene' in preset || preset.output?.format === 'miku-json-v2') return parseChatMessages(value, preset).join('\n')
  if (preset.output?.format !== 'miku-json-v1') return z.string().min(1).parse(cleanChatReply(z.string().min(1).parse(value)))
  let reply: z.infer<typeof replySchema>
  try { reply = replySchema.parse(JSON.parse(z.string().parse(value))) }
  catch (error) { throw new BotError('CHAT_REPLY_INVALID', 'Chat reply is not valid brief/body JSON; nothing was sent. Check the preset and model response.', { cause: error }) }
  if (Array.from(reply.body).length > preset.output.maxBodyCharacters || Array.from(reply.brief).length > preset.output.maxBriefCharacters)
    throw new BotError('CHAT_REPLY_TOO_LONG', 'Chat reply exceeds its preset character limits; nothing was sent. Check the preset and model response.')
  return reply.body
}
