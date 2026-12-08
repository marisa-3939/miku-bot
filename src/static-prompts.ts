/** Editable static templates retain catalog identifiers and one-pass variable substitution. */
import { functionalPromptCatalog } from './functional-prompts.ts'

/** Required static functions, in their original runtime order. */
export const staticPromptIds = ['output-v2', 'files', 'attachment-safety', 'history-identity', 'participant-mapping'] as const
/** Catalog identity of a required static instruction. */
export type StaticPromptId = typeof staticPromptIds[number]

/** Read a registered static template without administrator overrides.
 * @param id - Required static function.
 * @returns Catalog definition with its editable template and supported variables.
 */
export function staticPromptDefinition(id: StaticPromptId) {
  const definition = functionalPromptCatalog().find(item => item.id === id)
  if (!definition) throw new Error(`Missing static prompt: ${id}`)
  return { ...definition, template: definition.staticContent }
}

/** List unsupported placeholders without interpreting replacement values as templates.
 * @param id - Static function whose variables are allowed.
 * @param content - Administrator template.
 * @returns Unsupported placeholder names.
 */
export function unknownStaticVariables(id: StaticPromptId, content: string): string[] {
  const allowed = new Set(staticPromptDefinition(id).variables.map(key => key === 'maxBriefCharacters' ? 'briefCharacters' : key))
  allowed.add('Master')
  return [...content.matchAll(/\{\{([^{}]+)\}\}/g)].map(match => match[1]!).filter(key => !allowed.has(key))
}

/** Render administrator text once using controller-owned values.
 * @param content - Validated static template.
 * @param values - Variables captured for this reply.
 * @returns Model-visible text; missing values reject instead of silently disappearing.
 */
export function renderStaticPrompt(content: string, values: Record<string, unknown>): string {
  return content.replace(/\{\{([^{}]+)\}\}/g, (_match, key: string) => {
    if (!(key in values)) throw new Error(`Missing static prompt variable: ${key}`)
    return String(values[key])
  })
}
