import { PersonaMemorySettings } from './persona-memory.tsx'
import { Checkbox } from '../forms/Checkbox.tsx'
/** Revision-bound chat settings share shared controls and preserve unsaved administrator drafts. */
import { useEffect, useRef, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Modal } from '../shared/ui-primitives/Modal.tsx'
import { StateDot } from '../shared/ui-primitives/StateDot.tsx'
import { SecondsInput, SecondsDraft } from '../forms/SecondsInput.tsx'
import { BehaviorSettings, GlobalBehaviorSettings } from './behavior-settings.tsx'
import { ScenePresetEditor } from './preset-editor.tsx'
import type { ChatScene } from '../../src/chat-presets.ts'
import type { ConsoleRemote } from '../../src/console-types.ts'
import type { PolicyId } from '../../src/functional-prompts.ts'
import { settingsZh, settingsEn } from './locales/settings.ts'
import { PersonMemorySettings } from './person-memory.tsx'

const chinese = navigator.language.startsWith('zh'), t = chinese ? settingsZh : settingsEn
type View = Awaited<ReturnType<ConsoleRemote['chatSettings']>>
type Value = View['value']
type Guard = (action: () => void) => void

class SettingsRequestError extends Error {
  constructor(code: string, readonly issues: { path: string; variable: string | null }[] = []) { super(code) }
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, body === undefined ? { credentials: 'same-origin' } : {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const value = await response.json() as T & { error?: string; issues?: { path: string; variable: string | null }[] }
  if (!response.ok) throw new SettingsRequestError(value.error ?? 'INVALID_INPUT', value.issues)
  return value
}

/** Edit only dashboard-owned fields; a registered guard protects shell navigation.
 * @param props - Application toast host and navigation-guard registration.
 * @returns Chat behavior, preset and functional-prompt editors.
 */
export function ChatSettingsPanel({ report, guard }: { report: (text: string) => void; guard: (value: Guard | null) => void }) {
  const [saved, setSaved] = useState<View | null>(null), [draft, setDraft] = useState<Value | null>(null)
  const [tab, setTab] = useState<'behavior' | 'sceneConfig' | 'presets' | 'variableConfig' | 'prompts' | 'preview'>('behavior')
  const [seconds, setSeconds] = useState<Record<string,string>>({})
  const [invalidSeconds,setInvalidSeconds] = useState<Record<string,boolean>>({})
  const [scene, setScene] = useState<ChatScene>('owner_private')
  const [error, setError] = useState(''), [loading, setLoading] = useState(true), [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false), [preview, setPreview] = useState<Awaited<ReturnType<typeof import('../../src/prompt-preview.ts').previewChatPrompts>> | null>(null)
  const pending = useRef<(() => void) | null>(null), previewRevision = useRef(0)
  const dirty = saved !== null && draft !== null &&
    (JSON.stringify(saved.value) !== JSON.stringify(draft) || Object.keys(seconds).length > 0)
  async function load() {
    setLoading(true)
    try { const value = await request<View>('/api/chat-settings'); setSaved(value); setDraft(value.value); setSeconds({}); setInvalidSeconds({}); setError('') }
    catch { setError(t.loadFailed) } finally { setLoading(false) }
  }
  useEffect(() => { void load() }, [])
  function protect(action: () => void) {
    if (!dirty) { action(); return }
    pending.current = action; setConfirm(true)
  }
  useEffect(() => {
    guard(protect)
    const unload = (event: BeforeUnloadEvent) => { if (dirty) event.preventDefault() }
    window.addEventListener('beforeunload', unload)
    return () => { guard(null); window.removeEventListener('beforeunload', unload) }
  }, [dirty, draft, saved])
  function proceed() { const action = pending.current; pending.current = null; setConfirm(false); action?.() }
  async function save(continueAfter = false) {
    if (!draft || !saved || busy || Object.values(invalidSeconds).some(Boolean)) return
    setBusy(true); setError('')
    try {
      const current = await request<View>('/api/chat-settings', { revision: saved.revision, value: draft })
      setSaved(current); setDraft(current.value); setSeconds({}); setInvalidSeconds({}); report(t.saved)
      if (continueAfter) proceed()
    } catch (failure) {
      const text = failure instanceof Error && failure.message === 'SETTINGS_CONFLICT' ? t.conflict : failure instanceof Error && failure.message === 'INVALID_INPUT' ? t.invalid : t.failure
      const details = failure instanceof SettingsRequestError ? failure.issues.map(issue => `${issue.path}${issue.variable === null ? '' : `: {{${issue.variable}}}`}`).join(', ') : ''
      setError(details ? `${text} · ${details}` : text); report(text)
    } finally { setBusy(false) }
  }
  if (!saved || !draft) return <section className="adapter-page chat-settings-page">{loading ? <div className="settings-loading"><StateDot state="ongoing" /></div> : <div role="alert">{error}<Button onClick={() => { void load() }}>{t.retry}</Button></div>}</section>
  const update = <K extends keyof Value>(key: K, value: Value[K]) => {
    setDraft({ ...draft, [key]: value }); previewRevision.current++; setPreview(null)
  }
  const numeric = (key:'coalesceMs',label:string) => <label>{label}<SecondsInput id={key} minimum={0} value={draft[key]} change={(value)=>{ update(key,value ?? draft[key]) }} /></label>
  const grouped = <K extends 'chatContext' | 'chatDelivery' | 'chatMemory'>(key: K, labels: Record<keyof Value[K], string>) =>
    Object.entries(draft[key]).map(([field,value])=><label key={field}>{labels[field as keyof Value[K]]}{field.endsWith('Ms')
      ? <SecondsInput id={`${key}.${field}`} value={value} minimum={0} change={(next)=>{ update(key,{ ...draft[key],[field]:next }) }} />
      : <Input required type="number" min={1} value={value} onChange={(event)=>{ update(key,{ ...draft[key],[field]:event.target.valueAsNumber }) }} />}</label>)
  return <SecondsDraft.Provider value={{ values:seconds,set:(id,text,invalid)=>{setSeconds(previous=>({ ...previous,[id]:text }));setInvalidSeconds(previous=>({ ...previous,[id]:invalid }))} }}><section className="adapter-page chat-settings-page">
    <div className="settings-centered"><header className="adapter-heading"><h1>{t.title}</h1><div className="adapter-actions"><Button disabled={!dirty || busy} onClick={() => { protect(() => { setSeconds({}); setInvalidSeconds({}); setDraft(saved.value); setPreview(null) }) }}>{t.discard}</Button><Button variant="primary" disabled={!dirty || busy || Object.values(invalidSeconds).some(Boolean)} onClick={() => { void save() }}>{t.save}</Button></div></header>
      <nav className="memory-tabs settings-tabs" aria-label={t.title}>{(['behavior', 'sceneConfig', 'presets', 'variableConfig', 'prompts', 'preview'] as const).map(value => <Button key={value} className="settings-bordered" aria-pressed={tab === value} onClick={() => { setTab(value) }}>{t[value]}</Button>)}</nav>
      {error && <div role="alert" className="settings-error">{error}<Button onClick={() => { protect(() => { void load() }) }}>{t.reload}</Button></div>}
      <fieldset className="settings-fields" disabled={busy}>
        {tab !== 'behavior' && <nav className="settings-scenes" aria-label={t.scene}>{(['owner_private', 'other_private', 'group', 'social'] as const).map(value =>
          <Button key={value} className="settings-bordered" aria-pressed={scene === value} onClick={() => { setScene(value); previewRevision.current++; setPreview(null) }}>{t[value]}</Button>)}</nav>}

        {tab === 'sceneConfig' && <BehaviorSettings scene={scene} value={draft.behavior} change={(value)=>{ update('behavior',value) }} />}
        {tab === 'behavior' && <div className="memory-form"><GlobalBehaviorSettings value={draft.behavior} change={(value)=>{ update('behavior',value) }} />
          <PersonaMemorySettings value={draft.personaMemory} change={value=>{update('personaMemory',value)}} />
          <PersonMemorySettings person={draft.personMemory} quotes={draft.quoteContext} changePerson={(value) => { update('personMemory', value) }} changeQuotes={(value) => { update('quoteContext', value) }} />
          <h2>{t.general}</h2><label className="settings-check"><Checkbox checked={draft.enabled} onChange={(event) => { update('enabled', event.target.checked) }} />{t.replySwitch}</label>
          <div className="settings-grid">{numeric('coalesceMs', t.socialCoalesceMs)}{grouped('chatContext', { retainedMessages: t.retainedMessages, refreshAtMessages: t.refreshAtMessages })}</div>
          <h2>{t.delivery}</h2><div className="settings-grid">{grouped('chatDelivery', { minimumDelayMs: t.minimumDelayMs, maximumDelayMs: t.maximumDelayMs })}
            {grouped('chatMemory', { recentPacks: t.recentPacks, recentTokens: t.recentTokens, historyTokens: t.historyTokens })}
            {draft.chatRetry.offsetsMs.map((value, index) => <label key={index}>{t.retryOffsets} {index + 1}<SecondsInput id={`chatRetry.${index}`} value={value} change={(next)=>{ update('chatRetry',{ offsetsMs:draft.chatRetry.offsetsMs.map((item,i)=>i===index ? next ?? item : item) }) }} /></label>)}</div></div>}
        {(tab === 'presets' || tab === 'variableConfig') && <ScenePresetEditor value={draft.chatPresets} scene={scene} catalog={saved.catalog} t={t} chinese={chinese} busy={busy} variables={tab === 'variableConfig'}
          choose={(id) => { protect(() => {
            setDraft(previous => previous ? { ...previous, chatPresets: { ...previous.chatPresets, activeId: id } } : previous)
            previewRevision.current++; setPreview(null)
          }) }} change={(value) => { update('chatPresets', value) }} />}
        {tab === 'prompts' && <><p className="settings-help">{t.promptHelp}</p><p className="settings-help">{t.disabledFeature}</p>
          {draft.chatPresets.presets.find(item => item.id === draft.chatPresets.activeId)?.scenes[scene].activeBlocks.map(block =>
            <label key={block.id}>{t.legacyActive}: {block.name}<textarea rows={5} value={block.content} onChange={(event) => {
              update('chatPresets', { ...draft.chatPresets, presets: draft.chatPresets.presets.map(preset => preset.id === draft.chatPresets.activeId
                ? { ...preset, scenes: { ...preset.scenes, [scene]: { ...preset.scenes[scene],
                  activeBlocks: preset.scenes[scene].activeBlocks.map(item =>
                    item.id === block.id ? { ...item, content: event.target.value } : item) } } } : preset) })
            }} /></label>)}
          {saved.catalog.filter(block => block.layer !== 'static').map(block => <details key={block.id} className="settings-prompt"><summary><span>{block.title[chinese ? 'zh' : 'en']}</span><small>{block.editable ? t.editable : t.readonly}</small></summary>
            <div className="settings-prompt-body"><p>{block.purpose[chinese ? 'zh' : 'en']}</p><p>{block.group[chinese ? 'zh' : 'en']} · {t.condition}: {block.condition[chinese ? 'zh' : 'en']}</p><p>{t.location}: {t[block.layer]} · {block.location}</p>
              {block.variables.length > 0 && <p>{t.variables}: {block.variables.join(', ')}</p>}
              <textarea aria-label={block.title[chinese ? 'zh' : 'en']} rows={7} readOnly={!block.editable} value={block.editable ? draft.functionalPrompts[block.id as PolicyId] ?? block.defaultContent : block.content}
                onChange={(event) => { update('functionalPrompts', { ...draft.functionalPrompts, [block.id]: event.target.value }) }} />
              {block.editable && <Button onClick={() => { const { [block.id as PolicyId]: _removed, ...next } = draft.functionalPrompts; update('functionalPrompts', next) }}>{t.defaultPolicy}</Button>}</div>
          </details>)}</>}
        {tab === 'preview' && <div className="settings-preview-page"><p className="settings-help">{t.previewHelp}</p>
          <Button className="settings-bordered" disabled={busy} onClick={() => {
            const revision = ++previewRevision.current
            void request<NonNullable<typeof preview>>('/api/chat-settings/preview', { value: draft, scene }).then((value) => {
              if (revision === previewRevision.current) setPreview(value)
            }).catch((failure: unknown) => {
              if (revision !== previewRevision.current) return
              const details = failure instanceof SettingsRequestError ? failure.issues.map(issue => `${issue.path}${issue.variable === null ? '' : `: {{${issue.variable}}}`}`).join(', ') : ''
              setError(details ? `${t.invalid} · ${details}` : t.invalid)
            })
          }}>{t.preview}</Button>
          {preview !== null && (['static', 'memory', 'history', 'active', 'background', 'tools'] as const).map(layer => <section key={layer} className="settings-preview-section">
            <h2>{layer === 'memory' ? t.memoryLayer : layer === 'history' ? t.window : t[layer]}</h2><pre>{JSON.stringify(preview[layer], null, 2)}</pre>
          </section>)}
        </div>}
      </fieldset></div>
    {confirm && <Modal open title={t.unsaved} closeLabel={t.stay} onClose={() => { setConfirm(false); pending.current = null }}><p>{t.unsavedHelp}</p><div className="adapter-actions">
      <Button disabled={busy || Object.values(invalidSeconds).some(Boolean)}
        onClick={() => { void save(true) }}>{t.saveContinue}</Button>
      <Button disabled={busy}
        onClick={() => { setSeconds({}); setInvalidSeconds({}); setDraft(saved.value); proceed() }}>{t.discard}</Button>
      <Button onClick={() => { setConfirm(false); pending.current = null }}>{t.stay}</Button>
    </div></Modal>}
  </section></SecondsDraft.Provider>
}
