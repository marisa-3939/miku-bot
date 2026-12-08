/** Reject undeclared functional instructions before controller tests and CI. */
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { functionalPromptCatalog } from '../src/functional-prompts.ts'

/** Inspect a controller module for inline or unregistered model instructions.
 * @param source - TypeScript source under the controller's ownership.
 * @param filename - Diagnostic module name.
 * @returns Source-position diagnostics; an empty array permits the module.
 */
export function inspectFunctionalPrompts(source: string, filename: string): string[] {
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
  const ids = new Set(functionalPromptCatalog().map(block => block.id)), failures: string[] = []
  const report = (node: ts.Node, reason: string) => {
    failures.push(`${filename}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}: ${reason}`)
  }
  const propertyName = (node: ts.PropertyName) => ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : ''
  const unwrap = (node: ts.Expression): ts.Expression => ts.isAsExpression(node) || ts.isParenthesizedExpression(node)
    ? unwrap(node.expression) : node
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['renderPrompt', 'promptPolicy'].includes(node.expression.text)) {
      const id = node.arguments[0]
      if (id && ts.isStringLiteral(id) && !ids.has(id.text)) report(id, 'Unregistered functional prompt')
    }
    if (ts.isPropertyAssignment(node) && ['content', 'prompt', 'text', 'description'].includes(propertyName(node.name))) {
      const expression = unwrap(node.initializer)
      const system = ts.isObjectLiteralExpression(node.parent) && node.parent.properties.some(property =>
        ts.isPropertyAssignment(property) && propertyName(property.name) === 'role' && ts.isStringLiteral(unwrap(property.initializer))
        && unwrap(property.initializer).getText(tree).slice(1, -1) === 'system')
      const task = ['prompt', 'text'].includes(propertyName(node.name)) && ts.isObjectLiteralExpression(node.parent)
        && node.parent.properties.some(property => ts.isPropertyAssignment(property) && propertyName(property.name) === 'images')
      const tool = propertyName(node.name) === 'description' && ts.isObjectLiteralExpression(node.parent)
        && node.parent.properties.some(property => ts.isPropertyAssignment(property) && propertyName(property.name) === 'parameters')
      if ((system || task || tool) && (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression) || ts.isTemplateExpression(expression)))
        report(expression, 'Inline functional instruction; register it in functional-prompts.ts')
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return failures
}

/** Validate catalog completeness and every controller module without mutating files.
 * @returns Completion only when all registered instructions have presentation metadata.
 */
export async function verifyFunctionalPrompts(): Promise<void> {
  const catalog = functionalPromptCatalog(), ids = new Set<string>()
  for (const block of catalog) {
    if (ids.has(block.id) || !block.title.zh || !block.title.en || !block.group.zh || !block.group.en || !block.condition.zh || !block.condition.en || !block.purpose.zh || !block.purpose.en || !block.location)
      throw new Error(`Incomplete or duplicate functional prompt: ${block.id}`)
    ids.add(block.id)
  }
  const directory = new URL('../src/', import.meta.url), failures: string[] = []
  for (const file of await readdir(directory)) {
    if (!file.endsWith('.ts') || ['functional-prompts.ts', 'miku-chat-preset.ts'].includes(file)) continue
    failures.push(...inspectFunctionalPrompts(await readFile(new URL(file, directory), 'utf8'), file))
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await verifyFunctionalPrompts()
  process.stdout.write('Functional prompts: complete catalog and no inline system instructions\n')
}
