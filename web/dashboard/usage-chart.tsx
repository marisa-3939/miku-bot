/** ECharts owns axis scaling, time labels, stacked token rendering and chart disposal. */
import { useEffect, useRef, type ReactElement } from 'react'
import { init, use, type ComposeOption } from 'echarts/core'
import { BarChart, type BarSeriesOption } from 'echarts/charts'
import { GridComponent, TooltipComponent, LegendComponent, AriaComponent } from 'echarts/components'
import type { GridComponentOption, TooltipComponentOption, LegendComponentOption, AriaComponentOption } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import type { UsageTimeline } from '../../src/model-usage.ts'
import type { zh } from './management-locales.ts'

use([BarChart, GridComponent, TooltipComponent, LegendComponent, AriaComponent, SVGRenderer])
type Options = ComposeOption<BarSeriesOption | GridComponentOption | TooltipComponentOption | LegendComponentOption | AriaComponentOption>

/** Render one agent's calls or stacked token usage on the shared reporting interval.
 * @param props - Aligned buckets, time range, locale strings and metric selection.
 * @returns An accessible SVG chart with an independently scaled value axis.
 */
export function UsageChart({ agent, timeline, tokens, t, timeZone }: {
  agent: UsageTimeline['roles'][number]
  timeline: UsageTimeline
  tokens: boolean
  t: Record<keyof typeof zh, string>
  timeZone: string
}): ReactElement {
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!container.current) return
    const chart = init(container.current, undefined, { renderer: 'svg' })
    const update = () => {
      const style = getComputedStyle(container.current ?? document.body)
      const ink = style.getPropertyValue('--dsw-alias-label-primary').trim()
      const grid = style.getPropertyValue('--dsw-alias-border-l2').trim()
      const series: BarSeriesOption[] = tokens
        ? ([['output', t.usageOutput, '#173b80'], ['cacheMiss', t.usageMiss, '#3b82d0'], ['cacheHit', t.usageHit, '#9bc9f5']] as const)
          .map(([metric, name, color]) => ({ name, type: 'bar', stack: 'tokens', itemStyle: { color },
            data: agent.points.map(point => [point.time, point[metric]]), barMaxWidth: 26 }))
        : [{ name: t.usageRequests, type: 'bar', itemStyle: { color: '#3b82d0' },
          data: agent.points.map(point => [point.time, point.requests]), barMaxWidth: 26 }]
      const option: Options = {
        animation: false,
        aria: { enabled: true, label: { description: `${agent.role} · ${tokens ? t.usageTotal : t.usageRequests}` } },
        grid: { left: 58, right: 18, top: tokens ? 54 : 22, bottom: 48 },
        legend: { show: tokens, top: 4, textStyle: { color: ink, fontSize: 11 } },
        tooltip: { trigger: 'axis', renderMode: 'richText' },
        xAxis: { type: 'time', min: timeline.from, max: timeline.to, splitNumber: 4,
          axisLabel: { color: ink, fontSize: 11, hideOverlap: true, formatter: (value: number) => new Date(value).toLocaleString(undefined,
            { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) },
          axisLine: { lineStyle: { color: grid } } },
        yAxis: { type: 'value', min: 0, minInterval: 1, splitNumber: 4, axisLabel: { color: ink }, splitLine: { lineStyle: { color: grid } } },
        series,
      }
      chart.setOption(option, true)
      chart.resize()
    }
    update()
    const resize = new ResizeObserver(() => { chart.resize() })
    resize.observe(container.current)
    const theme = new MutationObserver(update)
    theme.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => { resize.disconnect(); theme.disconnect(); chart.dispose() }
  }, [agent, timeline, tokens, t, timeZone])
  return <div ref={container} className="usageChart" role="img" aria-label={`${agent.role} · ${tokens ? t.usageTotal : t.usageRequests}`} />
}
