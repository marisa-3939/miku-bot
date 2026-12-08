/** A final tool synthesizes one Japanese utterance through the current adapter's delivery capability. */
import { z } from 'zod'
import { timerChoiceSchema } from './timer-policy.ts'
import { BotError } from './config.ts'
import { KnownToolFailure } from './tool-batches.ts'
import type { ToolPlugin } from './tool-registry.ts'
import { deliveredReplySchema, speechInferenceSchema } from './speech.ts'
import { toolPromptDescription } from './functional-prompts.ts'

/** Register application-owned sampling settings without exposing process paths or reference audio. */
export function voiceTool(): ToolPlugin {
  let inference = speechInferenceSchema.parse({})
  return {
    id: 'send_voice', version: 1, name: '日语语音 / Japanese voice', summary: '用日语语音回复当前会话',
    description: toolPromptDescription('send_voice'), configuration: speechInferenceSchema,
    defaults: speechInferenceSchema.parse({}),
    fields: [
      { key: 'temperature', label: 'Temperature', type: 'number', min: 0, max: 2, step: .1 },
      { key: 'top_k', label: 'Top K', type: 'number', min: 0, max: 2147483647, step: 1 },
      { key: 'top_p', label: 'Top P', type: 'number', min: 0, max: 1, step: .05 },
      { key: 'max_tokens', label: 'Maximum tokens', type: 'number', min: 1, max: 8192, step: 1 },
      { key: 'do_sample', label: 'Sampling', type: 'boolean' },
      { key: 'seed', label: 'Seed (-1 = random)', type: 'number', min: -1, max: 4294967295, step: 1 }
    ],
    information: { model: 'Higgs Audio v3 Q4_K_M', language: 'ja', voice: 'station_sounds_miku.mp3' },
    activate: async raw => { inference = speechInferenceSchema.parse(raw) },
    bind: context => {
      const { speech, delivery, signal } = context
      if (!speech?.speechConfigured || !delivery?.audioOutput || !signal) return undefined
      const frozen = { ...inference }
      const parameters = z.object({text:z.string().trim().min(1),...(context.stageVoiceTimer ? {nextTimer:timerChoiceSchema} : {}),
        ...(context.stageVoiceEmotion ? {emotionDelta:z.unknown().optional()} : {})}).strict()
      return {
        name: 'send_voice', effect: 'final', parameters,
        authorize: context.authorize,
        conclude: content => deliveredReplySchema.parse(JSON.parse(content)),
        execute: async (raw, invocation) => {
          const input = parameters.parse(raw), { text } = input
          if (!invocation) throw new KnownToolFailure('VOICE_CALL_ID_REQUIRED')
          const lifetime = invocation.signal ?? signal
          const key = `voice.receipt.${context.dispatchId}.${invocation.callId}`
          const saved = context.metadata.read(key)
          if (saved !== null) return JSON.stringify(deliveredReplySchema.parse(saved))
          context.authorize()
          let preparing = true
          try {
            lifetime.throwIfAborted()
            await delivery.checkAudio()
            const bytes = await speech.synthesize(text, frozen, `${context.dispatchId}:${invocation.callId}`, lifetime)
            lifetime.throwIfAborted()
            context.authorize()
            const attachment = await context.attachments.put(context.conversation, 'miku-voice.wav', 'audio/wav', bytes)
            context.store.setMeta(`voice.synthesis.${attachment.id}`, { text, inference: frozen, model: 'Higgs Audio v3 Q4_K_M', language: 'ja' })
            context.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(`voice.synthesis.${attachment.id}`, context.conversation)
            if (context.stageVoiceTimer) context.stageVoiceTimer(timerChoiceSchema.parse('nextTimer' in input ? input.nextTimer : undefined))
            context.stageVoiceEmotion?.('emotionDelta' in input ? input.emotionDelta : undefined, invocation.callId)
            lifetime.throwIfAborted()
            preparing = false
            const receipt = await delivery.deliver([{ type: 'record', data: {
              attachmentId: attachment.id, status: 'ready', language: 'ja', text, source: 'tts'
            } }], invocation.callId)
            context.metadata.write(key, receipt)
            context.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key, context.conversation)
            return JSON.stringify(receipt)
          } catch (error) {
            if (error instanceof KnownToolFailure) throw error
            if (preparing) throw new KnownToolFailure(error instanceof BotError ? error.code : 'TTS_PREPARATION_FAILED')
            throw error
          }
        }
      }
    }
  }
}
