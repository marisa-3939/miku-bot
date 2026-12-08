import type {RefreshGroupStatus} from '../../src/window-refresh.ts'
import { Checkbox } from '../forms/Checkbox.tsx'
/** Dashboard views for owned services and source-attributed episodic memory. */
import { BehaviorMonitor } from './behavior-monitor.tsx'
import { useEffect, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Modal } from '../shared/ui-primitives/Modal.tsx'
import { memoryZh, memoryEn } from './memory-locales.ts'
import { PersonMemoryPanel } from './person-memory.tsx'
import { personMemoryZh, personMemoryEn } from './person-memory-locales.ts'
import type { MemoryEvent } from '../../src/event-memory.ts'
import type { NapCatLoginState } from '../../src/managed-services.ts'
import type { eventMemoryConfigSchema } from '../../src/memory-config.ts'
import type { z } from 'zod'

const t = navigator.language.startsWith('zh') ? memoryZh : memoryEn
const taskKinds: Record<string, string> = { extract: t.extractTask, middle: t.middleTask, consolidate: t.consolidateTask,
  person: navigator.language.startsWith('zh') ? personMemoryZh.people : personMemoryEn.people }
const taskStates: Record<string, string> = {
  superseded: navigator.language.startsWith('zh') ? personMemoryZh.superseded : personMemoryEn.superseded,
  frozen:t.refreshFrozen, ready: t.readyTask, running: t.runningTask, completed: t.completedTask, archived: t.archivedTask, cancelled: t.cancelledTask,
}
const bindingStates: Record<string, string> = {
  pending: t.bindingPending, accepted: t.bindingAccepted, rejected: t.bindingRejected, revoked: t.bindingRevoked,
  unknown: t.bindingUnknown, sending: t.bindingSending, expired: t.bindingExpired,
}
/** Call only the controller's same-origin management API. */
export async function memoryRequest<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/${path}`, { credentials: 'same-origin', ...(body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }) })
  if (!response.ok) {
    const failure = await response.json() as { error?: string }
    throw new Error(failure.error ?? String(response.status))
  }
  return response.json() as Promise<T>
}
type Report = { report: (message: string) => void }
type Service = {
  id: 'napcat' | 'vectors' | 'asr' | 'laya' | 'tts' | 'imageFeatures'
  state: string
  enabled: boolean
  error: string | null
  pid: number | null
  health: {
    loginState?: NapCatLoginState
    stickerCache?: { pending?: number; running?: number; failed?: number }
    residency?: string
    waiting?: number
    cache?: { weight_cache_bytes?: number }
    state?: string
    loading?: boolean
    device?: string
    lastMilliseconds?: number
    loaded?: boolean
    queue?: number
    error?: string
    pressureObserved?: boolean
    lastUnloadReason?: string | null
  } | null
}
type Overview = {
  behavior?: { sleep: { state: string; wakeAt: number | null }; degraded: { active?: boolean } | null }
  services: Service[]
  indexPending: number
  archivedTasks: number
  onebot: { connected: boolean } | null
}

const napcatLoginLabels: Record<NapCatLoginState, string> = {
  logged_in: t.qqLoggedIn,
  login_required: t.qqLoginRequired,
  signing_in: t.qqSigningIn,
  reconnecting: t.qqReconnecting,
  offline: t.qqOffline,
}

function NapCatLoginStatus({ health }: Pick<Service, 'health'>) {
  const state = health?.loginState
  const warning = !!health?.error || state === 'login_required' || state === 'offline'
  const label = state ? napcatLoginLabels[state] : health?.error ? t.qqLoginUnavailable : t.qqLoginChecking
  return <p role={warning ? 'alert' : 'status'} className={warning ? 'napcat-login-warning' : undefined}>{label}</p>
}

/** Show lightweight health by default; output polling exists only while its panel is open. */
export function OverviewPanel({ report }: Report) {
  const [value, setValue] = useState<Overview | null>(null), [error, setError] = useState(false)
  const [output, setOutput] = useState<Service['id'] | null>(null), [lines, setLines] = useState('')
  const [pending, setPending] = useState(false), [qr, setQr] = useState<string | null>(null)
  useEffect(() => {
    let stopped = false, running = false
    const update = async () => {
      if (running) return
      running = true
      try { const next = await memoryRequest<Overview>('services'); if (!stopped) { setValue(next); setError(false) } }
      catch { if (!stopped) setError(true) } finally { running = false }
    }
    void update(); const timer = setInterval(() => { void update() }, 2000)
    return () => { stopped = true; clearInterval(timer) }
  }, [])
  useEffect(() => {
    setLines('')
    if (!output) return
    let stopped = false, running = false, cursor = 0
    const update = async () => {
      if (running) return
      running = true
      try {
        const next = await memoryRequest<{ seq: number; text: string; stream: string }[]>(`services/logs?service=${output}&after=${cursor}`)
        const last = next.at(-1)
        if (!stopped && last) {
          cursor = last.seq
          setLines(previous => (previous + next.map(line => `[${line.stream}] ${line.text}`).join('')).slice(-100000))
        }
      } catch { if (!stopped) setLines(previous => `${previous}\n${t.failed}`) } finally { running = false }
    }
    void update(); const timer = setInterval(() => { void update() }, 1000)
    return () => { stopped = true; clearInterval(timer) }
  }, [output])
  async function action(service: Service['id'], action: 'start' | 'stop' | 'restart') {
    setPending(true)
    try { await memoryRequest('services/control', { service, action }); setValue(await memoryRequest<Overview>('services')); report(t.saved) }
    catch { report(t.failed) } finally { setPending(false) }
  }
  async function login(refresh = false) {
    setPending(true)
    try { const result = await memoryRequest<{ image: string }>('services/login', { action: refresh ? 'refresh' : 'qr' }); setQr(result.image) }
    catch { report(t.failed) } finally { setPending(false) }
  }
  return <section className="adapter-page memory-page">
    <header className="adapter-heading"><h1>{t.overview}</h1></header>
    {error && <p role="alert">{t.failed}</p>}
    {!value && !error && <p role="status">{t.loading}</p>}
    {value?.behavior?.degraded?.active && <p role="alert">{t.layaDegraded}</p>}
    {value?.behavior && <p>{t.sleepState}: {value.behavior.sleep.state==='sleeping' ? t.sleeping : value.behavior.sleep.state==='temporary' ? t.temporary : t.awake} · {t.wakeAt}: {value.behavior.sleep.wakeAt ? new Date(value.behavior.sleep.wakeAt).toLocaleString() : t.unconfigured}</p>}
    {value && <><div className="memory-counts"><span>{t.pendingIndex}: {value.indexPending}</span><span>{t.archivedTasks}: {value.archivedTasks}</span>
      <span>{t.connection}: {value.onebot?.connected ? t.connected : t.disconnected}</span></div>
    {value.services.map(service => {
      const napcatRunning = service.id === 'napcat' && service.state === 'running'
      const failure = service.error || (napcatRunning ? undefined : service.health?.error)
      return <article className="adapter-card" key={service.id}>
        <div><h2>{service.id === 'imageFeatures' ? t.imageFeatures : service.id === 'tts' ? t.tts : service.id === 'laya' ? t.laya : service.id === 'napcat' ? t.qq : service.id === 'asr' ? t.asr : t.vectors}</h2><p>{service.state === 'running' ? t.running : service.state === 'stopped' ? t.stopped : service.state === 'unconfigured' ? t.unconfigured : t.serviceError}</p>
          {napcatRunning && <NapCatLoginStatus health={service.health} />}
          {service.id !== 'napcat' && <p>{service.health?.loading ? t.modelLoading : service.health?.state==='fault' ? t.serviceError : service.health?.state==='pressure' ? t.pressure : service.health?.residency === 'ram' ? t.ramCached : service.health?.loaded ? t.loaded : t.unloaded} · {t.queue}: {service.health?.queue ?? 0}</p>}
          {(service.id === 'tts'||service.id==='laya') && <p>{t.residency}: {service.health?.residency === 'gpu' ? t.gpuResident : service.health?.residency === 'ram' ? t.ramCached : service.health?.residency==='unknown'?t.serviceError:t.unloaded} · {t.waiting}: {service.health?.waiting ?? 0} · {t.weightCache}: {Math.round((service.health?.cache?.weight_cache_bytes ?? 0)/1048576)}</p>}
          {service.health?.device && <p>{t.device}: {service.health.device} · {t.latency}: {
            Math.round(service.health.lastMilliseconds ?? 0)
          }</p>}
          {service.health?.pressureObserved && <p>{t.pressure}</p>}
          {service.health?.lastUnloadReason && <p>{t.unloadReason}: {service.health.lastUnloadReason}</p>}
          {failure && <p role="alert">{failure}</p>}
          {service.id === 'imageFeatures' && <p>{t.stickerPending}: {(service.health?.stickerCache?.pending ?? 0) + (service.health?.stickerCache?.running ?? 0)}</p>}
          {service.id === 'imageFeatures' && !!service.health?.stickerCache?.failed && <p role="alert">{t.stickerFailed}: {service.health.stickerCache.failed}</p>}
          <details><summary>{t.details}</summary><pre>{JSON.stringify(service.health, null, 2)}</pre></details></div>
        <div className="adapter-actions">{(['start','stop','restart'] as const).map(command => <Button key={command} disabled={pending || service.state === 'unconfigured'} onClick={() => { void action(service.id, command) }}>{t[command]}</Button>)}
          {service.id === 'napcat' && <Button disabled={pending || service.state !== 'running'} onClick={() => { void login() }}>{t.login}</Button>}
          <Button variant="outline" onClick={() => { setOutput(service.id) }}>{t.logs}</Button></div>
      </article>
    })}</>}
    <RefreshGroups report={report} />
    <BehaviorMonitor report={report} />
    {output && <Modal open closeLabel={t.close} title={t.output} onClose={() => { setOutput(null) }}><pre className="memory-terminal" aria-live="polite">{lines}</pre><Button onClick={() => { setOutput(null) }}>{t.close}</Button></Modal>}
    {qr && <Modal open closeLabel={t.close} title={t.login} onClose={() => { setQr(null) }}><p>{t.qrHint}</p><img className="memory-qr" src={qr} alt={t.login} /><div className="adapter-actions"><Button disabled={pending} onClick={() => { void login(true) }}>{t.refreshQr}</Button><Button onClick={() => { setQr(null) }}>{t.close}</Button></div></Modal>}
  </section>
}
type Task = {
  id: string
  conversation: string
  kind: string
  state: string
  error: string | null
  created_at: number
  recovered_at: number | null
  recovered_by: string | null
}
type Account = { namespace: string; platform: string; account: string; person: string; name: string; owner: number }
type Binding = {
  id: string
  source_platform: string
  source_account: string
  target_platform: string
  target_account: string
  state: string
}
type Config = z.infer<typeof eventMemoryConfigSchema>

/** Edit an event with its captured revision; a conflict preserves the draft for inspection. */
function EventEditor({ event, close, changed, report }: { event: MemoryEvent; close: () => void; changed: () => void } & Report) {
  const [title, setTitle] = useState(event.title), [facts, setFacts] = useState(event.facts), [actualFeelings, setActualFeelings] = useState(event.actualFeelings), [reflectionFeelings, setReflectionFeelings] = useState(event.reflectionFeelings), [tags, setTags] = useState(event.tags.join(', '))
  const [detail, setDetail] = useState<{ links: unknown[]; revisions: unknown[] } | null>(null), [pending, setPending] = useState(false)
  const [withdraw, setWithdraw] = useState(false)
  const [detailError, setDetailError] = useState(false)
  useEffect(() => {
    let stopped = false
    void memoryRequest<{ links: unknown[]; revisions: unknown[] }>(`memory/event?id=${encodeURIComponent(event.id)}`)
      .then((value) => { if (!stopped) setDetail(value) })
      .catch(() => { if (!stopped) setDetailError(true) })
    return () => { stopped = true }
  }, [event.id])
  async function save(patch: Record<string, unknown>) {
    setPending(true)
    try { await memoryRequest('memory/edit', { id: event.id, revision: event.revision, patch }); changed(); close(); report(t.saved) }
    catch { report(t.failed) } finally { setPending(false) }
  }
  return <Modal open closeLabel={t.close} title={event.title} onClose={close}><div className="memory-form">
    {detailError && <p role="alert">{t.failed}</p>}
    <label>{t.title}<Input value={title} onChange={(e) => { setTitle(e.target.value) }} /></label>
    <label>{t.tags}<Input value={tags} onChange={(e) => { setTags(e.target.value) }} /></label>
    <label>{t.facts}<textarea rows={8} value={facts} onChange={(e) => { setFacts(e.target.value) }} /></label>
    <label>{t.actualFeelings}<textarea rows={4} value={actualFeelings} onChange={(e) => { setActualFeelings(e.target.value) }} /></label>
    <label>{t.reflectionFeelings}<textarea rows={4} value={reflectionFeelings} onChange={(e) => {
      setReflectionFeelings(e.target.value)
    }} /></label>
    <p>{t.heat}: {event.heat} · {event.occurredAt}</p>
    <details><summary>{t.source}</summary><pre>{JSON.stringify(event.sources, null, 2)}</pre></details>
    <details><summary>{t.links}</summary><pre>{JSON.stringify(detail?.links ?? [], null, 2)}</pre></details>
    <details><summary>{t.revisions}</summary><pre>{JSON.stringify(detail?.revisions ?? [], null, 2)}</pre></details>
    {withdraw && <p role="alert">{t.confirmWithdraw}</p>}
    <div className="adapter-actions"><Button disabled={pending} onClick={() => { void save({ title, facts, actualFeelings, reflectionFeelings, tags: tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) }) }}>{t.save}</Button>
      <Button disabled={pending} onClick={() => { void save({ status: event.status === 'frozen' ? 'active' : 'frozen', heat: event.status === 'frozen' ? 2 : 0 }) }}>{event.status === 'frozen' ? t.thaw : t.freeze}</Button>
      <Button disabled={pending} onClick={() => { if (withdraw) void save({ status: 'withdrawn' }); else setWithdraw(true) }}>{withdraw ? t.confirm : t.withdraw}</Button></div>
  </div></Modal>
}

/** Display independently scoped event libraries, archived tasks and verified account mappings. */
export function MemoryPanel({ report }: Report) {
  const [tab, setTab] = useState<'events' | 'people' | 'tasks' | 'identities' | 'settings'>('events')
  const [namespaces, setNamespaces] = useState<{ namespace: string; name: string | null }[]>([]), [namespace, setNamespace] = useState('main')
  const [events, setEvents] = useState<MemoryEvent[]>([]), [tasks, setTasks] = useState<Task[]>([])
  const [accounts, setAccounts] = useState<Account[]>([]), [bindings, setBindings] = useState<Binding[]>([])
  const [config, setConfig] = useState<Config | null>(null), [query, setQuery] = useState(''), [status, setStatus] = useState('')
  const [editing, setEditing] = useState<MemoryEvent | null>(null), [packed, setPacked] = useState<unknown>(null)
  const [error, setError] = useState(false), [pending, setPending] = useState(false), [unlink, setUnlink] = useState<Account | null>(null)
  const [generation, setGeneration] = useState(0)
  const refresh = () => { setGeneration(value => value + 1) }
  useEffect(() => {
    let stopped = false
    const suffix = `?namespace=${encodeURIComponent(namespace)}`
    const update = async () => {
      try {
        const ns = await memoryRequest<{ namespace: string; name: string | null }[]>('memory/namespaces')
        if (!stopped) setNamespaces(ns)
        if (tab === 'events') { const rows = await memoryRequest<MemoryEvent[]>(`memory/events${suffix}&status=${encodeURIComponent(status)}&query=${encodeURIComponent(query)}`); if (!stopped) setEvents(rows) }
        if (tab === 'tasks') { const rows = await memoryRequest<Task[]>(`memory/tasks${suffix}`); if (!stopped) setTasks(rows) }
        if (tab === 'identities') { const rows = await memoryRequest<{ accounts: Account[]; bindings: Binding[] }>(`identities${suffix}`); if (!stopped) { setAccounts(rows.accounts); setBindings(rows.bindings) } }
        if (tab === 'settings') {
          const value = await memoryRequest<Config>('memory/config')
          if (!stopped) { setConfig(value)  }
        }
        if (!stopped) setError(false)
      } catch { if (!stopped) setError(true) }
    }
    const timer = setTimeout(() => { void update() }, query ? 200 : 0)
    return () => { stopped = true; clearTimeout(timer) }
  }, [namespace, tab, generation, status, query])
  async function mutate(path: string, body: unknown) {
    setPending(true)
    try { await memoryRequest(path, body); report(t.saved); refresh() } catch { report(t.failed) } finally { setPending(false) }
  }
  return <section className="adapter-page memory-page"><header className="adapter-heading"><h1>{t.memory}</h1>
    <label>{t.namespace} <select value={namespace} onChange={(e) => { setNamespace(e.target.value) }}>
      <option value="main">{t.main}</option>{namespaces.filter(item => item.namespace !== 'main').map(item => <option key={item.namespace} value={item.namespace}>{t.debug} · {item.name ?? item.namespace}</option>)}</select></label></header>
  <nav className="memory-tabs">{(['events','people','tasks','identities','settings'] as const).map(item => <Button key={item} variant={tab === item ? 'outline' : 'ghost'} onClick={() => { setTab(item) }}>{item === 'people' ? (navigator.language.startsWith('zh') ? personMemoryZh.people : personMemoryEn.people) : t[item]}</Button>)}</nav>
  {tab === 'people' && <PersonMemoryPanel key={namespace} namespace={namespace} report={report} />}
  {error && <p role="alert">{t.failed}<Button onClick={refresh}>{t.retry}</Button></p>}
  {tab === 'events' && <><div className="memory-filters"><Input aria-label={t.search} placeholder={t.search} value={query} onChange={(e) => { setQuery(e.target.value) }} /><select value={status} onChange={(e) => { setStatus(e.target.value) }}><option value="">{t.all}</option>{(['active','frozen','withdrawn','merged'] as const).map(value => <option key={value} value={value}>{t[value]}</option>)}</select></div>
    {!events.length && <p>{t.empty}</p>}{events.map(event => <article className="adapter-card" key={event.id}><div><h2>{event.title}</h2><p>{event.occurredAt} · {t[event.status]} · {t.heat} {event.heat}</p><p>{t.facts}: {event.facts}</p><p>{t.actualFeelings}: {event.actualFeelings}</p><p>{t.reflectionFeelings}: {event.reflectionFeelings}</p><p>{event.tags.join(' · ')}</p><small>{event.conversation}</small></div><Button onClick={() => { setEditing(event) }}>{t.details}</Button></article>)}
    {events.length > 0 && events.length % 100 === 0 && <Button onClick={() => { void memoryRequest<MemoryEvent[]>(`memory/events?namespace=${encodeURIComponent(namespace)}&offset=${events.length}&status=${status}&query=${encodeURIComponent(query)}`).then((rows) =>{  setEvents(previous => [...previous, ...rows]) }).catch(() =>{  report(t.failed) }) }}>{t.more}</Button>}</>}
  {tab === 'tasks' && <>{tasks.map(task => <article className="adapter-card" key={task.id}><div><h2>{taskKinds[task.kind] ?? task.kind} · {taskStates[task.state] ?? task.state}</h2><p>{new Date(task.created_at).toLocaleString()} · {task.conversation}</p>{task.recovered_at ? <p>{t.recovered}: {task.recovered_by}</p> : task.error && <p role="alert">{task.error}</p>}</div><div className="adapter-actions"><Button onClick={() => { void memoryRequest(`memory/task?id=${encodeURIComponent(task.id)}`).then(setPacked).catch(() =>{  report(t.failed) }) }}>{t.taskPackage}</Button>{task.state === 'archived' && !task.recovered_at && <Button disabled={pending} onClick={() => { void mutate('memory/retry', { id: task.id }) }}>{t.retryTask}</Button>}</div></article>)}</>}
  {tab === 'identities' && <><h2>{t.accounts}</h2>{accounts.map(account => <article className="adapter-card" key={`${account.platform}:${account.account}`}><div><h2>{account.platform}: {account.account} · {account.name}</h2><p>{account.owner ? t.owner : t.person}: {account.person}</p></div>{!account.owner && <Button onClick={() => { setUnlink(account) }}>{t.unlink}</Button>}</article>)}{bindings.map(binding => <article className="adapter-card" key={binding.id}><p>{binding.source_platform}:{binding.source_account} → {binding.target_platform}:{binding.target_account} · {bindingStates[binding.state] ?? binding.state}</p>{['pending','unknown','sending'].includes(binding.state) && <Button disabled={pending} onClick={() => { void mutate('identities/revoke', { id: binding.id }) }}>{t.revoke}</Button>}</article>)}</>}
  {tab === 'settings' && config && <div className="memory-form"><label><Checkbox checked={config.enabled} onChange={(e) => { setConfig({ ...config, enabled: e.target.checked }) }} />{t.enabled}</label>
    <a href="#models">{t.extractionModel} / {t.consolidationModel}</a>
    {([{ key: 'idleMs', label: t.idleDays, factor: 86400000 }, { key: 'consolidationMs', label: t.cycleDays, factor: 86400000 }, { key: 'minimumChanges', label: t.minimumChanges, factor: 1 }, { key: 'bindingTtlMs', label: t.bindingHours, factor: 3600000 }, { key: 'batchCharacters', label: t.batchCharacters, factor: 1 }] as const).map(field => <label key={field.key}>{field.label}<Input type="number" min={1} value={config[field.key] / field.factor} onChange={(e) => { setConfig({ ...config, [field.key]: Number(e.target.value) * field.factor }) }} /></label>)}
    <Button disabled={pending} onClick={() => { void mutate('memory/config', config) }}>{t.save}</Button></div>}
  {editing && <EventEditor event={editing} close={() => { setEditing(null) }} changed={refresh} report={report} />}
  {packed !== null && <Modal open closeLabel={t.close} title={t.taskPackage} onClose={() => { setPacked(null) }}><pre className="memory-terminal">{JSON.stringify(packed, null, 2)}</pre></Modal>}
  {unlink && <Modal open closeLabel={t.close} title={t.unlink} onClose={() => { setUnlink(null) }}><p>{t.confirmUnlink}</p><Button disabled={pending} onClick={() => { void mutate('identities/unlink', { namespace: unlink.namespace, platform: unlink.platform, account: unlink.account }); setUnlink(null) }}>{t.confirm}</Button></Modal>}
  </section>
}

/** Bounded group metadata never downloads frozen prompts or original chat messages. */
export function RefreshGroups({report}:Report) {
  const [groups,setGroups]=useState<RefreshGroupStatus[]>([])
  const update=()=>memoryRequest<RefreshGroupStatus[]>('memory/refresh-groups').then(setGroups)
  useEffect(()=>{let live=true;const load=()=>{void memoryRequest<RefreshGroupStatus[]>('memory/refresh-groups').then(value=>{if(live)setGroups(value)}).catch(()=>{})};load();const timer=setInterval(load,2000);return()=>{live=false;clearInterval(timer)}},[])
  const labels:Record<string,string>={queued:t.refreshQueued,running:t.refreshRunning,ready:t.refreshReady,frozen:t.refreshFrozen,cancelled:t.refreshCancelled}
  return <section><h2>{t.refreshGroups}</h2>{groups.map(group=><article key={group.id} className="adapter-card">
    <p>{group.conversation} · {labels[group.state]??group.state} {group.applied_at!==null?`· ${t.refreshApplied}`:''}</p>
    <p>{t.refreshCompleted}: {group.completed}/{group.total} · {t.refreshPending}: {group.frozen}</p>
    {group.gaps.length>0&&<p>{t.refreshGaps}: {group.gaps.map(gap=>`${gap.from}–${gap.through}`).join(', ')}</p>}{group.error&&<p role="alert">{group.error}</p>}
    {group.state==='frozen'&&group.completed<group.total&&<Button onClick={()=>{void memoryRequest('memory/refresh-retry',{id:group.id}).then(update).catch(()=>report(t.failed))}}>{t.refreshGroupRetry}</Button>}
  </article>)}</section>
}
