/** Invalid model text cannot be silently repaired into a QQ reply. */
import { expect, it } from 'vitest'

import { parseChatOutput, parseChatMessages } from '../../src/chat-output.ts'
import { createLegacyMikuChatPreset as createMikuChatPreset } from '../../src/miku-chat-preset.ts'

const preset = createMikuChatPreset()
const v2 = structuredClone(preset)
preset.output = { format: 'miku-json-v1', maxBodyCharacters: 20, maxBriefCharacters: 80 }
it('keeps v2 messages intact beyond the prompt length and count targets', () => {
  const messages = Array.from({ length: 5 }, (_, index) => `${index}${'长'.repeat(40)}`)
  expect(parseChatMessages(JSON.stringify({ brief: '后台', messages }), v2)).toEqual(messages)
  expect(() => parseChatMessages('{"brief":"后台","messages":[]}', v2)).toThrow()
  expect(() => parseChatMessages('{"brief":"后台","messages":[""]}', v2)).toThrow()
})
it('extracts only trimmed body and counts Chinese, supplementary code points and kaomoji', () => {
  expect(parseChatOutput(JSON.stringify({ brief: '  对象：当前提问者  ', body: '  Miku来啦(^_^)  ' }), preset)).toBe('Miku来啦(^_^)')
  expect(parseChatOutput(JSON.stringify({ brief: '摘'.repeat(80), body: '𠮷'.repeat(20) }), preset)).toBe('𠮷'.repeat(20))
  expect(() => parseChatOutput(JSON.stringify({ brief: '', body: '𠮷'.repeat(21) }), preset)).toThrow(expect.objectContaining({ code: 'CHAT_REPLY_TOO_LONG' }))
  expect(() => parseChatOutput(JSON.stringify({ brief: '摘'.repeat(81), body: '你好' }), preset)).toThrow(expect.objectContaining({ code: 'CHAT_REPLY_TOO_LONG' }))
})

it.each([
  'not JSON', '{"brief":"短摘要","body":', '```json\n{"brief":"摘要","body":"你好"}\n```',
  '说明：{"brief":"摘要","body":"你好"}', '{"brief":"摘要","body":"你好"} trailing',
  '[]', 'null', '{"body":"你好"}', '{"brief":"摘要"}', '{"brief":42,"body":"你好"}',
  '{"brief":"摘要","body":"你好","other":"extra"}', '{"brief":"摘要","body":"   "}',
])('rejects invalid final response %s without returning raw text', value => {
  expect(() => parseChatOutput(value, preset)).toThrow(expect.objectContaining({ code: 'CHAT_REPLY_INVALID' }))
})

it('preserves omitted and explicitly plain formats, including legacy bot labels', () => {
  const { output: _configuredFormat, ...plain } = createMikuChatPreset()
  expect(plain).not.toHaveProperty('output')
  expect(parseChatOutput('[QQ 100; bot] 你好', plain)).toBe('你好')
  expect(parseChatOutput('{"body":"original plain text"}', { ...plain, output: { format: 'plain' } }))
    .toBe('{"body":"original plain text"}')
})
