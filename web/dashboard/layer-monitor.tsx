/** A read-only flow of saved prompt groups, with fixed scene lanes and explicit conditional branches. */
import { useEffect, useRef, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { IconChevronDownOutlineRegular } from '../shared/ui-primitives/icons/index.tsx'
import { layerMonitorSchema, type LayerMonitor, type MonitorRow, type MonitorVariant } from '../../src/layer-monitor-types.ts'
import { layerMonitorZh, layerMonitorEn } from './layer-monitor-locales.ts'
import './layer-monitor.css'

const t = navigator.language.startsWith('zh') ? layerMonitorZh : layerMonitorEn

/** Fetch one validated snapshot; a failed refresh leaves the last successful snapshot readable. */
export function LayerMonitorPage() {
  const [view, setView] = useState<LayerMonitor | null>(null)
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false)
  const [opened, setOpened] = useState<Set<string>>(() => new Set())
  const pending = useRef<AbortController | null>(null)
  async function refresh() {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    try {
      const response = await fetch('/api/layer-monitor', { credentials: 'same-origin', signal: controller.signal })
      if (!response.ok) throw new Error('LAYER_MONITOR_READ_FAILED')
      const snapshot = layerMonitorSchema.parse(await response.json())
      if (controller.signal.aborted) return
      setView(snapshot); setFailed(false)
      const keys = new Set(snapshot.rows.flatMap(row => row.variants.flatMap(variant => variant.scenes.map(scene => `${row.id}:${scene}`))))
      setOpened(previous => new Set([...previous].filter(key => keys.has(key))))
    } catch { if (!controller.signal.aborted) setFailed(true) }
    finally { if (!controller.signal.aborted) setBusy(false) }
  }
  useEffect(() => { void refresh(); return () => { pending.current?.abort() } }, [])

  function toggle(row: MonitorRow, variant: MonitorVariant) {
    setOpened(previous => {
      const next = new Set(previous), keys = variant.scenes.map(scene => `${row.id}:${scene}`)
      const expanded = keys.some(key => previous.has(key))
      for (const key of keys) if (expanded) next.delete(key); else next.add(key)
      return next
    })
  }
  function jump(id: MonitorRow['id']) {
    const target = document.getElementById(`layer-monitor-${id}`)
    target?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
    target?.focus({ preventScroll: true })
  }
  function rowView(row: MonitorRow) {
    const split = row.variants.length > 1
    const edges = view!.edges.filter(edge => edge.from === row.id && edge.relation !== 'next')
    return <div key={row.id} className={`layer-flow-row${split ? ' layer-flow-split' : ''}`} id={`layer-monitor-${row.id}`} tabIndex={-1} data-group={row.id}>
      <div className="layer-flow-nodes">
        {row.variants.map(variant => {
          const expanded = variant.scenes.some(scene => opened.has(`${row.id}:${scene}`))
          const key = variant.scenes.join(':')
          return <div className="layer-flow-lane" key={key} data-scene={split ? variant.scenes[0] : 'all'}>
            <div className="layer-flow-scene">{split ? t.scenes[variant.scenes[0]!] : t.allScenes}</div>
            <details className="layer-flow-node" open={expanded} data-status={variant.status}>
              <summary aria-expanded={expanded} onClick={event => { event.preventDefault(); toggle(row, variant) }}>
                <IconChevronDownOutlineRegular size={16} />
                <span className="layer-node-title">{t.groups[row.id]}</span>
                <span className="layer-node-label">{t.layers[row.layer]}</span>
                <span className="layer-node-status">{t.statuses[variant.status]}</span>
              </summary>
              {expanded && <div className="layer-node-body">
                {!variant.entries.length && <p className="layer-monitor-secondary">{t.empty}</p>}
                {variant.entries.map((item, index) => <section key={index} className="layer-message-group">
                  <p>{t.conditions[item.condition]}</p>
                  {(item.messages.length > 0 || item.sequence) && <>
                    <h3>{t.messages}</h3>
                    <pre>{JSON.stringify(item.sequence ? { messages: item.sequence } : item.messages, null, 2)}</pre>
                  </>}
                  {item.tools && <><h3>{t.toolsField}</h3><pre>{JSON.stringify({ tools: item.tools }, null, 2)}</pre></>}
                </section>)}
              </div>}
            </details>
          </div>
        })}
      </div>
      {edges.length > 0 && <nav className="layer-flow-links" aria-label={`${t.groups[row.id]} · ${t.connections}`}>
        {edges.map(edge => <button type="button" key={`${edge.to}:${edge.relation}`} onClick={() => { jump(edge.to) }}
          className={edge.dashed ? 'layer-link-dashed' : ''}>
          <span>{t.relations[edge.relation]}</span><span aria-hidden="true"> → </span><span>{t.groups[edge.to]}</span>
        </button>)}
      </nav>}
    </div>
  }

  return <section className="adapter-page layer-monitor-page" aria-busy={busy}>
    <header className="adapter-heading layer-monitor-heading"><div><h1>{t.title}</h1><p className="layer-monitor-secondary">{t.help}</p></div>
      <Button disabled={busy} onClick={() => { void refresh() }}>{t.refresh}</Button></header>
    {view && <div className="layer-monitor-meta"><strong>{view.preset.name}</strong>
      <span>{t.revision} · {view.revision}</span><span>{t.readAt} · {new Date(view.readAt).toLocaleString()}</span></div>}
    {busy && !view && <p role="status">{t.loading}</p>}
    {failed && <p role="alert" className="layer-monitor-notice">{view ? t.stale : t.failure}</p>}
    {view && <>
      {!view.chatEnabled && <p className="layer-monitor-notice">{t.chatDisabled}</p>}
      <div className="layer-flow-scroll" tabIndex={0} role="region" aria-label={t.title}>
        <div className="layer-flow">
          {(['main', 'background', 'tools'] as const).map(branch => <section key={branch} className={`layer-flow-branch layer-flow-${branch}`} aria-label={t.branches[branch]}>
            <header><h2>{t.branches[branch]}</h2>{branch !== 'main' && <p className="layer-monitor-secondary">{branch === 'background' ? t.backgroundHelp : t.toolsHelp}</p>}</header>
            {view.rows.filter(row => row.branch === branch).map(rowView)}
          </section>)}
        </div>
      </div>
    </>}
  </section>
}
