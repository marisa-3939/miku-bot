/** Static React rendering verifies Chat controls without a browser transport. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ScenePresetEditor } from '../../web/dashboard/preset-editor.tsx'
import { SessionPanel } from '../../web/dashboard/session-panel.tsx'
import { createMikuChatPreset } from '../../src/miku-chat-preset.ts'
import { settingsEn as en } from '../../web/dashboard/locales/settings.ts'
import { functionalPromptCatalog } from '../../src/functional-prompts.ts'

it('renders v2 prompt targets without a body character-limit control', () => {
  const preset = createMikuChatPreset()
  const html = renderToStaticMarkup(createElement(ScenePresetEditor, { value: { activeId: preset.id, presets: [preset] },
    t: en, chinese: false, scene: 'owner_private', catalog: functionalPromptCatalog(), variables: true, choose: () => {}, busy: false, change: () => {} }))
  expect(html).toContain(en.sentenceTokens)
  expect(html).toContain(en.maximumMessages)
  expect(html).not.toContain(en.maxBodyCharacters)
})

it('renders memory, retry deadlines and partial delivery in the session', () => {
  const html = renderToStaticMarkup(createElement(SessionPanel, { conversation: '100:private:200', messages: [], t: en,
    refresh: async () => {}, feedback: async () => {},
    state: { id: '100:private:200', count: 0,
      memory: { history: 'Remembered historical fact', recent: [{ from: 1, through: 256, text: 'Recent fact' }],
        gaps: [{ from: 257, through: 384, reason: 'CHAT_RETRIES_EXHAUSTED' }] },
      work: [{ kind: 'recent', state: 'waiting', retries: 2, nextAt: 130000, error: 'gateway_request_timeout' }],
      delivery: [{ state: 'waiting', sent: 1, total: 3, nextAt: 103000 }],
    } }))
  expect(html).toContain('Remembered historical fact')
  expect(html).toContain('Recent fact')
  expect(html).toContain(en.memoryGaps)
  expect(html).toContain(en.chatRetries)
  expect(html).toContain(en.chatDelivery)
  expect(html.replace(/<[^>]*>/g, '')).toContain('1/3')
})
