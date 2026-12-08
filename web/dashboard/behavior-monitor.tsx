/** Demand-loaded operational records keep prompt bodies out of automatic Overview polling. */
import { useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { monitorText as t } from './behavior-locales.ts'

type RecordRow = {
  id: string
  conversation: string
  state?: string
  kind?: string
  due?: number
  created_at?: number
  accepted?: number
  body: string
}
/** Browse decisions and opportunities; cancellation only applies to undispatched work. */
export function BehaviorMonitor({ report }: { report: (message: string) => void }) {
  const [kind, setKind] = useState<'decisions' | 'opportunities' | 'timer-choices' | null>(null),
    [rows, setRows] = useState<RecordRow[]>([])
  const [offset, setOffset] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false)
  async function load(next: 'decisions' | 'opportunities' | 'timer-choices', page = 0) {
    setBusy(true)
    setError(false)
    try {
      const response = await fetch(`/api/services/${next}?offset=${page}`)
      if (!response.ok) throw new Error('READ_FAILED')
      setRows((await response.json()) as RecordRow[])
      setKind(next)
      setOffset(page)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  async function cancel(id: string) {
    setBusy(true)
    try {
      const response = await fetch('/api/services/cancel-opportunity', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      if (!response.ok) throw new Error('CANCEL_FAILED')
      report(t.saved)
      await load('opportunities', offset)
    } catch {
      report(t.failed)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section>
      <h2>{t.title}</h2>
      <div className="adapter-actions">
        <Button
          disabled={busy}
          onClick={() => {
            void load('decisions')
          }}
        >
          {t.decisions}
        </Button>
        <Button
          disabled={busy}
          onClick={() => {
            void load('opportunities')
          }}
        >
          {t.opportunities}
        </Button>
        <Button disabled={busy} onClick={()=>{void load('timer-choices')}}>{t.timerChoices}</Button>
      </div>
      {error && <p role="alert">{t.failed}</p>}
      {kind && (
        <>
          <div className="adapter-actions">
            <Button
              disabled={busy || offset === 0}
              onClick={() => {
                void load(kind, Math.max(0, offset - 50))
              }}
            >
              {t.previous}
            </Button>
            <Button
              disabled={busy || rows.length < 50}
              onClick={() => {
                void load(kind, offset + 50)
              }}
            >
              {t.next}
            </Button>
          </div>
          {rows.map(row => (
            <article className="adapter-card" key={row.id}>
              <div>
                <p>
                  {row.conversation} · {row.kind ?? t.decisions} ·{' '}
                  {row.state ?? (row.accepted ? t.accepted : t.rejected)}
                </p>
                <small>{new Date(row.due ?? row.created_at ?? 0).toLocaleString()}</small>
                <details>
                  <summary>{t.details}</summary>
                  <pre>{JSON.stringify(JSON.parse(row.body), null, 2)}</pre>
                </details>
              </div>
              {(['pending', 'approved'].includes(row.state ?? '') || row.kind==='timer' && row.state==='queued') && (
                <Button
                  disabled={busy}
                  onClick={() => {
                    void cancel(row.id)
                  }}
                >
                  {t.cancel}
                </Button>
              )}
            </article>
          ))}
        </>
      )}
    </section>
  )
}
