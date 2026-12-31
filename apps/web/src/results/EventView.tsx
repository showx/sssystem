import { EVENT_AGG_LABEL, type EventQuery, type EventResult, type EventSeries, type ReportView } from '@gda/shared';
import { useMemo } from 'react';
import { AXIS, Chart, LEGEND, TOOLTIP } from '../components/Chart.tsx';
import { type Names, useProject } from '../lib/api.ts';
import { COLORS, num, withWeekday } from '../lib/format.ts';
import type { Drill } from './FunnelView.tsx';

const MAX_SERIES = 20;

export function metricName(q: EventQuery, i: number, names: Names): string {
  const m = q.metrics[i]!;
  return m.label || `${names.event(m.event)}·${m.prop ? names.prop({ scope: 'event', name: m.prop }) : ''}${EVENT_AGG_LABEL[m.agg]}`;
}
export function seriesName(q: EventQuery, s: EventSeries, names: Names): string {
  const g = s.group.join(' / ');
  return !g ? metricName(q, s.metric, names) : q.metrics.length > 1 ? `${metricName(q, s.metric, names)} · ${g}` : g;
}
export const bucketName = (q: EventQuery, b: string) => (q.interval === 'day' ? withWeekday(b) : q.interval === 'week' ? `${b} 当周` : q.interval === 'month' ? b.slice(0, 7) : b);

export function EventView({ result, query, view, onDrill, table }: { result: EventResult; query: EventQuery; view: ReportView; onDrill?: Drill; table?: boolean }) {
  const { names } = useProject();
  const chart = query.interval === 'total' && view.chart !== 'pie' && view.chart !== 'table' && view.chart !== 'number' ? 'total' : (view.chart ?? 'line');
  const series = result.series.slice(0, MAX_SERIES);
  const drill = (s: EventSeries, bucket?: string) =>
    onDrill?.(
      { type: 'event', metric: s.metric, ...(bucket !== undefined ? { bucket } : {}), ...(s.group.length ? { group: s.group } : {}) },
      `${seriesName(query, s, names)}${bucket !== undefined && query.interval !== 'total' ? ` ${bucketName(query, bucket)}` : ''}`,
    );

  const option = useMemo(() => {
    const base = { color: COLORS, animationDuration: 300, tooltip: { ...TOOLTIP, valueFormatter: (v: number) => num(v) } };
    if (chart === 'pie') {
      return {
        ...base,
        tooltip: { ...TOOLTIP, trigger: 'item' },
        legend: LEGEND,
        series: [{ type: 'pie', radius: ['42%', '68%'], center: ['50%', '46%'], label: { formatter: '{b}\n{d}%', color: '#4a5368' }, itemStyle: { borderColor: '#fff', borderWidth: 2 }, data: series.map((s) => ({ name: seriesName(query, s, names), value: s.total })) }],
      };
    }
    if (chart === 'total') {
      return {
        ...base,
        grid: { left: 8, right: 16, top: 14, bottom: 8, containLabel: true },
        tooltip: { ...base.tooltip, trigger: 'axis', axisPointer: { type: 'shadow' } },
        xAxis: { type: 'category', data: series.map((s) => seriesName(query, s, names)), ...AXIS },
        yAxis: { type: 'value', ...AXIS, axisLine: { show: false } },
        series: [{ type: 'bar', barMaxWidth: 40, itemStyle: { borderRadius: [3, 3, 0, 0] }, data: series.map((s) => s.total) }],
      };
    }
    return {
      ...base,
      grid: { left: 8, right: 16, top: 14, bottom: 34, containLabel: true },
      legend: LEGEND,
      tooltip: { ...base.tooltip, trigger: 'axis' },
      xAxis: { type: 'category', data: result.buckets.map((b) => bucketName(query, b)), boundaryGap: chart === 'bar', ...AXIS },
      yAxis: { type: 'value', ...AXIS, axisLine: { show: false } },
      series: series.map((s, i) => ({
        id: String(i),
        name: seriesName(query, s, names),
        type: chart === 'bar' ? 'bar' : 'line',
        barMaxWidth: 28,
        symbolSize: 6,
        showSymbol: result.buckets.length <= 40,
        lineStyle: { width: 2 },
        itemStyle: chart === 'bar' ? { borderRadius: [3, 3, 0, 0] } : undefined,
        data: s.values,
      })),
    };
  }, [result, query, view, names]);

  const grid = (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th className="sticky">{query.groupBy?.length ? query.groupBy.map((g) => names.prop(g)).join(' / ') : '指标'}</th>
            <th>合计</th>
            {query.interval !== 'total' && result.buckets.map((b) => <th key={b}>{bucketName(query, b)}</th>)}
          </tr>
        </thead>
        <tbody>
          {result.series.map((s, i) => (
            <tr key={i}>
              <td className="sticky">{seriesName(query, s, names)}</td>
              <td>
                <button type="button" className="num" onClick={() => drill(s)}>
                  {num(s.total)}
                </button>
              </td>
              {query.interval !== 'total' &&
                s.values.map((v, j) => (
                  <td key={j}>
                    <button type="button" className="num" onClick={() => drill(s, result.buckets[j])}>
                      {num(v)}
                    </button>
                  </td>
                ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  if (chart === 'number') {
    return (
      <div className="result numbers">
        {series.map((s, i) => (
          <button type="button" key={i} className="big-number" onClick={() => drill(s)}>
            <b>{num(s.total)}</b>
            <span>{seriesName(query, s, names)}</span>
          </button>
        ))}
      </div>
    );
  }
  if (chart === 'table') return <div className="result">{grid}</div>;
  return (
    <div className="result">
      <div className="result-chart" style={table ? { height: 340, flex: 'none' } : undefined}>
        <Chart
          option={option}
          label="事件分析图"
          onClick={(e) => {
            const s = chart === 'pie' || chart === 'total' ? series[e.dataIndex] : series[Number(e.seriesId)];
            if (s) drill(s, chart === 'pie' || chart === 'total' ? undefined : result.buckets[e.dataIndex]);
          }}
        />
      </div>
      {table && grid}
    </div>
  );
}
