/** Durable mode identity and raw-source visibility; this module never dispatches work. */
import { z } from 'zod'
import type { Store } from './store.ts'
import { frozenSettingsSchema } from './config.ts'
import { nativeMessageSchema } from './window-entries.ts'
import { resolvedInferenceSchema } from './inference-config.ts'

export const storyConfigSchema = z.object({
  scenes: z.object({ owner_private: z.boolean(), other_private: z.boolean(), group: z.boolean(), social: z.boolean() }).strict(),
  conversations: z.array(z.string().min(1).max(500)).max(10000).refine(ids => new Set(ids).size === ids.length),
}).strict()
export const storyBodySchema = z.object({ before: z.number().int().nonnegative(), selfId: z.string().default('companion:miku'), prompt: z.string(), settings: frozenSettingsSchema,
  version: z.union([z.literal(1), z.literal(2)]).default(1),
  access: z.object({namespace:z.string(),identities:z.number(),deletions:z.number()}).strict().nullable().default(null),
  base: z.array(nativeMessageSchema).optional(),
  projections: z.array(z.object({ id: z.string(), projection: nativeMessageSchema }).strict()).default([]),
  // An absent legacy summary version must stay absent: queued jobs hash the exact binding shape.
  summary: z.object({ version: z.union([z.literal(1), z.literal(2)]).optional(), messages: z.array(nativeMessageSchema), inference: resolvedInferenceSchema }).strict().optional(),
  error: z.string().optional(), diary: z.string().optional(),
}).strict()
export interface StorySession {
  id: string; conversation: string; epoch: number; state: 'entering' | 'active' | 'closing' | 'completed'
  enteredAt: number; lastActivity: number; endedAt: number | null; reason: string | null; body: z.infer<typeof storyBodySchema>
}
export function readStory(store: Store, id: string): StorySession | null {
  const row = store.db.prepare('SELECT * FROM story_sessions WHERE id=?').get(id)
  if (!row) return null
  return { id: String(row.id), conversation: String(row.conversation), epoch: Number(row.epoch),
    state: z.enum(['entering','active','closing','completed']).parse(row.state), enteredAt: Number(row.entered_at), lastActivity: Number(row.last_activity),
    endedAt: row.ended_at === null ? null : Number(row.ended_at), reason: row.reason === null ? null : String(row.reason),
    body: storyBodySchema.parse(JSON.parse(String(row.body))) }
}
export function currentStory(store: Store, conversation: string): StorySession | null {
  const row = store.db.prepare("SELECT id FROM story_sessions WHERE conversation=? AND epoch=? AND state IN ('entering','active','closing')").get(conversation, store.contextEpoch(conversation))
  return row ? readStory(store, String(row.id)) : null
}
export function storyPaused(store: Store, conversation: string): boolean { return currentStory(store, conversation) !== null }
export function storyDispatch(store: Store, dispatch: string): string | null {
  const row = store.db.prepare("SELECT json_extract(body,'$.story') story FROM tasks WHERE id=? OR json_extract(result,'$.dispatchId')=? ORDER BY rowid LIMIT 1").get(dispatch, dispatch)
  return typeof row?.story === 'string' ? row.story : null
}
export function hideStoryMessage(store: Store, conversation: string, message: string, story: string | null, kind: 'story' | 'notice'): void {
  store.db.prepare('INSERT OR IGNORE INTO plugin_hidden_messages VALUES(?,?,?,?)').run(conversation, message, story, kind)
}
