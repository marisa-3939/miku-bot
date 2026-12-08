import { PluginsPanel, type PluginView } from './plugins.tsx'
import { pluginsZh, pluginsEn } from './plugin-locales.ts'
import { ModelsPanel, UsagePage, managementText } from './management.tsx'
import { HistoryPage } from './history.tsx'
import { Tooltip } from '../shared/ui-primitives/Tooltip.tsx'
import { IconClockOutlineRegular } from '../shared/ui-primitives/icons/index.tsx'
/** Internal companion view uses independent frame, theme, message, composer and settings presentation. */
import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { randomUUID } from '../shared/crypto/index.ts'
import { FrameSurface } from '../shared/ui-layout/client/FrameSurface.tsx'
import { SIDEBAR_AUTO_COLLAPSE } from '../shared/ui-layout/client/columns.ts'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { IconNewChatOutlineRegular, IconPanelLeftOutlineRegular, IconPlusOutlineMedium, IconSendOutlineRegular, IconLightOutlineRegular, IconDarkOutlineRegular } from '../shared/ui-primitives/icons/index.tsx'
import { MikuLogo } from '../shared/ui-primitives/MikuLogo.tsx'
import { ConversationMessageView } from './conversation-messages.tsx'
import { AdapterPanel, type AdapterView } from './adapters.tsx'
import { OverviewPanel, MemoryPanel } from './memory.tsx'
import { memoryZh, memoryEn } from './memory-locales.ts'
import { IconDatabaseOutlineRegular } from '../shared/ui-primitives/icons/index.tsx'
import { Toast } from '../shared/ui-primitives/Toast.tsx'
import { IconPluginOutlineRegular } from '../shared/ui-primitives/icons/index.tsx'
import { ToolsPanel } from './tools.tsx'
import { toolsZh, toolsEn } from './locales/tools.ts'
import { ChatSettingsPanel } from './settings.tsx'
import { LayerMonitorPage } from './layer-monitor.tsx'
import { layerMonitorZh, layerMonitorEn } from './layer-monitor-locales.ts'
import { settingsZh, settingsEn } from './locales/settings.ts'
import { IconSettingsOutlineRegular } from '../shared/ui-primitives/icons/index.tsx'
import { zh, en } from './locales.ts'
import type { Companion, CompanionHistory } from '../../src/companion.ts'
import type { ConversationMessage } from '../../src/store.ts'
import frame from '../shared/ui-layout/client/AppFrame.module.css'
import sidebar from '../shared/ui-sidebar/client/SidebarRoot.module.css'
import conversation from '../shared/ui-conversation/client/skeleton/ConversationRoot.module.css'
import composer from '../shared/ui-conversation/client/skeleton/InputBar.module.css'
import '../shared/ui-theme/styles/base.css'
import '../shared/ui-theme/styles/design-platform.css'
import './style.css'

const t = navigator.language.startsWith('zh') ? zh : en
const tt = navigator.language.startsWith('zh') ? toolsZh : toolsEn
const pt = navigator.language.startsWith('zh') ? pluginsZh : pluginsEn
const mt = navigator.language.startsWith('zh') ? memoryZh : memoryEn
type Status = ReturnType<Companion['status']>
type Upload = { id: string; name: string; mime: string; bytes: number }
async function api<T>(path: string, input?: unknown): Promise<T> {
  const response = await fetch(path, input === undefined ? { credentials: 'same-origin' } : {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  })
  if (!response.ok) {
    const value = await response.json() as { error?: string }
    throw new Error(value.error ?? String(response.status))
  }
  return response.json() as Promise<T>
}
/** Render a fixed durable conversation; the controller owns its execution. */
function ChatPage({ selected, gone }: { selected: DebugConversation | null; gone: () => void }) {
  const readOnly = selected?.adapter === 'qq'
  const base = selected ? `/api/adapters/${selected.adapter ?? 'internal'}/conversations/${encodeURIComponent(selected.id)}` : '/api/companion'
  const request = <T,>(path: string, input?: unknown) => api<T>(`${base}/${path}`, input)
  const [status, setStatus] = useState<Status | null>(null), [messages, setMessages] = useState<ConversationMessage[]>([])
  const [before, setBefore] = useState<number | null>(null), [text, setText] = useState(''), [uploads, setUploads] = useState<Upload[]>([])
  const [recalled, setRecalled] = useState<string[]>([])
  const [error, setError] = useState(''), [connected, setConnected] = useState(false), [sending, setSending] = useState(false), [uploading, setUploading] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null), fileInput = useRef<HTMLInputElement>(null), scroller = useRef<HTMLDivElement>(null)
  const submission = useRef<{ key: string; requestId: string } | null>(null), epoch = useRef<number | null>(null)
  useEffect(() => {
    let stopped = false, pending = false, again = false
    const refresh = async () => {
      if (pending) { again = true; return }
      pending = true
      try {
        do {
          again = false
          const [latest, history] = await Promise.all([request<Status>('status'), request<CompanionHistory>('history')])
          if (stopped) return
          if (latest.epoch !== history.epoch) { again = true; continue }
          setRecalled(history.recalledMessages ?? [])
          const clear = epoch.current !== latest.epoch
          epoch.current = latest.epoch
          const element = scroller.current
          const nearBottom = !element || element.scrollHeight - element.scrollTop - element.clientHeight < 120
          const ids = new Set(history.messages.map(message => message.id))
          setMessages(old => clear ? history.messages : [...old.filter(message => !ids.has(message.id)), ...history.messages])
          setBefore(old => clear ? history.before : old)
          setStatus(latest)
          if (nearBottom || clear) requestAnimationFrame(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }) })
        } while (again)
      } catch (failure) {
        if (!stopped && selected && failure instanceof Error && ['CONVERSATION_GONE','CONVERSATION_DELETING'].includes(failure.message)) gone()
        else if (!stopped) setError(t.failure)
      } finally { pending = false }
    }
    const events = new EventSource(`${base}/events`)
    events.onopen = () => { setConnected(true); void refresh() }
    events.onerror = () => { setConnected(false) }
    events.addEventListener('change', () => { void refresh() })
    events.addEventListener('status', () => { void refresh() })
    events.addEventListener('failure', () => { void refresh() })
    void refresh()
    return () => { stopped = true; events.close() }
  }, [])
  async function send() {
    if (sending || !text.trim() && !uploads.length) return
    const body = { text, attachments: uploads.map(item => item.id) }, key = JSON.stringify(body)
    if (submission.current?.key !== key) submission.current = { key, requestId: randomUUID() }
    setSending(true); setError('')
    try {
      await request('send', { ...body, requestId: submission.current.requestId })
      setText(''); setUploads([]); submission.current = null; input.current?.focus()
    } catch { setError(t.failure) } finally { setSending(false) }
  }
  async function attach(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''; setUploading(true); setError('')
    try {
      for (const file of files) {
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => {
            if (typeof reader.result === 'string') resolve(reader.result.split(',')[1] ?? '')
            else reject(new Error(t.attachmentFailed))
          }
          reader.onerror = reject; reader.readAsDataURL(file)
        })
        const item = await request<Upload>('upload', { name: file.name, mime: file.type || 'application/octet-stream', base64 })
        setUploads(previous => [...previous, item])
      }
    } catch { setError(t.attachmentFailed) } finally { setUploading(false) }
  }
  async function earlier() {
    if (before === null) return
    try {
      const history = await request<CompanionHistory>(`history?before=${before}`), height = scroller.current?.scrollHeight ?? 0
      if (history.epoch !== epoch.current) return
      setMessages(previous => [...history.messages, ...previous]); setBefore(history.before)
      requestAnimationFrame(() => { if (scroller.current) scroller.current.scrollTop += scroller.current.scrollHeight - height })
    } catch { setError(t.failure) }
  }
  const work = status?.work[0], retry = status?.jobs.find(job => job.state === 'waiting')
  return <section className={conversation.root}>
    <header className={`${conversation.header} companion-header`}><div><span>{selected?.name ?? t.title}</span><small>{readOnly ? mt.qqReadOnly : selected ? t.debugSession : t.paused}</small></div>
      <span className="companion-connection" role="status">{connected ? status?.model ?? t.connecting : t.disconnected}</span></header>
    <div className="companion-scroll" ref={scroller}><div className="companion-transcript">
      {before !== null && <Button variant="ghost" onClick={() => void earlier()}>{t.more}</Button>}
      {!status && <div className="companion-empty" role="status">{t.loading}</div>}
      {status && !messages.length && <div className="companion-empty">{t.empty}</div>}
      {messages.map(message => <ConversationMessageView key={message.id} message={message} base={base}
        recalled={recalled.includes(message.id)} />)}
    </div></div>
    <div className={`${composer.root} companion-composer`}>
      <div className="companion-state" role="status">{!status?.enabled ? t.disabled : retry ? `${t.waiting} · ${String(retry.retries)}` : status.busy ? t.generating : work?.state === 'failed' || work?.state === 'unknown' || work?.state === 'interrupted' ? t.failed : work?.state === 'cancelled' ? t.cancelled : ''}</div>
      {!readOnly && <div className={composer.card}>
        {error && <div className={composer.notice} role="alert">{error}</div>}
        {!!uploads.length && <div className="companion-uploads">{uploads.map(item => <Button key={item.id} variant="ghost" aria-label={`${t.remove}: ${item.name}`} onClick={() =>{  setUploads(old => old.filter(value => value.id !== item.id)) }}>{item.name} ×</Button>)}</div>}
        <textarea ref={input} className={`${composer.input} companion-draft`} value={text} placeholder={t.placeholder} aria-label={t.placeholder}
          disabled={sending} rows={2} onChange={(event) =>{  setText(event.target.value) }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() } }} />
        <div className={composer.row}><div className={composer.tools}>
          <button type="button" className={composer.add} title={t.attach} aria-label={t.attach} disabled={uploading} onClick={() => fileInput.current?.click()}><IconPlusOutlineMedium size={16} /></button>
          <input ref={fileInput} type="file" hidden multiple accept="image/png,image/jpeg,image/webp,image/gif,.txt,.md,.csv,.tsv,.json,.pdf,.docx,.xlsx" onChange={event => void attach(event)} />
        </div><div className={composer.trailing}>
          {status?.busy && <Button variant="ghost" onClick={() => { void request('cancel', {}).catch(() =>{  setError(t.failure) }) }}>{t.stop}</Button>}
          <span className="companion-model">{status?.model}</span>
          <button type="button" className={composer.primary} aria-label={t.send} disabled={sending || uploading || !status?.enabled || !text.trim() && !uploads.length} onClick={() => void send()}><IconSendOutlineRegular size={18} /></button>
        </div></div>
      </div>}
    </div>
  </section>
}
/** One transient sidebar child selects a persistent isolated debug conversation. */
export interface DebugConversation { id: string; name: string; adapter?: string }
type Page = 'chat' | 'adapters' | 'overview' | 'memory' | 'tools' | 'plugins' | 'settings' | 'models' | 'usage' | 'history' | 'layer-monitor'
const pageHash = (page: Page) => page === 'chat' ? '' : page === 'settings' ? '#chat-settings' : `#${page}`
const hashPage = (): Page => { const value = window.location.hash.slice(1); return value === 'chat-settings' ? 'settings' : ['adapters','overview','memory','tools','plugins','models','usage','history','layer-monitor'].includes(value) ? value as Page : 'chat' }
/** Compose the permanent main entry, adapter management and temporary debug navigation. */
export function CompanionDashboard() {
  const [page, setPage] = useState<Page>(hashPage)
  const currentPage = useRef(page)
  const navigationGuard = useRef<((action: () => void) => void) | null>(null)
  const st = navigator.language.startsWith('zh') ? settingsZh : settingsEn
  const lt = navigator.language.startsWith('zh') ? layerMonitorZh : layerMonitorEn
  const [adapterView, setAdapterView] = useState<AdapterView>('list')
  const [pluginView,setPluginView] = useState<PluginView>(null)
  const [selected, setSelected] = useState<DebugConversation | null>(null)
  const [collapsed, setCollapsed] = useState(window.innerWidth < SIDEBAR_AUTO_COLLAPSE)
  const [dark, setDark] = useState(document.body.hasAttribute('data-ds-dark-theme') || window.matchMedia('(prefers-color-scheme: dark)').matches)
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null)
  useEffect(() => {
    const resize = () => { if (window.innerWidth < SIDEBAR_AUTO_COLLAPSE) setCollapsed(true) }
    window.addEventListener('resize', resize)
    return () => { window.removeEventListener('resize', resize) }
  }, [])
  useEffect(() => {
    document.body.toggleAttribute('data-ds-dark-theme', dark)
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  }, [dark])
  const navigate = (next: Page, traversal = false) => {
    const action = () => { setSelected(null); setAdapterView('list'); setPluginView(null); setPage(next); currentPage.current = next
      window.history[traversal ? 'replaceState' : 'pushState'](null, '', `${window.location.pathname}${pageHash(next)}`) }
    if (navigationGuard.current) navigationGuard.current(action); else action()
  }
  useEffect(() => {
    const changed = () => { const next = hashPage(); window.history.replaceState(null, '', `${window.location.pathname}${pageHash(currentPage.current)}`); navigate(next, true) }
    window.addEventListener('hashchange', changed)
    return () => { window.removeEventListener('hashchange', changed) }
  }, [])
  const open = (value: DebugConversation) => { setSelected(value); setPage('chat') }
  const gone = () => { setSelected(null); setNotice({ id: Date.now(), text: t.deletedElsewhere }) }
  const report = (text: string) => { setNotice({ id: Date.now(), text }) }
  return <FrameSurface className="companion-frame" style={{ gridTemplateColumns: `${collapsed ? 56 : 280}px minmax(0,1fr)` }}>
    <div className={frame.sidebarCol}><aside className={`${sidebar.root} ${collapsed ? sidebar.collapsed : ''}`}>
      <div className="companion-brand"><Button variant="ghost" className={sidebar.iconButton} aria-label={t.workspace} onClick={() => { setCollapsed(value => !value) }}>{collapsed ? <MikuLogo size={24} /> : <IconPanelLeftOutlineRegular size={18} />}</Button>{!collapsed && <span>{t.title}</span>}</div>
      <nav className="companion-navigation">
        <Button className={collapsed ? sidebar.iconButton : undefined} variant={page === 'overview' ? 'outline' : 'ghost'} aria-label={mt.overview} onClick={() => { navigate('overview') }}><IconPanelLeftOutlineRegular size={18} />{!collapsed && mt.overview}</Button>
        <Button className={collapsed ? sidebar.iconButton : undefined} variant={page === 'chat' && !selected ? 'outline' : 'ghost'} aria-label={t.chat} onClick={() => { navigate('chat') }}><IconNewChatOutlineRegular size={18} />{!collapsed && t.chat}</Button>
        {selected && <Button className="companion-debug-entry" variant="outline" aria-label={selected.name} title={selected.name}>{collapsed ? <IconNewChatOutlineRegular size={18} /> : selected.name}</Button>}
        <Button className={collapsed ? sidebar.iconButton : undefined} variant={page === 'adapters' ? 'outline' : 'ghost'} aria-label={t.adapters} onClick={() => { navigate('adapters') }}><IconPluginOutlineRegular size={18} />{!collapsed && t.adapters}</Button>
        <Button className={collapsed ? sidebar.iconButton : undefined} variant={page === 'plugins' ? 'outline' : 'ghost'} aria-label={pt.title} onClick={() => { navigate('plugins') }}><IconPluginOutlineRegular size={18} />{!collapsed && pt.title}</Button>
        <Button className={collapsed ? sidebar.iconButton : undefined} variant={page === 'tools' ? 'outline' : 'ghost'} aria-label={tt.title} onClick={() => { navigate('tools') }}><IconPluginOutlineRegular size={18} />{!collapsed && tt.title}</Button>
        <Button className={collapsed ? sidebar.iconButton : undefined} variant={page === 'memory' ? 'outline' : 'ghost'} aria-label={mt.memory} onClick={() => { navigate('memory') }}><IconDatabaseOutlineRegular size={18} />{!collapsed && mt.memory}</Button>
        {(['usage','history','models'] as const).map(value => <Tooltip key={value} label={collapsed ? managementText[value] : ''} portal><Button className={collapsed ? sidebar.iconButton : undefined} variant={page === value ? 'outline' : 'ghost'} aria-label={managementText[value]} onClick={() => { navigate(value) }}>{value === 'history' ? <IconClockOutlineRegular size={18} /> : value === 'usage' ? <IconDatabaseOutlineRegular size={18} /> : <IconSettingsOutlineRegular size={18} />}{!collapsed && managementText[value]}</Button></Tooltip>)}
        <Button className={collapsed ? sidebar.iconButton : undefined} variant={page === 'settings' ? 'outline' : 'ghost'} aria-label={st.title} onClick={() => { navigate('settings') }}><IconSettingsOutlineRegular size={18} />{!collapsed && st.title}</Button>
        <Tooltip label={collapsed ? lt.title : ''} portal><Button className={collapsed ? sidebar.iconButton : undefined} variant={page === 'layer-monitor' ? 'outline' : 'ghost'} aria-label={lt.title} onClick={() => { navigate('layer-monitor') }}><IconPanelLeftOutlineRegular size={18} />{!collapsed && lt.title}</Button></Tooltip>
      </nav>
      <div className="companion-sidebar-bottom">
        <Button className={collapsed ? sidebar.iconButton : undefined} variant="ghost" aria-label={t.appearance} onClick={() => { setDark(value => !value) }}>{collapsed ? dark ? <IconLightOutlineRegular size={18} /> : <IconDarkOutlineRegular size={18} /> : dark ? t.light : t.dark}</Button></div>
    </aside></div>
    <main className={frame.centerCol}>{page === 'plugins' ? <PluginsPanel report={report} guard={value=>{navigationGuard.current=value}} view={pluginView} changeView={setPluginView} /> : page === 'layer-monitor' ? <LayerMonitorPage /> : page === 'models' ? <ModelsPanel report={report} guard={(value) => { navigationGuard.current = value }} /> : page === 'usage' ? <UsagePage /> : page === 'history' ? <HistoryPage report={report} /> : page === 'tools' ? <ToolsPanel report={report} /> : page === 'settings' ? <ChatSettingsPanel report={report} guard={(value) => { navigationGuard.current = value }} /> : page === 'overview' ? <OverviewPanel report={report} /> : page === 'memory' ? <MemoryPanel report={report} /> : page === 'adapters' ? <AdapterPanel key={adapterView} view={adapterView} configure={setAdapterView} back={() => { navigate('adapters') }} open={open} report={report} /> : <ChatPage key={selected?.id ?? 'main'} selected={selected} gone={gone} />}</main>
    {notice && <Toast key={notice.id} text={notice.text} onDone={() => { setNotice(null) }} />}
  </FrameSurface>
}
const root = document.getElementById('root')
if (root) createRoot(root).render(<CompanionDashboard />)
