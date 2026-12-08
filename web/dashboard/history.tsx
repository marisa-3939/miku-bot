/** Archive browsing reads complete history separately from the current model window. */
import { useEffect, useRef, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import type { ConsoleRemote } from '../../src/console-types.ts'
import { ConversationMessageView } from './conversation-messages.tsx'
import { SessionPanel } from './session-panel.tsx'
import { managementRequest, managementText as s, ManagementLoading } from './management.tsx'
import { zh, en } from './management-locales.ts'

const t = navigator.language.startsWith('zh') ? zh : en
type List = Awaited<ReturnType<ConsoleRemote['conversations']>>
type History = Awaited<ReturnType<ConsoleRemote['history']>>
type Context = Awaited<ReturnType<ConsoleRemote['conversationContext']>>

/** Display retained archives without opening or starting their adapters.
 * @param props - App-owned toast reporter.
 * @returns Paged conversation metadata, full history and scoped context details.
 */
export function HistoryPage({ report }: { report: (text: string) => void }) {
  const lifetime = useRef<AbortController | null>(null)
  const [list, setList] = useState<List | null>(null), [offset, setOffset] = useState(0), [selected, setSelected] = useState<List['items'][number] | null>(null)
  const [tab, setTab] = useState<'history' | 'context'>('history'), [history, setHistory] = useState<History | null>(null), [context, setContext] = useState<Context | null>(null)
  const [error, setError] = useState(false), [loading, setLoading] = useState(false), [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void managementRequest<List>(`/api/conversations?offset=${offset}&limit=50`, undefined, controller.signal).then((value) => { setList(value); setError(false) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => { controller.abort() }
  }, [offset, revision])
  useEffect(() => {
    if (!selected) return
    const controller = new AbortController(), base = `/api/conversations/${encodeURIComponent(selected.id)}`
    lifetime.current = controller
    setLoading(true)
    void (tab === 'history' ? managementRequest<History>(`${base}/history`, undefined, controller.signal).then((value) => { if (!controller.signal.aborted) setHistory(value) })
      : managementRequest<Context>(`${base}/context`, undefined, controller.signal).then((value) => { if (!controller.signal.aborted) setContext(value) }))
      .then(() => { setError(false) }).catch(() => { if (!controller.signal.aborted) setError(true) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => { controller.abort() }
  }, [selected?.id, tab, revision])
  const base = selected ? `/api/conversations/${encodeURIComponent(selected.id)}` : ''
  async function earlier() {
    if (!history?.before || loading) return
    const signal = lifetime.current?.signal
    setLoading(true)
    try {
      const previous = await managementRequest<History>(`${base}/history?before=${history.before}`, undefined, signal)
      if (!signal?.aborted) setHistory({ ...previous, messages: [...previous.messages, ...history.messages] })
    } catch { if (!signal?.aborted) setError(true) } finally { if (!signal?.aborted) setLoading(false) }
  }
  return <section className="adapter-page management-page history-page"><header className="adapter-heading"><h1>{s.history}</h1><Button onClick={() => { setRevision(value => value + 1) }}>{t.refresh}</Button></header>
    {error && <div role="alert" className="settings-error">{t.failure}</div>}
    <div className="history-layout"><nav className="history-conversations" aria-label={s.name}>
      {!list && !error && <ManagementLoading />}{list?.items.map(item => <Button variant={selected?.id === item.id ? 'outline' : 'ghost'} key={item.id} onClick={() => { setSelected(item); setHistory(null); setContext(null) }}>
        <span>{item.name}<small>{item.adapter} · {item.kind === 'debug' ? s.debug : item.kind === 'archive' ? s.archive : item.kind} · {item.count}</small></span></Button>)}
      <div className="adapter-actions"><Button disabled={!offset} onClick={() => { setOffset(Math.max(0, offset - 50)) }}>{t.usagePrevious}</Button>
        <Button disabled={!list || offset + list.items.length >= list.total} onClick={() => {
          setOffset(offset + 50)
        }}>{t.usageNext}</Button></div>
    </nav><div className="history-content">{selected ? <>
      <header className="adapter-heading"><h2>{selected.name}</h2><span className="secondary">{selected.id}</span></header>
      <nav className="memory-tabs"><Button aria-pressed={tab === 'history'} onClick={() => { setTab('history') }}>{s.allHistory}</Button><Button aria-pressed={tab === 'context'} onClick={() => { setTab('context') }}>{s.context}</Button></nav>
      {loading && !(tab === 'history' ? history : context) && <ManagementLoading />}
      {tab === 'history' && history && <div className="companion-transcript history-transcript">{history.before !== null && <Button disabled={loading} onClick={() => { void earlier() }}>{t.usagePrevious}</Button>}
        {!history.messages.length && <p>{s.empty}</p>}{history.messages.map(message => <div key={message.id}><p className="secondary">{message.name} · {new Date(message.time).toLocaleString()}</p>
          <ConversationMessageView message={message} base={base} recalled={history.recalledMessages.includes(message.id)} /></div>)}</div>}
      {tab === 'context' && context && <SessionPanel conversation={selected.id} messages={context.messages} state={{ id: selected.id, count: context.messages.length, ...context }} t={t}
        refresh={async () => { setContext(await managementRequest<Context>(`${base}/context`)) }} feedback={async (messageId, text) => {
          await managementRequest('/api/feedback', { conversation: selected.id, messageId, text }); report(t.feedbackRecorded)
        }} />}
    </> : <p className="secondary">{s.empty}</p>}</div></div>
  </section>
}
