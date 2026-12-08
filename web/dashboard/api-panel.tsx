import { Checkbox } from '../forms/Checkbox.tsx'
/** API management shows directory opt-ins without returning saved credentials to the browser. */
import { useEffect, useState, type ReactElement } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { randomUUID } from '../shared/crypto/index.ts'
import type { ApiChannelView } from '../../src/api-channels.ts'
import type { zh } from './management-locales.ts'

type Labels = Record<keyof typeof zh, string>
type Dirty = (id: string, value: boolean) => void
type Action = (path: string, value: unknown) => Promise<void>

function Editor({ channel, t, busy, action, dirty }: { channel?: ApiChannelView; t: Labels; busy: boolean; action: Action; dirty: Dirty }) {
  const [name, setName] = useState(channel?.name ?? '')
  const [baseURL, setBaseURL] = useState(channel?.baseURL ?? '')
  const [key, setKey] = useState('')
  const [clearKey, setClearKey] = useState(false)
  const [enabled, setEnabled] = useState(channel?.enabled ?? true)
  const [createId, setCreateId] = useState(randomUUID)
  const [confirm, setConfirm] = useState(false)
  const changed = name !== (channel?.name ?? '') || baseURL !== (channel?.baseURL ?? '') || enabled !== (channel?.enabled ?? true) || key !== '' || clearKey
  useEffect(() => { const id = `channel:${channel?.id ?? 'new'}`; dirty(id, changed); return () => { dirty(id, false) } }, [changed])
  return <form onSubmit={(event) => {
    event.preventDefault()
    void action('/api/channels/save', { ...(channel ? { id: channel.id, revision: channel.revision } : { createId }),
      name, baseURL, enabled, ...(key || clearKey || !channel ? { apiKey: clearKey ? '' : key } : {}) }).then(() => {
      setKey(''); setClearKey(false)
      if (!channel) { setName(''); setBaseURL(''); setCreateId(randomUUID()) }
    }, () => { /* The panel retains the failed operation and this form's values. */ })
  }}>
    <label>{t.apiName}<Input value={name} required maxLength={100} onChange={(event) => { setName(event.target.value) }} /></label>
    <label>{t.apiURL}<Input type="url" value={baseURL} required onChange={(event) => { setBaseURL(event.target.value) }} /></label>
    <p className="secondary">{t.apiURLHelp}</p>
    <label>{t.apiKey}<Input type="password" autoComplete="new-password" value={key} disabled={clearKey}
      placeholder={channel?.hasKey ? t.apiKeyKeep : t.apiKeyOptional} onChange={(event) => { setKey(event.target.value) }} /></label>
    {channel?.hasKey && <label className="check"><Checkbox checked={clearKey}
      onChange={(event) => { setClearKey(event.target.checked) }} />{t.apiClearKey}</label>}
    <label className="check"><Checkbox checked={enabled} onChange={(event) => { setEnabled(event.target.checked) }} />{t.apiEnabled}</label>
    <div className="sessionActions"><Button type="submit" disabled={busy} variant="primary">{t.save}</Button>
      {channel && <Button type="button" disabled={busy} onClick={() => { setConfirm(true) }}>{t.apiRemove}</Button>}</div>
    {channel && confirm && <div className="notice"><p>{t.apiRemoveHelp}</p><div className="sessionActions">
      <Button type="button" disabled={busy} onClick={() => void action('/api/channels/remove', { id: channel.id, revision: channel.revision })
        .catch(() => { /* A failed deletion leaves its channel and confirmation visible. */ })}>{t.apiConfirmRemove}</Button>
      <Button type="button" disabled={busy} onClick={() => { setConfirm(false) }}>{t.cancel}</Button></div></div>}
  </form>
}

function Models({ channel, t, busy, action, dirty }: { channel: ApiChannelView; t: Labels; busy: boolean; action: Action; dirty: Dirty }) {
  const [selected, setSelected] = useState(channel.selectedModels)
  const [search, setSearch] = useState('')
  const changed = JSON.stringify(selected) !== JSON.stringify(channel.selectedModels)
  useEffect(() => { const id = `models:${channel.id}`; dirty(id, changed); return () => { dirty(id, false) } }, [changed])
  return <div><div className="sessionActions"><Button disabled={busy} onClick={() => void action('/api/channels/refresh', { id: channel.id })
    .catch(() => { /* Directory errors remain visible with the previous model list. */ })}>{t.apiFetchModels}</Button>
  <Button disabled={busy} onClick={() => void action('/api/channels/models', { id: channel.id, revision: channel.revision, models: selected })
    .catch(() => { /* The current checkbox choices remain available for retry. */ })}>{t.apiSaveModels}</Button></div>
  <p className="secondary">{t.apiSelectionHelp}</p>
  {channel.directoryError && <p role="alert" className="notice">{t.apiDirectoryError}: {channel.directoryError}</p>}
  <p className="secondary">{channel.directoryAt === null ? t.apiNotFetched : new Date(channel.directoryAt).toLocaleString()}</p>
  <label>{t.apiSearch}<Input value={search} onChange={(event) => { setSearch(event.target.value) }} /></label>
  <div className="apiModels">{channel.knownModels.filter(model => model.toLowerCase().includes(search.toLowerCase())).map(model =>
    <label className="check" key={model}><Checkbox checked={selected.includes(model)} onChange={(event) => { setSelected(previous =>
      event.target.checked ? [...previous, model] : previous.filter(value => value !== model)) }} />{model}
    {channel.listedModels !== null && !channel.listedModels.includes(model) && <span className="secondary"> · {t.missing}</span>}
    </label>)}</div>
  </div>
}

/** Manage providers before selecting their models for independent agent roles.
 * @param props - Credential-free state, localized text and same-origin mutation callback.
 * @returns Inline management with retained drafts and explicit removal confirmation.
 */
export function ApiPanel(props: { channels: ApiChannelView[]; t: Labels; action: Action; dirty: Dirty; report: (text: string) => void }): ReactElement {
  const { channels, t } = props
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const action: Action = async (path, value) => {
    if (busy) throw new Error('Operation already pending')
    setBusy(true); setError('')
    try { await props.action(path, value); props.report(t.apiUpdated) }
    catch (failure) { setError(t.failure); props.report(t.failure); throw failure }
    finally { setBusy(false) }
  }
  return <section><h2>{t.apiManage}</h2><p className="secondary">{t.apiManageHelp}</p>
    {error && <p role="alert" className="notice">{error}</p>}
    {channels.map(channel => <article key={`${channel.id}:${channel.revision}`}><h2>{channel.name}</h2>
      <Editor channel={channel} t={t} busy={busy} action={action} dirty={props.dirty} />
      <Models key={JSON.stringify(channel.selectedModels)} channel={channel} t={t} busy={busy} action={action} dirty={props.dirty} />
    </article>)}
    <article><h2>{t.apiAdd}</h2><Editor t={t} busy={busy} action={action} dirty={props.dirty} /></article>
  </section>
}
