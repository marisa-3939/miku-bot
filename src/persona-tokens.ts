/** Offline, pinned DeepSeek vocabulary. No network access or inference during counting. */
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { Tokenizer } from '@huggingface/tokenizers'
import { BotError } from './config.ts'
import type { NativeMessage } from './conversation-context.ts'

let tokenizer: Tokenizer | undefined
const counts = new Map<string, number>()
export function personaTokens(text: string): number {
  const cached = counts.get(text)
  if (cached !== undefined) return cached
  if (!tokenizer) {
    const bytes = gunzipSync(readFileSync(new URL('./resources/persona-tokenizer.json.gz', import.meta.url)))
    if (createHash('sha256').update(bytes).digest('hex') !== 'c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b')
      throw new BotError('PERSONA_TOKENIZER', 'The pinned vocabulary failed verification')
    tokenizer = new Tokenizer(JSON.parse(bytes.toString('utf8')), {})
  }
  const count = tokenizer.encode(text, { add_special_tokens: false }).ids.length
  if (counts.size >= 512) counts.delete(counts.keys().next().value!)
  counts.set(text, count)
  return count
}

/** A margin covers provider role delimiters and reasoning headers, which are not message content. */
export function measurePersonaRequest(messages: NativeMessage[], model: string) {
  let name = model
  if (model.startsWith('api:')) {
    try { name = Buffer.from(model.split(':').at(-1)!, 'base64url').toString('utf8') } catch { /* Unknown models use the byte bound. */ }
  }
  let tokens = 256
  for (const message of messages) {
    if (!['system', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string' || message.tool_calls || message.tool_call_id)
      throw new BotError('PERSONA_INPUT_SHAPE', 'Persona inputs accept text summary messages only')
    tokens += (name === 'deepseek-flash' ? personaTokens(message.content) : Buffer.byteLength(message.content)) + 16
  }
  return { tokens, bytes: Buffer.byteLength(JSON.stringify(messages)) }
}
