/** Request metadata loads separately from the permanently retained payload downloads. */
import { useEffect, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import type { CallPage } from '../../src/console-types.ts'
import type { zh } from './management-locales.ts'

/** Browse bounded metadata pages without rendering complete model requests.
 * @param props - Locale-owned request-log labels.
 * @returns Paginated metadata and explicit complete-record download links.
 */
export function RequestLog({ t }: { t: Record<keyof typeof zh, string> }) {
  const [offset, setOffset] = useState(0), [page, setPage] = useState<CallPage | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    const lifetime = new AbortController()
    void fetch(`/api/calls?offset=${offset}&limit=50`, { signal: lifetime.signal, credentials: 'same-origin' })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status))
        return response.json() as Promise<CallPage>
      }).then(value => { if (!lifetime.signal.aborted) { setPage(value); setError(false) } })
      .catch(() => { if (!lifetime.signal.aborted) setError(true) })
    return () => lifetime.abort()
  }, [offset])
  return <section><h2>{t.requestLog}</h2><p className="secondary">{t.permanentLogs}</p>
    {error && <p role="alert">{t.failure}</p>}
    {page && <><table><thead><tr><th>{t.requestTime}</th><th>{t.state}</th><th>{t.requestId}</th><th>{t.requestEvidence}</th></tr></thead>
      <tbody>{page.items.map(item => <tr key={item.id}><td>{new Date(item.time).toLocaleString()}</td><td>{item.state}</td>
        <td>{item.id}</td><td><>{item.contentDeleted ? t.contentDeleted : <a href={`/api/call?id=${encodeURIComponent(item.id)}`}>{t.downloadEvidence}</a>}</></td></tr>)}</tbody></table>
      <div className="sessionActions"><Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - page.limit))}>{t.usagePrevious}</Button>
        <Button disabled={offset + page.items.length >= page.total} onClick={() => setOffset(offset + page.limit)}>{t.usageNext}</Button></div></>}
  </section>
}
