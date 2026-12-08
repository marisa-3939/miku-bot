/** Validated image features, description results and deployment-selected matching limits. */
import { z } from 'zod'

/** Only an adapter's native classification admits an image to the sticker cache. */
export const imageKindSchema = z.enum(['image', 'sticker', 'unknown'])
/** Wire and durable features from one fixed preprocessing and OCR model version. */
export const imageFeaturesSchema = z.object({ version: z.string().min(1), phash64: z.string().regex(/^[a-f0-9]{16}$/),
  phash256: z.string().regex(/^[a-f0-9]{64}$/).optional(), ocr: z.object({ detected: z.number().int().nonnegative(),
    blocks: z.array(z.object({ text: z.string(), confidence: z.number().min(0).max(1) }).strict()) }).strict().optional() }).strict()
/** Administrator-owned cache and matching choices; errors preserve the original medium. */
export const stickerConfigSchema = z.object({ enabled: z.boolean().default(true),
  phash64Distance: z.number().int().min(0).max(64).default(4),
  phash256Distance: z.number().int().min(0).max(256).default(12),
  ocrConfidence: z.number().min(0).max(1).default(0.90),
  descriptionCharacters: z.number().int().positive().max(4096).default(256),
  textCharacters: z.number().int().positive().max(8192).default(1024),
  outputTokens: z.number().int().positive().default(1024),
}).strict()
/** A description contains only information visible in the provided image. */
export const stickerDescriptionSchema = z.object({ description: z.string().trim().min(1),
  visibleText: z.string(), uncertainty: z.string() }).strict()
/** A private service receives bounded bytes, never a transport URL or model-selected path. */
export interface ImageFeatureProvider {
  /** Compute features without changing the authoritative source image.
   * @param bytes - Complete authorized image bytes.
   * @param mode - Required feature set.
   * @param signal - Request lifetime.
   * @returns Versioned hashes and, for full mode, detected and recognized text.
   */
  imageFeatures(bytes: Buffer, mode: 'hash64' | 'full', signal: AbortSignal): Promise<z.infer<typeof imageFeaturesSchema>>
}
