/** Token accounting shows provider-reported coverage and supports role/run/request drill-down. */
import { useEffect, useState, type ReactElement } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import type { UsageReport, UsageSummary } from '../../src/model-usage.ts'
import type { ProjectModel } from '../../src/api-channels.ts'
import type { zh } from './management-locales.ts'

/** Browse accounting without loading private prompts or response content.
 * @param props - Today's initial report, local copy dictionary and selected project models.
 * @returns Filterable role totals, run totals and paginated request measurements.
 */
export function UsagePanel({ initial, t, models, range }: {
  initial: UsageReport
  t: Record<keyof typeof zh, string>
  models: ProjectModel[]
  range: { from: number; to: number }
}): ReactElement {
  const [report, setReport] = useState(initial), [error, setError] = useState(''), [loading, setLoading] = useState(false)
  const [role, setRole] = useState(''), [model, setModel] = useState('')
  const [run, setRun] = useState(''), [execution, setExecution] = useState('')
  const [level, setLevel] = useState<'runs' | 'requests'>('runs'), [offset, setOffset] = useState(0)
  const pageSize = 50
  useEffect(() => {
    const cancellation = new AbortController()
    const query = new URLSearchParams({ offset: String(offset), limit: String(pageSize) })
    query.set('from', String(range.from)); query.set('to', String(range.to))
    for (const [key, value] of Object.entries({ role, model, runId: run, executionId: execution })) if (value) query.set(key, value)
    setLoading(true)
    void fetch(`/api/usage?${query}`, { signal: cancellation.signal, credentials: 'same-origin' })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status))
        return response.json() as Promise<UsageReport>
      })
      .then((value) => { if (!cancellation.signal.aborted) { setReport(value); setError('') } })
      .catch(() => { if (!cancellation.signal.aborted) setError(t.failure) })
      .finally(() => { if (!cancellation.signal.aborted) setLoading(false) })
    return () => { cancellation.abort() }
  }, [initial, range.from, range.to, role, model, run, execution, offset, t.failure])
  const measured = (metric: UsageSummary['tokens']['input']) => metric.known
    ? `${metric.value.toLocaleString()}${metric.unknown ? ` (${metric.known}/${metric.known + metric.unknown})` : ''}` : metric.unknown ? t.usageUnknown : '0'
  const rate = (value: number | null) => value === null ? t.usageUnknown : `${(value * 100).toFixed(1)}%`
  const cells = (summary: UsageSummary) => <><td>{summary.requests}</td><td>{measured(summary.tokens.input)}</td>
    <td>{measured(summary.tokens.output)}</td><td>{measured(summary.tokens.total)}</td><td>{measured(summary.tokens.cacheHit)}</td>
    <td>{measured(summary.tokens.cacheMiss)}</td><td>{rate(summary.cacheHitRate)}</td></>
  const headers = <><th>{t.usageRequests}</th><th>{t.usageInput}</th><th>{t.usageOutput}</th><th>{t.usageTotal}</th>
    <th>{t.usageHit}</th><th>{t.usageMiss}</th><th>{t.usageHitRate}</th></>
  const changeRole = (value: string) => { setRole(value); setRun(''); setOffset(0) }
  const rows = level === 'runs' ? report.runTotal : report.total
  return <section className="usagePanel"><h2>{t.usageTitle}</h2><p className="secondary">{t.usageCoverageHelp} · {report.timeZone}</p>
    <div className="settingsGrid">
      <label>{t.role}<select value={role} onChange={(event) => { changeRole(event.target.value) }}><option value="">{t.usageAll}</option>
        {['chat', 'supervisor', 'planning', 'test', 'coding', 'judge', 'review'].map(value => <option key={value}>{value}</option>)}</select></label>
      <label>{t.model}<select value={model} onChange={(event) => { setModel(event.target.value); setOffset(0) }}><option value="">{t.usageAll}</option>
        {models.map(value => <option key={value.id} value={value.id}>{value.channelName} · {value.model}</option>)}</select></label>
      <label>{t.usageRun}<Input value={run} onChange={(event) => { setRun(event.target.value); setOffset(0) }} /></label>
      <label>{t.usageExecution}<Input value={execution} onChange={(event) => { setExecution(event.target.value); setOffset(0) }} /></label>

    </div>
    {error && <p role="alert" className="notice">{error}</p>}
    <div className="usageTable"><table><caption>{t.usageRoles}</caption><thead><tr><th>{t.role}</th>{headers}</tr></thead><tbody>
      <tr><th>{t.usageAll}</th>{cells(report.summary)}</tr>
      {report.roles.map(value => <tr key={value.role}><th>
        <Button variant="ghost" onClick={() => { changeRole(value.role) }}>{value.role}</Button></th>{cells(value.summary)}</tr>)}
    </tbody></table></div>
    <div className="sessionActions"><Button variant={level === 'runs' ? 'outline' : 'ghost'} onClick={() => { setLevel('runs'); setOffset(0) }}>{t.usageRuns}</Button>
      <Button variant={level === 'requests' ? 'outline' : 'ghost'} onClick={() => { setLevel('requests'); setOffset(0) }}>{t.usageDetails}</Button></div>
    {level === 'runs' ? <div className="usageTable"><table><thead><tr><th>{t.usageRun}</th><th>{t.role}</th>{headers}</tr></thead><tbody>
      {report.runs.map(value => <tr key={value.runId}><td><Button variant="ghost" onClick={() => { setRun(value.runId); setLevel('requests'); setOffset(0) }}>{value.runId}</Button></td>
        <td>{value.role}</td>{cells(value.summary)}</tr>)}
    </tbody></table></div> : <div className="usageDetails">{report.details.map(value => <details key={value.callId}><summary>
      {new Date(value.time).toLocaleString(undefined, { timeZone: report.timeZone })} · {value.role} · {value.state} ·
      {value.usage.total === null ? t.usageUnknown : value.usage.total.toLocaleString()} {t.usageTotal}</summary>
    <dl><dt>{t.messageId}</dt><dd>{value.callId}</dd><dt>{t.model}</dt><dd>{value.model ?? t.usageUnknown}</dd>
      <dt>{t.usageRun}</dt><dd>{value.runId ?? t.usageUnknown}</dd><dt>{t.usageExecution}</dt><dd>{value.executionId ?? t.usageUnknown}</dd>
      {(['input', 'output', 'total', 'cacheHit', 'cacheMiss', 'reasoning'] as const).map((key, index) => <div key={key}>
        <dt>{[t.usageInput, t.usageOutput, t.usageTotal, t.usageHit, t.usageMiss, t.usageReasoning][index]}</dt>
        <dd>{value.usage[key] === null ? t.usageUnknown : value.usage[key].toLocaleString()}
          {value.usage.derived.includes(key) ? ` · ${t.usageDerived}` : ''}
          {value.usage.invalid.includes(key) ? ` · ${t.usageInvalid}` : ''}</dd></div>)}
      {value.context && <><dt>{t.usageWindow}</dt><dd>
        {value.context.generation} · {value.context.messages} · {value.context.reason}</dd></>}
    </dl></details>)}</div>}
    {!rows && <p>{t.empty}</p>}
    <div className="sessionActions"><Button disabled={loading || offset === 0}
      onClick={() => { setOffset(Math.max(0, offset - pageSize)) }}>{t.usagePrevious}</Button>
    <span>{Math.min(offset + 1, rows)}–{Math.min(offset + pageSize, rows)} / {rows}</span>
    <Button disabled={loading || offset + pageSize >= rows} onClick={() => { setOffset(offset + pageSize) }}>{t.usageNext}</Button></div>
  </section>
}
