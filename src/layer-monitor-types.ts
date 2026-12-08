/** Browser-safe, validated projections of configured prompt groups. No durable conversation data. */
import { z } from 'zod'

export const layerMonitorScenes = ['owner_private', 'other_private', 'group', 'social'] as const
export const monitorLayers = ['static', 'memory', 'window', 'active', 'background', 'tools'] as const
export const monitorGroups = ['preset', 'tool-protocol', 'timer-protocol', 'platform-protocol', 'memory-protocol',
  'summaries', 'window-records', 'custom-active', 'reply-context', 'tool-context', 'behavior-context', 'group-target',
  'memory-state', 'analysis-person', 'analysis-event', 'analysis-history', 'analysis-recent',
  'tool-selection', 'tool-parameters', 'tool-results', 'tool-terminal'] as const
export const monitorConditions = ['always', 'runtime', 'summaries', 'window-order', 'emotion', 'quotes', 'people', 'incoming',
  'linked-people', 'recalls', 'qq-private', 'qq-group', 'internal', 'tool-history', 'tool-decision', 'tool-parameters',
  'behavior', 'behavior-incoming', 'behavior-backlog', 'behavior-other', 'refresh', 'eligible-people', 'history-full', 'after-history', 'terminal', 'memory'] as const
export const monitorRelations = ['next', 'frozen-context', 'analysis', 'history-first', 'next-window',
  'select-tools', 'invoke', 'continue-reply', 'finish', 'memory-retrieval'] as const

const messageSchema = z.object({
  role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(z.record(z.string(), z.unknown())), z.null()]),
  tool_calls: z.array(z.object({ id: z.string(), type: z.literal('function'),
    function: z.object({ name: z.string(), arguments: z.string() }).strict() }).strict()).optional(),
  tool_call_id: z.string().optional(),
}).strict()
const entrySchema = z.object({
  condition: z.enum(monitorConditions),
  messages: z.array(messageSchema),
  /** A variable-length sequence whose original roles and order are determined by the frozen window. */
  sequence: z.string().optional(),
  tools: z.array(z.object({ type: z.literal('function'), function: z.object({
    name: z.string(), description: z.string(), parameters: z.record(z.string(), z.unknown()),
  }).strict() }).strict()).optional(),
}).strict()
const variantSchema = z.object({
  scenes: z.array(z.enum(layerMonitorScenes)).min(1),
  status: z.enum(['configured', 'conditional', 'disabled', 'not-applicable']),
  entries: z.array(entrySchema),
}).strict()
export const layerMonitorSchema = z.object({
  revision: z.number().int().nonnegative(), readAt: z.number().int().nonnegative(),
  preset: z.object({ id: z.string(), name: z.string() }).strict(), chatEnabled: z.boolean(),
  rows: z.array(z.object({ id: z.enum(monitorGroups), layer: z.enum(monitorLayers),
    branch: z.enum(['main', 'background', 'tools']), variants: z.array(variantSchema).min(1),
  }).strict()),
  edges: z.array(z.object({ from: z.enum(monitorGroups), to: z.enum(monitorGroups),
    relation: z.enum(monitorRelations), dashed: z.boolean(),
  }).strict()),
}).strict().superRefine((value, context) => {
  const ids = new Set(value.rows.map(row => row.id))
  if (ids.size !== value.rows.length) context.addIssue({ code: 'custom', message: 'Duplicate prompt group' })
  for (const row of value.rows) {
    const scenes = row.variants.flatMap(variant => variant.scenes)
    if (scenes.length !== 4 || new Set(scenes).size !== 4)
      context.addIssue({ code: 'custom', message: `Incomplete scene coverage: ${row.id}` })
    if (row.variants.length === 1 ? scenes.some((scene, i) => scene !== layerMonitorScenes[i])
      : row.variants.length !== 4 || row.variants.some((variant, i) => variant.scenes.length !== 1 || variant.scenes[0] !== layerMonitorScenes[i]))
      context.addIssue({ code: 'custom', message: `Invalid scene lanes: ${row.id}` })
  }
  for (const edge of value.edges) if (!ids.has(edge.from) || !ids.has(edge.to))
    context.addIssue({ code: 'custom', message: 'Unknown prompt group connection' })
})

export type LayerMonitor = z.infer<typeof layerMonitorSchema>
export type MonitorRow = LayerMonitor['rows'][number]
export type MonitorVariant = MonitorRow['variants'][number]
export type MonitorEntry = MonitorVariant['entries'][number]
export type MonitorCondition = typeof monitorConditions[number]
