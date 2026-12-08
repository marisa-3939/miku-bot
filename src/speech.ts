/** Japanese speech inputs and controller-owned terminal delivery receipts. */
import { z } from 'zod'
import type { Segment } from './store.ts'
import type { GeneratedGroupReply, RichReply } from './qq-output.ts'

/** Native Higgs sampling defaults; -1 asks the engine for a fresh random seed. */
export const speechInferenceSchema = z.object({
  temperature: z.number().min(0).max(2).default(0.8),
  top_k: z.number().int().nonnegative().max(2147483647).default(30),
  top_p: z.number().min(0).max(1).default(0.8),
  max_tokens: z.number().int().positive().max(8192).default(1024),
  do_sample: z.boolean().default(true),
  seed: z.number().int().min(-1).max(4294967295).default(-1)
}).strict()
/** Sampling is frozen by the controller, never supplied as model tool arguments. */
export type SpeechInference = z.infer<typeof speechInferenceSchema>
/** Acknowledged delivery ends a Chat run without another inference. */
export const deliveredReplySchema = z.object({ delivered: z.literal(true), deliveryId: z.string().min(1) }).strict()
/** An explicit model decision ends the task successfully without creating a platform message. */
export const silentReplySchema = z.object({ silent: z.literal(true) }).strict()
/** An adapter-neutral, conversation-bound capability supplied by the active reply owner. */
export interface ReplyDelivery {
  readonly audioOutput: boolean
  /** Check live adapter capability before synthesis. */
  checkAudio(): Promise<void>
  /** Persist and deliver one owned message; unknown sends reject without permission to retry. */
  deliver(segments: Segment[], callId: string): Promise<z.infer<typeof deliveredReplySchema>>
  /** Deliver a validated intermediate reply while keeping the owning Chat task open. */
  intermediate?(reply: (string | RichReply)[] | GeneratedGroupReply, responseId: string): Promise<z.infer<typeof deliveredReplySchema>>
}

/** Speech providers return complete WAV bytes and retain cancellation ownership until settlement. */
export interface SpeechSynthesis {
  readonly speechConfigured: boolean
  synthesize(text: string, inference: SpeechInference, identity: string, signal: AbortSignal): Promise<Buffer>
}
