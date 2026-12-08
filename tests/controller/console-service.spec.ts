import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { ModelAvailability } from '../../src/model-state.ts'
import { projectChatSettings, roles } from '../../src/config.ts'
import { ConsoleService } from '../../src/console-service.ts'
import { createMikuChatPreset } from '../../src/miku-chat-preset.ts'
import { saveChatJob } from '../../src/chat-jobs.ts'
import { chatDeliverySchema } from '../../src/chat-delivery.ts'

const stores: Store[] = []

it('projects committed memory, retry state and confirmed delivery counts from the owning conversation', async () => {
  const { store, service } = fixture(), conversation = '100:private:200'
  store.append({ id: '1', conversation, selfId: '100', sender: '200', name: 'User', time: 1,
    direction: 'in', segments: [{ type: 'text', data: { text: 'recorded' } }] })
  store.db.prepare('INSERT INTO chat_memory VALUES(?,?,?,?)').run(conversation, 0, 1,
    JSON.stringify({ history: 'Historical fact', recent: [{ from: 1, through: 256, text: 'Recent fact' }], gaps: [] }))
  saveChatJob(store, { id: 'recent', conversation, epoch: 0, kind: 'recent', state: 'waiting', body: {
    inputHash: 'frozen', model: store.settings().chatInference.chat.model, runId: null, firstFailure: 100000, retries: 2, nextAt: 130000, error: 'offline',
  } })
  store.db.prepare('INSERT INTO chat_deliveries VALUES(?,?,?,?,?)').run('delivery', conversation, 0, 'waiting',
    JSON.stringify(chatDeliverySchema.parse({ ids: ['dispatch'], target: '200', type: 'private', mention: false, version: null,
      minimumDelayMs: 2000, maximumDelayMs: 4000, items: [
        { text: 'First', state: 'sent', messageId: '900', nextAt: null },
        { text: 'Second', state: 'pending', messageId: null, nextAt: 103000 },
      ] })))
  const view = await service.conversationContext(conversation)
  expect(view).toMatchObject({ memory: { history: 'Historical fact' },
    work: [{ kind: 'recent', state: 'waiting', retries: 2, nextAt: 130000 }],
    delivery: [{ state: 'waiting', sent: 1, total: 2, nextAt: 103000 }] })
  expect(store.calls()).toHaveLength(0)
})


it('saves a separate JSON preset and restores the old selection without changing persona or making model calls', async () => {
  const { store, service } = fixture(), previous = store.settings()
  const preset = createMikuChatPreset()
  await service.saveChatSettings({ revision: store.settingsRevision(), value: projectChatSettings({ ...previous, chatPresets: { activeId: preset.id, presets: [...previous.chatPresets.presets, preset] } }) })
  const next = store.settings()
  expect(next.functionalPrompts).toEqual(previous.functionalPrompts)
  expect(next.chatPresets.presets[0]).toEqual(previous.chatPresets.presets[0])
  expect(next.chatPresets.presets[1]?.scenes.owner_private.variables.briefCharacters).toBe(80)
  await service.saveChatSettings({ revision: store.settingsRevision(), value: projectChatSettings({ ...next, chatPresets: { ...next.chatPresets, activeId: previous.chatPresets.activeId } }) })
  expect(store.settings().chatPresets.activeId).toBe(previous.chatPresets.activeId)
  expect(store.calls()).toHaveLength(0)
})
afterEach(() => { for (const store of stores.splice(0)) store.close() })
function fixture() {
  const store = new Store(':memory:'); stores.push(store)
  const availability = new ModelAvailability(new SqliteMetadata(store.db), Object.values(roles), {
    quotaCooldownMs: 1000, listingRefreshMs: 1000, missingRefreshMs: 1000, gatewayCooldownMs: 1000 })
  const service = new ConsoleService(store, { availability,
    status: { connected: false, onebotPort: null, enabled: false, maintenanceActive: false } })
  return { store, service }
}

it('shows the retained messages and rejects feedback from another conversation or a cleared window', async () => {
  const { store, service } = fixture()
  for (let i = 0; i < 101; i++) store.append({ id: String(i), conversation: 'private:100:200', selfId: '100', sender: '200',
    name: 'User', time: i, direction: 'in', segments: [{ type: 'text', data: { text: String(i) } }] })
  expect((await service.context('private:100:200'))[0]?.id).toBe('0')
  expect((await service.conversations({offset:0,limit:50})).items[0]?.count).toBe(101)
  await expect(service.feedback({ conversation: 'private:100:300', messageId: '100', text: 'Feedback' })).rejects.toMatchObject({ code: 'FEEDBACK_MESSAGE' })
  await service.feedback({ conversation: 'private:100:200', messageId: '100', text: 'Feedback' })
  expect(store.getMeta<unknown[]>('feedback', []).length).toBe(1)
  store.clearContext('private:100:200')
  expect(await service.context('private:100:200')).toEqual([])
})
it('counts failed and retried requests without treating token estimates as actual usage', async () => {
  const { store, service } = fixture()
  store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)').run('call', 'chat', null, Date.now(), 'failed', JSON.stringify({ retry: true }))
  expect((await service.modelSettings()).calls).toMatchObject({ total: 1, today: 1, retries: 1, roles: { chat: 1 } })
  expect((await service.usage({from:0,to:Number.MAX_SAFE_INTEGER,offset:0,limit:50})).summary.tokens.total).toEqual({value:0,known:0,unknown:1})
  expect((await service.modelSettings()).callStates).toEqual({ failed: 1 })
})

it('previews only current-window images and refuses another conversation, files and cleared references', async () => {
  const { store } = fixture()
  const id = '11111111-1111-4111-8111-111111111111'
  const imageBytes = vi.fn(async () => ({ mime: 'image/png', bytes: Buffer.from('recorded-image') }))
  const availability = new ModelAvailability(new SqliteMetadata(store.db), Object.values(roles), {
    quotaCooldownMs: 1000, listingRefreshMs: 1000, missingRefreshMs: 1000, gatewayCooldownMs: 1000 })
  const service = new ConsoleService(store, { availability,
    status: { connected: false, onebotPort: null, enabled: false, maintenanceActive: false } }, Date.now, { imageBytes })
  store.append({ id: 'image', conversation: 'owner', selfId: '100', sender: '200', name: 'User', time: 1, direction: 'in',
    segments: [{ type: 'image', data: { attachmentId: id } }] })
  await expect(service.image('other', id)).rejects.toMatchObject({ code: 'ATTACHMENT_DENIED' })
  expect(imageBytes).not.toHaveBeenCalled()
  expect(await service.image('owner', id)).toEqual({ mime: 'image/png', bytes: Buffer.from('recorded-image') })
  imageBytes.mockImplementationOnce(async () => { store.clearContext('owner'); return { mime: 'image/png', bytes: Buffer.from('late') } })
  await expect(service.image('owner', id)).rejects.toMatchObject({ code: 'ATTACHMENT_DENIED' })
  await expect(service.image('owner', id)).rejects.toMatchObject({ code: 'ATTACHMENT_DENIED' })
  expect(imageBytes).toHaveBeenCalledTimes(2)
  store.append({ id: 'file', conversation: 'owner', selfId: '100', sender: '200', name: 'User', time: 2, direction: 'in',
    segments: [{ type: 'file', data: { attachmentId: id } }] })
  await expect(service.image('owner', id)).rejects.toMatchObject({ code: 'ATTACHMENT_DENIED' })
  store.append({ id: 'old-image', conversation: 'owner', selfId: '100', sender: '200', name: 'User', time: 3, direction: 'in',
    segments: [{ type: 'image', data: { attachmentId: id } }] })
  for (let index = 0; index < 128; index++) store.append({ id: `new-${index}`, conversation: 'owner', selfId: '100', sender: '200', name: 'User', time: index + 4, direction: 'in',
    segments: [{ type: 'text', data: { text: 'newer message' } }] })
  await expect(service.image('owner', id)).rejects.toMatchObject({ code: 'ATTACHMENT_DENIED' })
  expect(imageBytes).toHaveBeenCalledTimes(2)
})

it('rejects retired configuration and preserves active chat controls', async () => {
  const { store, service } = fixture()
  await expect(service.saveModelSettings({ revision: store.settingsRevision(), value: { chatInference: { ...store.settings().chatInference, chat: { model: 'm365/unknown', reasoning: { mode: 'default' } } }, chatRequestBudget: 3 } })).rejects.toMatchObject({ code: 'PROTECTED_SETTINGS' })
  await service.saveChatSettings({ revision: store.settingsRevision(), value: projectChatSettings({ ...store.settings(), chatContext: { retainedMessages: 128, refreshAtMessages: 300 } }) })
  expect(store.settings().chatContext.refreshAtMessages).toBe(300)
  const view = await service.modelSettings()
  expect(Object.keys(view.value.chatInference)).toEqual(['chat','recentSummary','historySummary','eventExtraction','eventConsolidation','stickerAnalysis','personSummary','shortSummary','personaUpdate','personaGuidance','personaSummary'])
  for (const key of ['tasks', 'releases', 'roleRuns', 'runtime', 'supervisor', 'approvalURL']) expect(view).not.toHaveProperty(key)
})

it('paginates metadata without parsing payloads and returns complete evidence on demand', async () => {
  const { store, service } = fixture()
  const insert = store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?)')
  insert.run('old', 'chat', null, 1, 'completed', '{"request":"preserved","response":"complete"}')
  insert.run('latest', 'chat', null, 2, 'completed', '{"request":"large private body"}')
  const page = await service.calls({ offset: 0, limit: 1 })
  expect(page).toEqual({ items: [{ id: 'latest', role: 'chat', taskId: null, time: 2, state: 'completed' }], offset: 0, limit: 1, total: 2 })
  expect(JSON.stringify(page)).not.toContain('private')
  expect((await service.calls({ offset: 1, limit: 1 })).items[0]?.id).toBe('old')
  expect(await service.call('old')).toMatchObject({ body: { request: 'preserved', response: 'complete' } })
  await expect(service.call('missing')).rejects.toMatchObject({ code: 'CALL_NOT_FOUND' })
})
