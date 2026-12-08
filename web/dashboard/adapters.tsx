/** Built-in adapter management creates empty debug conversations and reports permanent deletion progress. */
import { useEffect, useId, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Modal } from '../shared/ui-primitives/Modal.tsx'
import { zh, en } from './locales.ts'
import type { DebugConversation } from './app.tsx'
import { memoryZh, memoryEn } from './memory-locales.ts'
import { QqConversationHistory } from './conversation-messages.tsx'
import { IconChevronDownOutlineRegular } from '../shared/ui-primitives/icons/index.tsx'
import { StateDot } from '../shared/ui-primitives/StateDot.tsx'

const t = navigator.language.startsWith('zh') ? zh : en
const mt = navigator.language.startsWith('zh') ? memoryZh : memoryEn
type Plugin = {
  id: string
  name: string
  version: number
  enabled: boolean
  state: string
  config: { ownerAccount?: string | null; groups?: string[]; probability?: number; reconnectMs?: number; requestTimeoutMs?: number } }
type Conversation = DebugConversation & {
  kind: string
  createdAt: number
  state: string
  busy: boolean
  deletion: { state: string; error: string | null } | null
}
async function manage<T>(path: string, method = 'GET', input?: unknown): Promise<T> {
  const response = await fetch(`/api/adapters${path}`, method === 'GET' ? { credentials: 'same-origin' } : {
    method, credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  })
  if (!response.ok) throw new Error(String(response.status))
  return response.json() as Promise<T>
}
/** Dashboard-owned adapter navigation; returning to the list discards page-local drafts. */
export type AdapterView = 'list' | 'internal' | 'qq'

function QqConversation({ row }: { row: Conversation }) {
  const [expanded, setExpanded] = useState<'unopened' | 'open' | 'closed'>('unopened')
  const contentId = useId()
  const active = expanded === 'open'
  return <article className="adapter-card adapter-qq-conversation">
    <h3><button type="button" className="adapter-conversation-toggle" aria-expanded={active} aria-controls={contentId}
      onClick={() => { setExpanded(active ? 'closed' : 'open') }}>
      <span className="adapter-conversation-name">{row.name}</span>
      <span>{row.id.split(':')[2] === 'group' ? mt.qqGroup : mt.qqPrivate}</span>
      <IconChevronDownOutlineRegular className={active ? 'adapter-chevron-open' : undefined} size={18} />
    </button></h3>
    <div id={contentId} hidden={!active}>
      {expanded !== 'unopened' && <QqConversationHistory id={row.id} active={active} />}
    </div>
  </article>
}

/** Render the selected adapter page using the shared controls.
 * @param props - Dashboard navigation, debug-conversation opener and persistent notification host.
 * @returns Plugin cards or one adapter's configuration page.
 */
export function AdapterPanel({ view, configure, back, open, report }: { view: AdapterView
  configure: (view: AdapterView) => void
  back: () => void
  open: (conversation: DebugConversation) => void
  report: (text: string) => void }) {
  const [plugins, setPlugins] = useState<Plugin[]>([]), [rows, setRows] = useState<Conversation[]>([])
  const [creating, setCreating] = useState(false), [name, setName] = useState('')
  const [removing, setRemoving] = useState<Conversation | null>(null), [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [qq, setQq] = useState<Plugin | null>(null)
  const [groupInput, setGroupInput] = useState<string | null>(null)
  const [qqRows, setQqRows] = useState<Conversation[]>([])
  async function refresh() {
    const [nextPlugins, nextRows, nextQq] = await Promise.all([manage<Plugin[]>('/'), manage<Conversation[]>('/internal/conversations'), manage<Conversation[]>('/qq/conversations')])
    setPlugins(nextPlugins); setRows(nextRows); setQqRows(nextQq); setError('')
    if (view === 'qq') setQq(draft => draft ?? nextPlugins.find(plugin => plugin.id === 'qq') ?? null)
  }
  useEffect(() => {
    let stopped = false, querying = false
    const update = async () => {
      if (querying) return
      querying = true
      try {
        const [nextPlugins, nextRows, nextQq] = await Promise.all([manage<Plugin[]>('/'), manage<Conversation[]>('/internal/conversations'), manage<Conversation[]>('/qq/conversations')])
        if (!stopped) { setPlugins(nextPlugins); setRows(nextRows); setQqRows(nextQq); setError('')
          if (view === 'qq') setQq(draft => draft ?? nextPlugins.find(plugin => plugin.id === 'qq') ?? null) }
      } catch { if (!stopped) setError(t.adapterLoadFailed) } finally { querying = false }
    }
    void update()
    const timer = setInterval(() => { void update() }, 2000)
    return () => { stopped = true; clearInterval(timer) }
  }, [view])
  async function toggle(plugin: Plugin) {
    setPending(true)
    try {
      await manage(`/${plugin.id}/config`, 'PATCH', { enabled: !plugin.enabled })
      await refresh(); report(t.adapterUpdated)
    } catch { report(t.adapterChangeFailed) } finally { setPending(false) }
  }
  async function create() {
    setPending(true)
    try {
      await manage('/internal/conversations', 'POST', { name: name.trim() })
      setCreating(false); setName(''); await refresh(); report(t.sessionCreated)
    } catch { report(t.createFailed) } finally { setPending(false) }
  }
  async function remove(row: Conversation) {
    setPending(true)
    try {
      const path = `/internal/conversations/${encodeURIComponent(row.id)}`
      await manage(path, 'DELETE', {})
      setRemoving(null)
      await refresh()
      for (;;) {
        const progress = await manage<{ state: string }>(`${path}/deletion`)
        if (progress.state === 'completed') { await refresh(); report(t.sessionDeleted); break }
        if (progress.state === 'failed') { await refresh(); report(t.deleteFailed); break }
        await new Promise<void>((resolve) => { setTimeout(resolve, 500) })
      }
    } catch { report(t.deleteFailed) } finally { setPending(false) }
  }
  async function saveQq() {
    const current = plugins.find(plugin => plugin.id === 'qq')
    if (!qq || !current) return
    setPending(true)
    try {
      await manage('/qq/config', 'PATCH', { enabled: current.enabled, config: { ...qq.config,
        groups: (groupInput ?? qq.config.groups?.join(', ') ?? '').split(/[,，]/).map(value => value.trim()).filter(Boolean) } })
    } catch { report(mt.qqSaveFailed); setPending(false); return }
    report(mt.saved)
    try { await refresh() } catch { setError(t.adapterLoadFailed) } finally { setPending(false) }
  }
  return <section className="adapter-page">
    <header className="adapter-heading"><h1>{view === 'internal' ? t.internalAdapter : view === 'qq' ? mt.qq : t.adapters}</h1>
      {view !== 'list' && <Button variant="ghost" onClick={back}>{t.backAdapters}</Button>}
    </header>
    {error && <div role="alert">{error}<Button onClick={() => { void refresh().catch(() => { setError(t.adapterLoadFailed) }) }}>{t.retry}</Button></div>}
    {view === 'list' ? plugins.map(plugin => <article key={plugin.id} className="adapter-card">
      <div><h2>{plugin.id === 'internal' ? t.internalAdapter : plugin.name}</h2><p>{plugin.id === 'qq' ? mt.qqDescription : t.internalDescription}</p>
        <span>{plugin.enabled ? t.enabled : t.stopped} · {plugin.state === 'running' ? t.running : plugin.state === 'failed' ? t.failed : plugin.state === 'stopped' ? t.stopped : t.changing}</span></div>
      <div className="adapter-actions"><Button disabled={pending} onClick={() => { void toggle(plugin) }}>{plugin.enabled ? t.disableAdapter : t.enableAdapter}</Button>
        <Button variant="outline" onClick={() => { configure(plugin.id === 'qq' ? 'qq' : 'internal') }}>{t.configure}</Button></div>
    </article>) : view === 'internal' ? <>
      <p>{t.debugExplanation}</p>
      <Button variant="primary" disabled={pending} onClick={() => { setCreating(true) }}>{t.createDebug}</Button>
      <div className="adapter-conversations">{rows.map(row => <article key={row.id} className="adapter-card">
        <div><h2>{row.kind === 'main' ? t.mainSession : row.name}</h2><p>{row.kind === 'main' ? t.protectedMain : new Date(row.createdAt).toLocaleString()}</p>
          <span role={row.deletion?.state === 'failed' ? 'alert' : 'status'}>{row.deletion?.state === 'failed' ? t.deleteFailed : row.state !== 'active' ? t.deleting : row.busy ? t.generating : t.ready}</span></div>
        {row.kind === 'debug' && <div className="adapter-actions">
          <Button disabled={pending || row.state !== 'active'} onClick={() => { open(row) }}>{t.openSession}</Button>
          <Button disabled={pending} onClick={() => { setRemoving(row) }}>{row.state === 'active' ? t.permanentDelete : t.retryDelete}</Button>
        </div>}
      </article>)}</div>
    </> : <>
      <p>{mt.qqDescription}</p>
      {!qq && !error && <div className="companion-empty" role="status" aria-label={t.loading}><StateDot state="ongoing" size={24} /></div>}
      {qq && <form onSubmit={(event) => { event.preventDefault(); void saveQq() }}>
        <fieldset className="memory-form adapter-config-form" disabled={pending}>
          <label>{mt.qqOwner}<Input value={qq.config.ownerAccount ?? ''} onChange={(e) => { setQq({ ...qq, config: { ...qq.config, ownerAccount: e.target.value || null } }) }} /></label>
          <label>{mt.qqGroups}<Input value={groupInput ?? qq.config.groups?.join(', ') ?? ''}
            onChange={(e) => { setGroupInput(e.target.value) }} /></label>
          <div className="adapter-actions"><Button type="submit" variant="primary" disabled={pending}>{mt.save}</Button></div>
        </fieldset>
      </form>}
      <section className="adapter-conversations" aria-label={mt.qqReadOnly}>
        <h2>{mt.qqReadOnly}</h2>
        {qq && !qqRows.length && <p>{mt.qqConversationsEmpty}</p>}
        {qqRows.map(row => <QqConversation key={row.id} row={row} />)}
      </section>
    </>}
    <Modal open={creating} onClose={() => { if (!pending) setCreating(false) }} title={t.createDebug} closeLabel={t.close}
      footer={<><Button disabled={pending} onClick={() => { setCreating(false) }}>{t.cancel}</Button><Button variant="primary" disabled={pending || !name.trim()} onClick={() => { void create() }}>{t.create}</Button></>}>
      <label>{t.sessionName}
        <Input data-modal-autofocus value={name} maxLength={100} onChange={(event) => { setName(event.target.value) }} />
      </label>
    </Modal>
    <Modal open={removing !== null} onClose={() => { if (!pending) setRemoving(null) }} title={t.permanentDelete} closeLabel={t.close}
      footer={<><Button disabled={pending} onClick={() => { setRemoving(null) }}>{t.cancel}</Button><Button variant="primary" disabled={pending} onClick={() => { if (removing) void remove(removing) }}>{t.confirmDelete}</Button></>}>
      <p>{removing?.name}</p><p>{t.deleteExplanation}</p>
    </Modal>
  </section>
}
