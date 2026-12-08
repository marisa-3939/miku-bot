import { personaEn,personaZh } from './persona-memory-locales.ts'
/** Scoped feedback and context controls operate only on the selected QQ conversation. */
import { ConversationMessageView } from './conversation-messages.tsx'
import { useState, type ReactElement } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import type { QQMessage } from '../../src/store.ts'
import type { zh } from './management-locales.ts'
import type { ConsoleRemote } from '../../src/console-types.ts'
import { personMemoryZh, personMemoryEn } from './person-memory-locales.ts'

const p = navigator.language.startsWith('zh') ? personMemoryZh : personMemoryEn

/** Retain visible messages and draft feedback when a controller operation fails.
 * @param props - Selected conversation, visible window, localized labels and scoped operations.
 * @returns Session controls with confirmation and observable operation results.
 */
export function SessionPanel(props: {
  conversation: string
  messages: QQMessage[]
  state?: Omit<Awaited<ReturnType<ConsoleRemote['conversationContext']>>, 'messages'> & { id: string; count: number } | undefined
  t: Record<keyof typeof zh, string>
  refresh: () => Promise<void>
  feedback: (messageId: string, text: string) => Promise<void>
}): ReactElement {
  const { conversation, messages, t, feedback, refresh } = props
  const labels: Record<string, string> = { ready: t.workReady, running: t.workRunning, waiting: t.workWaiting,
    completed: t.workCompleted, failed: t.workFailed, cancelled: t.workCancelled, superseded: t.workSuperseded,
    unknown: t.workUnknown, sent: t.workSent, pending: t.workPending, sending: t.workSending,
    reply: t.workReply, history: t.workHistory, recent: t.workRecent, memory: p.analysis }
  const [busy, setBusy] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [error, setError] = useState(''), [notice, setNotice] = useState('')
  async function run(action: () => Promise<void>, success: string) {
    setBusy(true); setError(''); setNotice('')
    try { await action(); setNotice(success) } catch { setError(t.failure) } finally { setBusy(false) }
  }
  return <div>
    <div className="sessionActions"><Button disabled={busy} onClick={() => void run(refresh, t.contextRefreshed)}>{t.refresh}</Button>
    </div>
    {error && <p role="alert" className="notice">{error}</p>}{notice && <p role="status" className="notice">{notice}</p>}
    {props.state?.memory && <details><summary>{t.chatMemory} · {props.state.memory.recent.length}</summary>
      <p>{t.memoryHistory}</p><p>{props.state.memory.history ?? t.empty}</p>
      <p>{t.memoryRecent}</p>{props.state.memory.recent.map((pack, index) =>
        <article key={index}><p className="secondary">{pack.from}–{pack.through}</p><p>{pack.text}</p></article>)}
      <p>{t.memoryGaps}: {props.state.memory.gaps.length}</p>
      {props.state.memory.gaps.map((gap, index) => <p key={index}>{gap.from}–{gap.through}</p>)}
    </details>}
    {!!props.state?.work.length && <details><summary>{t.chatQueue}</summary>{props.state.work.map((job, index) =>
      <p key={index}>{labels[job.kind]} · {labels[job.state]} · {t.chatRetries}: {job.retries}
        {job.nextAt !== null && <> · {t.chatNextAt}: {new Date(job.nextAt).toLocaleString()}</>}
        {job.error && <> · {job.error}</>}</p>)}</details>}
    {!!props.state?.delivery.length && <details><summary>{t.chatDelivery}</summary>{props.state.delivery.map((item, index) =>
      <p key={index}>{labels[item.state]} · {item.sent}/{item.total}
        {item.nextAt !== null && <> · {t.chatNextAt}: {new Date(item.nextAt).toLocaleString()}</>}</p>)}</details>}
    {props.state?.windowCount !== undefined && <p className="secondary">{p.count}: {props.state.windowCount}</p>}
    {!messages.length && <p className="secondary">{t.empty}</p>}
    {(props.state?.entries ?? messages.map(message => ({ kind: 'message' as const, message }))).map((entry, index) => entry.kind === 'person'
      ? <article key={`person:${index}`}><h3>{p.people} · {entry.account}</h3><p>{p.revision}: {entry.revision}</p>
        {(['description','impression','recentChange'] as const).map(key => <p key={key}>{p[key]}: {entry.content[key]}</p>)}</article>
      : entry.kind === 'persona' ? <details key={`persona:${index}`}><summary>{(navigator.language.startsWith('zh')?personaZh:personaEn).guideBlock}</summary><pre>{typeof entry.projection.content==='string'?entry.projection.content:JSON.stringify(entry.projection.content)}</pre></details>
      : entry.kind === 'quote' ? <details key={`quote:${index}`} open><summary>{p.quoteBlock}</summary>{entry.messages.map(message => <article key={message.id}>
        <p>{message.name} · {new Date(message.time).toLocaleString()} · {message.id}</p><ConversationMessageView message={message} base={`/api/conversations/${encodeURIComponent(conversation)}`} recalled={false} /></article>)}</details>
        : entry.kind === 'emotion' ? <article key={`emotion:${entry.id}`}><h3>{t.emotionSnapshot}</h3>
          <pre>{JSON.stringify(Object.fromEntries(Object.entries(entry.values).map(([dimension, value]) => [dimension, (value / 100).toFixed(2)])), null, 2)}</pre></article>
        : (() => { const message = entry.message; return <article key={message.id}><div className="secondary">{message.name} · {message.sender} · {message.direction === 'out' ? t.outbound : t.inbound}</div>
          <div className="secondary">{t.messageId}: {message.id}{message.version && <> · {t.version}: {message.version}</>}</div>
          <ConversationMessageView message={message} base={`/api/conversations/${encodeURIComponent(conversation)}`} recalled={false} />
          <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
            await feedback(message.id, drafts[message.id] ?? '')
            setDrafts(previous => ({ ...previous, [message.id]: '' }))
          }, t.feedbackRecorded) }}>
            <label>{t.feedback}<textarea rows={2} maxLength={4000} required value={drafts[message.id] ?? ''} onChange={(event) => { setDrafts(previous => ({ ...previous, [message.id]: event.target.value })) }} /></label>
            <Button type="submit" disabled={busy || !(drafts[message.id] ?? '').trim()}>{t.submitFeedback}</Button>
          </form>
        </article> })())}
    <p className="secondary">{conversation}</p>
  </div>
}
