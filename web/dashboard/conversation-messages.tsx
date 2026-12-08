/** Shared message rendering and demand-loaded read-only QQ history. */
import { useEffect, useRef, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { StateDot } from '../shared/ui-primitives/StateDot.tsx'
import { MarkdownText } from '../shared/ui-primitives/markdown/MarkdownText.tsx'
import messageStyle from '../shared/ui-chat/client/chat/MessageItem.module.css'
import type { CompanionHistory } from '../../src/companion.ts'
import type { ConversationMessage } from '../../src/store.ts'
import { zh, en } from './locales.ts'
import { memoryZh, memoryEn } from './memory-locales.ts'

const t = navigator.language.startsWith('zh') ? zh : en
const mt = navigator.language.startsWith('zh') ? memoryZh : memoryEn

/** Display retained message segments and their recall marker in every conversation view.
 * @param props - Message, scoped attachment endpoint and recall state.
 * @returns The shared chat message presentation.
 */
export function ConversationMessageView({ message, base, recalled }: { message: ConversationMessage; base: string; recalled: boolean }) {
  return <article className={message.direction === 'in' ? messageStyle.userRow : 'companion-assistant'} data-message-id={message.id}>
    <div className={message.direction === 'in' ? messageStyle.userStack : 'companion-answer'}>
      <div className={message.direction === 'in' ? messageStyle.bubble : undefined}>
        {message.segments.map((segment, index) => {
          if (segment.type === 'system') return <p key={index} role="note">{String(segment.data.text ?? '')}</p>
          if (segment.type === 'text') return <MarkdownText key={index} labels={{ code: { copyLabel: t.copy, copiedLabel: t.copied }, footnotes: t.footnotes }} text={String(segment.data.text ?? '')} />
          if (segment.type === 'reply') return <span key={index} className="companion-reference">↪</span>
          if (segment.type === 'record') return <div key={index}>{segment.data.source === 'tts' && typeof segment.data.attachmentId === 'string' && <audio controls preload="none" src={`${base}/attachment?id=${encodeURIComponent(segment.data.attachmentId)}`} aria-label={mt.voiceMessage} />}<p>{mt.voiceMessage}: {segment.data.status === 'ready' ? String(segment.data.text ?? '')
            : segment.data.status === 'empty' ? mt.emptyVoice : `${mt.transcriptionFailed} (${String(segment.data.error ?? '')})`}</p></div>
          if (segment.type === 'face') return <p key={index}>{mt.faceMessage}: {String(segment.data.name ?? segment.data.id ?? '')}</p>
          if (segment.type === 'poke') return <p key={index}>{mt.pokeMessage}: {String(segment.data.user ?? '')} → {String(segment.data.target ?? '')}</p>
          if (segment.type === 'qq_file' || segment.type === 'unsupported') return <p key={index}>{String(segment.data.text ?? segment.data.originalType ?? '')}</p>
          if (segment.type === 'image' || segment.type === 'file') {
            const id = segment.data.attachmentId, name = String(segment.data.name ?? t.document)
            if (typeof id !== 'string') return <p key={index}>{name} · {t.missing}</p>
            const url = `${base}/attachment?id=${encodeURIComponent(id)}`
            return segment.type === 'image' ? <a key={index} href={url} target="_blank" rel="noreferrer"><img className="companion-image" src={url} alt={name} /></a>
              : <a key={index} href={url} download={name}>{name}</a>
          }
          return <span key={index} className="companion-reference">[{segment.type}]</span>
        })}
        {recalled && <p className="companion-reference">{mt.recalledMessage}</p>}
      </div>

    </div>
  </article>
}

/** Keep loaded QQ history while subscribing only when its conversation is expanded.
 * @param props - Scoped conversation identity and expansion state.
 * @returns Read-only messages with independent pagination and retry controls.
 */
export function QqConversationHistory({ id, active }: { id: string; active: boolean }) {
  const base = `/api/adapters/qq/conversations/${encodeURIComponent(id)}`
  const [history, setHistory] = useState<CompanionHistory | null>(null)
  const [error, setError] = useState(false), [retry, setRetry] = useState(0), [loadingEarlier, setLoadingEarlier] = useState(false)
  const scroller = useRef<HTMLDivElement>(null), controller = useRef<AbortController | null>(null)
  const epoch = useRef<number | null>(null)
  useEffect(() => {
    if (!active) return
    const cancellation = new AbortController()
    controller.current = cancellation
    let pending = false, again = false
    const cancelled = () => cancellation.signal.aborted
    const repeat = () => again && !cancelled()
    async function refresh() {
      if (cancelled()) return
      if (pending) { again = true; return }
      pending = true
      try {
        do {
          again = false
          const response = await fetch(`${base}/history`, { credentials: 'same-origin', signal: cancellation.signal })
          if (!response.ok) throw new Error(String(response.status))
          const next = await response.json() as CompanionHistory
          if (cancelled()) return
          const clear = epoch.current !== next.epoch
          epoch.current = next.epoch
          const element = scroller.current
          const nearBottom = !element || element.scrollHeight - element.scrollTop - element.clientHeight < 120
          const ids = new Set(next.messages.map(message => message.id))
          setHistory(previous => clear || !previous ? next : { ...next, before: previous.before,
            messages: [...previous.messages.filter(message => !ids.has(message.id)), ...next.messages] })
          setError(false)
          if (nearBottom || clear) requestAnimationFrame(() => {
            if (!cancelled()) scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
          })
        } while (repeat())
      } catch (_failure) {
        // A collapsed or unmounted conversation owns cancellation; retain its last successful history.
        if (!cancelled()) setError(true)
      } finally { pending = false }
    }
    const events = new EventSource(`${base}/events`)
    events.onopen = () => { void refresh() }
    events.addEventListener('change', () => { void refresh() })
    events.addEventListener('status', () => { void refresh() })
    events.addEventListener('failure', () => { void refresh() })
    void refresh()
    return () => { cancellation.abort(); events.close() }
  }, [active, base, retry])
  async function earlier() {
    const cancellation = controller.current
    if (!cancellation) return
    const cancelled = () => cancellation.signal.aborted
    if (!active || loadingEarlier || history?.before == null || cancelled()) return
    setLoadingEarlier(true)
    try {
      const response = await fetch(`${base}/history?before=${history.before}`, { credentials: 'same-origin', signal: cancellation.signal })
      if (!response.ok) throw new Error(String(response.status))
      const next = await response.json() as CompanionHistory
      if (cancelled() || next.epoch !== epoch.current) return
      const height = scroller.current?.scrollHeight ?? 0
      setHistory((previous) => {
        if (!previous || previous.epoch !== next.epoch) return previous
        const ids = new Set(previous.messages.map(message => message.id))
        return { ...previous, before: next.before,
          messages: [...next.messages.filter(message => !ids.has(message.id)), ...previous.messages] }
      })
      setError(false)
      requestAnimationFrame(() => {
        if (!cancelled() && scroller.current) scroller.current.scrollTop += scroller.current.scrollHeight - height
      })
    } catch (_failure) {
      // Preserve loaded pages on network failure; collapsing aborts without displaying an error.
      if (!cancelled()) setError(true)
    } finally { setLoadingEarlier(false) }
  }
  return <div className="adapter-history" hidden={!active}>
    {error && <div className="adapter-history-error" role="alert">{mt.qqHistoryFailed}
      <Button variant="ghost" onClick={() => { setRetry(value => value + 1) }}>{t.retry}</Button></div>}
    <div className="companion-scroll adapter-history-scroll" ref={scroller} role="region" aria-label={mt.qqReadOnly}>
      <div className="companion-transcript">
        {!history && !error && <div className="companion-empty" role="status" aria-label={t.loading}><StateDot state="ongoing" size={24} /></div>}
        {history?.before != null && <Button variant="ghost" disabled={loadingEarlier} onClick={() => { void earlier() }}>{t.more}</Button>}
        {history && !history.messages.length && <div className="companion-empty">{mt.qqHistoryEmpty}</div>}
        {history?.messages.map(message => <ConversationMessageView key={message.id} message={message} base={base}
          recalled={history.recalledMessages?.includes(message.id) ?? false} />)}
      </div>
    </div>
  </div>
}
