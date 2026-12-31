import { type DrillSelector, type FunnelQuery, type FunnelResult, OVERALL, type ReportView } from '@gda/shared';
import { Button, Checkbox, Popover } from 'antd';
import { useMemo } from 'react';
import { AXIS, Chart, escapeHtml, LEGEND, TOOLTIP } from '../components/Chart.tsx';
import { useProject } from '../lib/api.ts';
import { COLORS, describeFilters, groupLabel, int, pct, visibleGroups } from '../lib/format.ts';

export type Drill = (s: DrillSelector, title: string) => void;

export function GroupPicker({ keys, total, view, onChange }: { keys: string[]; total: number; view: ReportView; onChange: (v: ReportView) => void }) {
  const shown = visibleGroups(view, keys);
  return (
    <Popover
      trigger="click"
      placement="bottomLeft"
      content={
        <div className="group-pop">
          <Checkbox.Group
            value={shown}
            onChange={(v) => v.length && onChange({ ...view, visibleGroups: keys.filter((k) => v.includes(k)) })}
            options={keys.map((k) => ({ value: k, label: groupLabel(k) }))}
          />
          {total + 1 > keys.length && <p className="muted">共 {int(total)} 个分组，只列出人数最多的 {keys.length - 1} 个</p>}
        </div>
      }
    >
      <Button size="small" type="text" className="meta-btn">
        分组 ({shown.length}/{keys.length})
      </Button>
    </Popover>
  );
}

export function FunnelView({ result, query, view, onDrill, table }: { result: FunnelResult; query: FunnelQuery; view: ReportView; onDrill?: Drill; table?: boolean }) {
  const { names } = useProject();
  const keys = visibleGroups(view, result.groups.map((g) => g.key));
  const groups = result.groups.filter((g) => keys.includes(g.key));
  const steps = query.steps.map((s, i) => ({ title: `步骤${i + 1}：${s.label || names.event(s.event)}`, filter: describeFilters(s.filter, names) }));
  const grouped = !!query.groupBy;
  const sel = (key: string) => (key === OVERALL ? {} : { group: key });

  const option = useMemo(() => {
    const compact = steps.length > 8;
    return {
      color: COLORS,
      animationDuration: 300,
      grid: { left: 8, right: 12, top: 14, bottom: compact ? 66 : 34, containLabel: true },
      legend: { ...LEGEND, bottom: compact ? 30 : 0, data: groups.map((g) => ({ name: groupLabel(g.key) })) },
      tooltip: {
        ...TOOLTIP,
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(76,111,255,.05)' } },
        formatter: (ps: { dataIndex: number }[]) => {
          const i = ps[0]!.dataIndex;
          const s = steps[i]!;
          const rows = groups.map((g, n) => {
            const c = g.counts[i]!;
            const prev = g.counts[i - 1];
            return `<tr><td><i style="background:${COLORS[n % COLORS.length]}"></i>${escapeHtml(groupLabel(g.key))}</td><td>${int(c)}</td><td>${pct(c, g.counts[0]!)}</td><td>${prev === undefined ? '-' : pct(c, prev)}</td><td>${prev === undefined ? '-' : int(prev - c)}</td></tr>`;
          });
          return `<b>${escapeHtml(s.title)}</b>${s.filter ? `<div class="tip-sub">${escapeHtml(s.filter)}</div>` : ''}<table class="tip"><tr><th></th><th>到达人数</th><th>总转化</th><th>上一步转化</th><th>上一步流失</th></tr>${rows.join('')}</table>`;
        },
      },
      dataZoom: compact ? [{ type: 'slider', height: 14, bottom: 6, startValue: 0, endValue: 7, brushSelect: false, showDetail: false, borderColor: '#e6e9f2', fillerColor: 'rgba(76,111,255,.14)' }] : [],
      xAxis: {
        type: 'category',
        data: steps.map((s) => (s.filter ? `${s.title}\n${s.filter}` : s.title)),
        ...AXIS,
        axisLabel: { ...AXIS.axisLabel, interval: 0, hideOverlap: false, width: 110, overflow: 'truncate', lineHeight: 16 },
      },
      yAxis: { type: 'value', max: 100, ...AXIS, axisLine: { show: false }, axisLabel: { ...AXIS.axisLabel, formatter: '{value}%' } },
      series: groups.flatMap((g, n) => {
        const color = COLORS[n % COLORS.length]!;
        const base = g.counts[0] || 1;
        const last = steps.map((_, i) => (i ? g.counts[i - 1]! - g.counts[i]! : 0));
        return [
          { id: `reached:${g.key}`, name: groupLabel(g.key), type: 'bar', stack: g.key, barMaxWidth: 36, barGap: '14%', itemStyle: { color, borderRadius: [0, 0, 0, 0] }, data: g.counts.map((c) => (c / base) * 100) },
          // 浅色部分：上一步到这一步流失的人
          { id: `lost:${g.key}`, name: groupLabel(g.key) + '（流失）', type: 'bar', stack: g.key, barMaxWidth: 36, itemStyle: { color, opacity: 0.2, borderRadius: [3, 3, 0, 0] }, data: last.map((c) => (c / base) * 100) },
        ];
      }),
    };
  }, [result, query, view, names]);

  const click = (id: string | undefined, i: number) => {
    if (!onDrill || !id) return;
    const kind = id.startsWith('lost:') ? 'lost' : 'reached';
    const key = id.slice(id.indexOf(':') + 1);
    if (kind === 'lost' && i === 0) return;
    onDrill({ type: 'funnel', step: i + 1, kind, ...sel(key) }, `${kind === 'lost' ? `在${steps[i]!.title}流失` : `到达${steps[i]!.title}`}（${groupLabel(key)}）`);
  };

  return (
    <div className="result">
      <div className="result-chart" style={table ? { height: 340, flex: 'none' } : undefined}>
        <Chart option={option} label="漏斗图" onClick={(e) => click(e.seriesId, e.dataIndex)} />
      </div>
      {table && (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th className="sticky">{grouped ? names.prop(query.groupBy!) : '用户'}</th>
                <th>总转化率</th>
                {steps.map((s, i) => (
                  <th key={i} title={s.filter}>
                    {s.title}
                    {s.filter && <small>{s.filter}</small>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.groups.map((g) => (
                <tr key={g.key}>
                  <td className="sticky">{groupLabel(g.key)}</td>
                  <td>{pct(g.counts.at(-1)!, g.counts[0]!)}</td>
                  {g.counts.map((c, i) => {
                    const lost = i ? g.counts[i - 1]! - c : 0;
                    return (
                      <td key={i}>
                        <button type="button" className="num" onClick={() => click(`reached:${g.key}`, i)}>
                          {int(c)}
                        </button>
                        <small>
                          {i ? `转化 ${pct(c, g.counts[i - 1]!)}` : '100.00%'}
                          {lost > 0 && (
                            <>
                              {' · '}
                              <button type="button" className="num" onClick={() => click(`lost:${g.key}`, i)}>
                                流失 {int(lost)}
                              </button>
                            </>
                          )}
                        </small>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
