import { expect, it } from 'vitest'
import { activeLegacyChatPreset as activeChatPreset, assembleLegacyChatPreset as assembleChatPreset, legacyChatPresetsSchema as chatPresetsSchema, cleanChatReply } from '../../src/legacy-chat-presets.ts'
const defaultChatPresets = () => { const preset = createMikuChatPreset(); return { activeId: preset.id, presets: [preset] } }
import { renderPrompt } from '../../src/functional-prompts.ts'
import { createLegacyMikuChatPreset as createMikuChatPreset } from '../../src/miku-chat-preset.ts'

it('places dialogue writing and character material before history and JSON rules before native tools', () => {
  const preset = createMikuChatPreset('元气、可爱，容易害羞')
  const assembled = assembleChatPreset(preset, [{ role: 'user', content: '你好，Miku' }],
    [{ role: 'assistant', content: null, tool_calls: [{ id: 'file-1', type: 'function', function: { name: 'read_files', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'file-1', content: '文件内容' }])
  expect(assembled).toMatchSnapshot('Miku dialogue writing with ordered local delivery')
  expect(preset.blocks.filter(block => block.kind === 'history')).toHaveLength(1)
  expect(preset.blocks.some(block => block.kind === 'message' && block.role === 'assistant')).toBe(false)
  expect(JSON.stringify(assembled)).not.toMatch(/RESET ROLE|清空了之前|NSFW/)
  const changed = assembleChatPreset({ ...preset, output: { format: 'miku-json-v1', maxBodyCharacters: 12, maxBriefCharacters: 40 } }, [])
  expect(changed.at(-1)?.content).toContain('最多 12 字')
  expect(changed.at(-1)?.content).toContain('最多 40 字')
})

it('orders system, user, assistant and history blocks while keeping tool results separate', () => {
  const collection = defaultChatPresets(), preset = activeChatPreset(collection)
  const history = preset.blocks.find(block => block.kind === 'history')
  if (!history) throw new Error('Missing history')
  const input = chatPresetsSchema.parse({ activeId: preset.id, presets: [{ ...preset, output: { format: 'plain' }, blocks: [
    { id: crypto.randomUUID(), name: 'System', kind: 'message', enabled: true, role: 'system', content: '{{persona}}' },
    { id: crypto.randomUUID(), name: 'User instruction', kind: 'message', enabled: true, role: 'user', content: 'Before history' },
    history,
    { id: crypto.randomUUID(), name: 'Assistant', kind: 'message', enabled: true, role: 'assistant', content: 'After history' },
    { id: crypto.randomUUID(), name: 'Disabled', kind: 'message', enabled: false, role: 'system', content: 'must not enter request' },
  ] }] })
  expect(assembleChatPreset(activeChatPreset(input), [{ role: 'user', content: 'Latest chat' }],
    [{ role: 'tool', tool_call_id: 'read-1', content: 'file result' }])).toEqual([
    { role: 'system', content: '{{persona}}' }, { role: 'user', content: 'Before history' },
    { role: 'system', content: renderPrompt('plain-output') }, { role: 'user', content: 'Latest chat' }, { role: 'assistant', content: 'After history' },
    { role: 'tool', tool_call_id: 'read-1', content: 'file result' },
  ])
})

it('rejects duplicate or disabled history, invalid roles, dangling selections and oversized prompt text', () => {
  const value = defaultChatPresets(), preset = activeChatPreset(value)
  const history = preset.blocks.find(block => block.kind === 'history')
  if (!history) throw new Error('Missing history')
  const parse = (blocks: unknown[]) => chatPresetsSchema.parse({ activeId: preset.id, presets: [{ ...preset, blocks }] })
  expect(() => parse([...preset.blocks, { ...history, id: crypto.randomUUID() }])).toThrow()
  expect(() => parse([{ ...history, enabled: false }])).toThrow()
  expect(() => parse([{ ...preset.blocks[0], role: 'tool' }, history])).toThrow()
  expect(() => chatPresetsSchema.parse({ ...value, activeId: crypto.randomUUID() })).toThrow()
  expect(() => parse([history, ...Array.from({ length: 4 }, () => ({ id: crypto.randomUUID(), name: 'Text', kind: 'message', enabled: true, role: 'system', content: 'x'.repeat(20000) }))])).toThrow()
})

it('detaches preset snapshots and removes only leading legacy bot labels', () => {
  const value = defaultChatPresets(), frozen = activeChatPreset(value)
  value.presets[0]!.name = 'Changed later'
  expect(frozen.name).toBe('初音未来陪伴')
  expect(cleanChatReply('[QQ 331860970; bot] 你好')).toBe('你好')
  expect(cleanChatReply('请解释 [QQ 331860970; bot]')).toBe('请解释 [QQ 331860970; bot]')
  expect(cleanChatReply('[QQ 123; user] quoted')).toBe('[QQ 123; user] quoted')
})
