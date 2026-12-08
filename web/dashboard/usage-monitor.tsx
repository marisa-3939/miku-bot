/** One reporting-range selector controls both time charts for every agent. */
import { useEffect, useState, type ReactElement } from 'react'
import { Input } from '../shared/ui-primitives/Input.tsx'
import type { UsageReport } from '../../src/model-usage.ts'
import type { ProjectModel } from '../../src/api-channels.ts'
import type { zh } from './management-locales.ts'
import { UsageChart } from './usage-chart.tsx'
import { UsagePanel } from './usage-panel.tsx'

/** Show per-agent chart pairs and retain request drill-down below them.
 * @param props - Current controller report, locale strings and provider-labelled model references.
 * @returns Independent usage page with one common time range and automatically scaled axes.
 */
export function UsageMonitor({ initial, t, models }: {
  initial: UsageReport
  t: Record<keyof typeof zh, string>
  models: ProjectModel[]
}): ReactElement {
  const [period, setPeriod] = useState('today'), [from, setFrom] = useState(''), [to, setTo] = useState('')
  const [report, setReport] = useState(initial), [error, setError] = useState('')
  useEffect(() => {
    if (period === 'today') { setReport(initial); setError(''); return }
    const cancellation = new AbortController()
    const query = new URLSearchParams()
    if (period === 'week') query.set('from', String(initial.dayStart - 6 * 86400000))
    else if (period === 'month') query.set('from', String(initial.dayStart - 29 * 86400000))
    else if (period === 'custom') {
      if (from) query.set('from', String(new Date(from).getTime()))
      if (to) query.set('to', String(new Date(to).getTime()))
    }
    void fetch(`/api/usage?${query}`, { credentials: 'same-origin', signal: cancellation.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status))
        return response.json() as Promise<UsageReport>
      }).then((value) => { if (!cancellation.signal.aborted) { setReport(value); setError('') } })
      .catch(() => { if (!cancellation.signal.aborted) setError(t.failure) })
    return () => { cancellation.abort() }
  }, [initial, period, from, to, t.failure])
  return <div className="usageMonitor">
    <section className="usageRange"><label>{t.usagePeriod}<select value={period} onChange={(event) => { setPeriod(event.target.value) }}>
      <option value="today">{t.usageToday}</option><option value="week">{t.usageWeek}</option>
      <option value="month">{t.usageMonth}</option><option value="all">{t.usageAll}</option><option value="custom">{t.usageCustom}</option>
    </select></label>
    {period === 'custom' && <><label>{t.usageFrom}<Input type="datetime-local" value={from}
      onChange={(event) => { setFrom(event.target.value) }} /></label><label>{t.usageTo}<Input type="datetime-local" value={to}
      onChange={(event) => { setTo(event.target.value) }} /></label></>}
    <p className="secondary">{t.usageCoverageHelp} · {report.timeZone}</p>
    </section>
    {error && <p role="alert" className="notice">{error}</p>}
    {report.timeline.roles.map(agent => <article className="usageAgent" key={agent.role}><h2>{agent.role}</h2>
      <div className="usageChartPair"><div><h3>{t.usageRequests}</h3>
        <UsageChart agent={agent} timeline={report.timeline} tokens={false} t={t} timeZone={report.timeZone} /></div>
      <div><h3>{t.usageTotal}</h3>
        <UsageChart agent={agent} timeline={report.timeline} tokens t={t} timeZone={report.timeZone} /></div></div>
      {agent.unknownRequests > 0 && <p className="secondary">{t.usageUnknownRequests}: {agent.unknownRequests}</p>}
    </article>)}
    <details className="usageDrilldown"><summary>{t.usageDrilldown}</summary>
      <UsagePanel initial={report} t={t} models={models} range={{ from: report.timeline.from, to: report.timeline.to }} />
    </details>
  </div>
}
