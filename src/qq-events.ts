/** OneBot wire input is validated before it reaches conversation or media services. */
import { z } from 'zod'

const account = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform(String)
/** Only scalar segment metadata is admitted; unsupported nested fields remain transport-owned. */
export const qqSegmentSchema = z.object({ type: z.string(),
  data: z.record(z.string(), z.unknown()).transform(data => {
    const scalars: Record<string, string | number | boolean> = {}
    for (const [key, value] of Object.entries(data))
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') scalars[key] = value
    return scalars
  }) }).loose()
/** Group messages require a group identity instead of falling back to an empty peer. */
export const qqMessageSchema = z.object({ post_type: z.literal('message'), message_type: z.enum(['private','group']),
  self_id: account, user_id: account, group_id: account.optional(), message_id: z.union([z.string(),z.number()]).transform(String),
  time: z.number().nonnegative(), message: z.array(qqSegmentSchema),
  sender: z.object({ nickname: z.string().optional(), card: z.string().optional() }).loose(),
}).loose().refine(value => value.message_type !== 'group' || value.group_id !== undefined)
/** Notices are processed outside the serialized media preparation queue. */
export const qqNoticeSchema = z.object({ post_type: z.literal('notice'), self_id: account, notice_type: z.string(),
  sub_type: z.string().optional(), group_id: account.optional(), user_id: account,
  target_id: account.optional(), operator_id: account.optional(), sender_id: account.optional(),
  message_id: z.union([z.string(),z.number()]).transform(String).optional(), time: z.number().nonnegative(),
}).loose()
/** A validated message persisted before asynchronous media preparation. */
export type QqMessage = z.infer<typeof qqMessageSchema>
