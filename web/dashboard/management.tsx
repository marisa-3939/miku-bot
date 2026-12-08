/** Shared model administration uses the dashboard's theme, controls and navigation guard. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Modal } from '../shared/ui-primitives/Modal.tsx'
import { StateDot } from '../shared/ui-primitives/StateDot.tsx'
import { randomUUID } from '../shared/crypto/index.ts'
import type { ConsoleRemote } from '../../src/console-types.ts'
import { ApiPanel } from './api-panel.tsx'
import { UsageMonitor } from './usage-monitor.tsx'
import { RequestLog } from './request-log.tsx'
import type { UsageReport } from '../../src/model-usage.ts'
import { zh, en } from './management-locales.ts'

const chinese = navigator.language.startsWith('zh'), t = chinese ? zh : en
export const managementText = chinese ? {
  history: '聊天记录', usage: '用量监控', models: '模型设置', agent: 'Chat 智能体',
  chat: '聊天回复', recentSummary: '最近记忆总结', historySummary: '历史记忆总结', eventExtraction: '事件记忆提取', eventConsolidation: '事件记忆整理', stickerAnalysis: '表情分析', personSummary: '人物记忆总结', shortSummary:'会话短总结',personaUpdate:'主人格归并',personaGuidance:'主人格指导',personaSummary:'主人格沉淀',
  default: '供应商默认', custom: '自定义', presets: '推理深度预设', presetName: '预设名称', presetValue: '实际参数值', add: '添加预设', remove: '移除',
  unsaved: '有未保存的修改', unsavedHelp: '请保存各分组的修改，或放弃修改后离开', discard: '放弃修改', stay: '继续编辑',
  conflict: '设置已更新，请保留草稿并重新加载', reload: '重新加载', presetMissing: '请选择当前模型的推理深度预设',
  inUse: '预设仍被功能引用，请先修改对应功能', follow: '跟随聊天模型', depth: '思考强度', name: '会话',
  allHistory: '完整历史', context: '当前上下文', debug: '调试', archive: '存档', empty: '暂无记录', saveContinue: '保存并继续',
} : {
  history: 'Chat records', usage: 'Usage monitor', models: 'Model settings', agent: 'Chat agent',
  chat: 'Chat reply', recentSummary: 'Recent summary', historySummary: 'Historical summary', eventExtraction: 'Event extraction', eventConsolidation: 'Event consolidation', stickerAnalysis: 'Sticker analysis', personSummary: 'Person memory summary', shortSummary:'Short summary',personaUpdate:'Persona integration',personaGuidance:'Persona guidance',personaSummary:'Persona consolidation',
  default: 'Provider default', custom: 'Custom', presets: 'Reasoning presets', presetName: 'Preset name', presetValue: 'Request value', add: 'Add preset', remove: 'Remove',
  unsaved: 'Unsaved changes', unsavedHelp: 'Save each edited section, or discard changes before leaving', discard: 'Discard changes', stay: 'Keep editing',
  conflict: 'Settings changed; keep your draft and reload', reload: 'Reload', presetMissing: 'Select a reasoning preset for this model',
  inUse: 'Preset is still referenced; update these functions first', follow: 'Follow Chat model', depth: 'Reasoning effort', name: 'Conversation',
  allHistory: 'Complete history', context: 'Current context', debug: 'Debug', archive: 'Archive', empty: 'No records', saveContinue: 'Save and continue',
}
const s = managementText
const functions = ['chat', 'recentSummary', 'historySummary', 'eventExtraction', 'eventConsolidation', 'stickerAnalysis', 'personSummary','shortSummary','personaUpdate','personaGuidance','personaSummary'] as const
type ModelView = Awaited<ReturnType<ConsoleRemote['modelSettings']>>
type Guard = (action: () => void) => void
type Preset = ModelView['apiChannels'][number]['reasoningPresets'][string]['presets'][number]

class ManagementError extends Error {
  constructor(code: string, readonly references: string[] = []) { super(code) }
}
/** Send same-origin JSON; protected controller code is never bundled into this client.
 * @param path - Local management route.
 * @param body - Optional explicit mutation.
 * @param signal - Component-owned read cancellation.
 * @returns The typed response, or a structured operation failure.
 */
export async function managementRequest<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', ...(signal ? { signal } : {}),
    ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  const value = await response.json() as T & { error?: string; references?: string[] }
  if (!response.ok) throw new ManagementError(value.error ?? 'FAILED', value.references ?? [])
  return value
}
/** Standard centered loading indicator for management pages. */
export function ManagementLoading() { return <div className="settings-loading"><StateDot state="ongoing" /></div> }

function PresetEditor({ channel, model, dirty, save }: {
  channel: ModelView['apiChannels'][number]
  model: string
  dirty: (id: string, value: boolean) => void
  save: (path: string, body: unknown) => Promise<void>
}) {
  const group = channel.reasoningPresets[model] ?? { revision: 0, presets: [] }
  const [draft, setDraft] = useState(group.presets), [busy, setBusy] = useState(false)
  const changed = JSON.stringify(draft) !== JSON.stringify(group.presets), id = `presets:${channel.id}:${model}`
  useEffect(() => { dirty(id, changed); return () => { dirty(id, false) } }, [changed])
  return <form className="model-presets" onSubmit={(event) => {
    event.preventDefault(); setBusy(true)
    void save('/api/model-presets', { channelId: channel.id, model, revision: group.revision, presets: draft })
      .catch((failure: unknown) => {
        if (failure instanceof ManagementError && failure.message === 'PRESET_IN_USE') {
          setDraft(previous => [...previous, ...group.presets.filter(preset => !previous.some(item => item.id === preset.id))])
        }
      }).finally(() => { setBusy(false) })
  }}><h3>{channel.name} · {model}</h3>
    {draft.map((preset, index) => <div className="settings-grid" key={preset.id}>
      <label>{s.presetName}<Input required maxLength={100} value={preset.name} onChange={(e) => {
        setDraft(draft.map((item, i) => i === index ? { ...item, name: e.target.value } : item))
      }} /></label>
      <label>{s.presetValue}<Input required maxLength={256} value={preset.value} onChange={(e) => {
        setDraft(draft.map((item, i) => i === index ? { ...item, value: e.target.value } : item))
      }} /></label>
      <Button disabled={busy} onClick={() => { setDraft(draft.filter(item => item.id !== preset.id)) }}>{s.remove}</Button>
    </div>)}
    <div className="adapter-actions"><Button disabled={busy || draft.length >= 64} onClick={() => { setDraft([...draft, { id: randomUUID() as Preset['id'], name: '', value: '' }]) }}>{s.add}</Button>
      <Button type="submit" variant="primary" disabled={busy || !changed}>{t.save}</Button></div>
  </form>
}

/** Edit function assignments and provider-local presets with retained drafts.
 * @param props - App-owned toast host and navigation-guard registration.
 * @returns The dashboard model management page.
 */
export function ModelsPanel({ report, guard }: { report: (text: string) => void; guard: (value: Guard | null) => void }) {
  const [view, setView] = useState<ModelView | null>(null), [draft, setDraft] = useState<ModelView['value'] | null>(null)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [sections, setSections] = useState<Record<string, boolean>>({})
  const [confirm, setConfirm] = useState(false), [generation, setGeneration] = useState(0)
  const pending = useRef<(() => void) | null>(null)
  const dirty = !!view && !!draft && JSON.stringify(view.value) !== JSON.stringify(draft)
  const otherDirty = Object.values(sections).some(Boolean), changed = dirty || otherDirty
  const markDirty = useCallback((id: string, value: boolean) => {
    setSections(previous => previous[id] === value ? previous : { ...previous, [id]: value })
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void managementRequest<ModelView>('/api/model-settings', undefined, controller.signal).then((value) => { setView(value); setDraft(value.value) })
      .catch(() => { if (!controller.signal.aborted) setError(t.failure) })
    return () => { controller.abort() }
  }, [])
  useEffect(() => {
    guard((action) => { if (!changed) action(); else { pending.current = action; setConfirm(true) } })
    const unload = (event: BeforeUnloadEvent) => { if (changed) event.preventDefault() }
    window.addEventListener('beforeunload', unload)
    return () => { guard(null); window.removeEventListener('beforeunload', unload) }
  }, [changed])
  const failure = (error: unknown) => {
    const text = error instanceof ManagementError && error.message === 'SETTINGS_CONFLICT' ? s.conflict
      : error instanceof ManagementError && error.message === 'INFERENCE_PRESET_MISSING' ? s.presetMissing
        : error instanceof ManagementError && error.message === 'PRESET_IN_USE'
          ? `${s.inUse}: ${error.references.map(key => functions.includes(key as typeof functions[number])
            ? s[key as typeof functions[number]] : key).join(', ')}` : t.failure
    setError(text); report(text)
  }
  async function action(path: string, body: unknown) {
    try { await managementRequest(path, body); const next = await managementRequest<ModelView>('/api/model-settings'); setView(next); setError(''); return next }
    catch (error) { failure(error); throw error }
  }
  function proceed() { setConfirm(false); const next = pending.current; pending.current = null; next?.() }
  async function save(continueAfter = false) {
    if (!view || !draft || busy) return
    setBusy(true)
    try { const next = await action('/api/model-settings', { revision: view.revision, value: draft }); setDraft(next.value); report(t.saved); if (continueAfter) proceed() }
    catch { /* Keep the draft and the pending navigation until the save succeeds. */ } finally { setBusy(false) }
  }
  if (!view || !draft) return <section className="adapter-page management-page">{error ? <div role="alert">{error}<Button onClick={() => { window.location.reload() }}>{s.reload}</Button></div> : <ManagementLoading />}</section>
  return <section className="adapter-page management-page"><div className="settings-centered">
    <header className="adapter-heading"><h1>{s.models}</h1><Button variant="primary" disabled={!dirty || busy} onClick={() => { void save() }}>{t.save}</Button></header>
    {error && <div className="settings-error" role="alert">{error}</div>}
    <section className="model-functions"><h2>{s.agent}</h2>
      {functions.map((key) => {
        const choice = draft.chatInference[key], effective = choice.model ?? draft.chatInference.chat.model
        const model = view.projectModels.find(item => item.id === effective)
        const presets = view.apiChannels.find(item => item.id === model?.channelId)?.reasoningPresets[model?.model ?? '']?.presets ?? []
        const update = (next: typeof choice) => { setDraft({ ...draft, chatInference: { ...draft.chatInference, [key]: next } }) }
        const selection = choice.reasoning.mode === 'preset' ? choice.reasoning.id : choice.reasoning.mode
        return <fieldset className="model-function" key={key} disabled={busy}><legend>{s[key]}</legend><div className="settings-grid">
          <label>{t.model}<select value={choice.model ?? ''} onChange={(e) => { update({ ...choice, model: e.target.value || null }) }}>
            {key !== 'chat' && <option value="">{s.follow}</option>}
            {choice.model && !view.projectModels.some(item => item.id === choice.model)
              && <option value={choice.model}>{choice.model} · {t.missing}</option>}
            {view.projectModels.map(item => <option key={item.id} value={item.id}>{item.channelName} · {item.model}{item.listed === false ? ` · ${t.missing}` : ''}</option>)}
          </select></label>
          <label>{s.depth}<select value={selection} onChange={(e) => {
            const value = e.target.value, preset = presets.find(item => item.id === value)
            update({ ...choice, reasoning: preset ? { mode: 'preset', id: preset.id } : value === 'custom' ? { mode: 'custom', value: '' } : { mode: 'default' } })
          }}><option value="default">{s.default}</option>{presets.map(item => <option value={item.id} key={item.id}>{item.name} · {item.value}</option>)}
            {choice.reasoning.mode === 'preset' && !presets.some(item => choice.reasoning.mode === 'preset' && item.id === choice.reasoning.id) && <option value={choice.reasoning.id}>{s.presetMissing}</option>}
            <option value="custom">{s.custom}</option></select></label>
          {choice.reasoning.mode === 'custom' && <label>{s.presetValue}<Input required maxLength={256} value={choice.reasoning.value} onChange={(e) => { update({ ...choice, reasoning: { mode: 'custom', value: e.target.value } }) }} /></label>}
        </div></fieldset>
      })}
      <p>{t.chatBudgetFixed}</p>
      <p className="secondary">{view.chatStatus.channel} · {view.chatStatus.model}</p>
    </section>
    <div key={generation}><ApiPanel channels={view.apiChannels} t={t} action={async (path, body) => {
      await action(path, body)
    }} dirty={markDirty} report={report} />
    <section><h2>{s.presets}</h2>{view.apiChannels.flatMap(channel => channel.selectedModels.map(model =>
      <PresetEditor key={`${channel.id}:${model}:${channel.reasoningPresets[model]?.revision ?? 0}`} channel={channel} model={model} dirty={markDirty}
        save={async (path, body) => { await action(path, body); report(t.saved) }} />))}</section></div>
  </div>
  {confirm && <Modal open title={s.unsaved} closeLabel={s.stay} onClose={() => { setConfirm(false); pending.current = null }}><p>{s.unsavedHelp}</p><div className="adapter-actions">
    {!otherDirty && <Button disabled={busy} onClick={() => { void save(true) }}>{s.saveContinue}</Button>}
    <Button onClick={() => { setDraft(view.value); setSections({}); setGeneration(value => value + 1); proceed() }}>{s.discard}</Button>
    <Button onClick={() => { setConfirm(false); pending.current = null }}>{s.stay}</Button></div></Modal>}
  </section>
}

/** Reuse indexed usage reports and on-demand request downloads in the dashboard. */
export function UsagePage() {
  const [value, setValue] = useState<{ usage: UsageReport; models: ModelView['projectModels'] } | null>(null), [error, setError] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const day = new Date(); day.setHours(0, 0, 0, 0)
    void Promise.all([managementRequest<UsageReport>(`/api/usage?from=${day.getTime()}`, undefined, controller.signal), managementRequest<ModelView>('/api/model-settings', undefined, controller.signal)])
      .then(([usage, models]) => { setValue({ usage, models: models.projectModels }); setError(false) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => { controller.abort() }
  }, [refresh])
  return <section className="adapter-page management-page"><header className="adapter-heading"><h1>{s.usage}</h1><Button onClick={() => { setRefresh(value => value + 1) }}>{t.refresh}</Button></header>
    {error && <div role="alert">{t.failure}</div>}{value ? <><UsageMonitor initial={value.usage} models={value.models} t={t} /><RequestLog t={t} /></> : !error && <ManagementLoading />}</section>
}
