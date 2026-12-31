import { CaretDownOutlined, CaretUpOutlined, InfoCircleOutlined, MinusSquareOutlined, PlusSquareOutlined } from '@ant-design/icons';
import { addDays, OVERALL, type ReportView, type RetentionGroup, type RetentionQuery, type RetentionResult } from '@gda/shared';
import { Tooltip } from 'antd';
import { useMemo, useState } from 'react';
import { AXIS, Chart, LEGEND, TOOLTIP } from '../components/Chart.tsx';
import { useProject } from '../lib/api.ts';
import { COLORS, groupLabel, int, pct, visibleGroups, withWeekday } from '../lib/format.ts';
import type { Drill } from './FunnelView.tsx';

type Sort = { col: number | 'date' | 'init'; dir: 1 | -1 };

/** 比例越高底色越深；第 0 日固定用主色 */
function shade(rate: number, max: number): React.CSSProperties {
  return { background: `rgba(76, 111, 255, ${(0.05 + 0.27 * Math.min(1, max ? rate / max : 0)).toFixed(3)})` };
}

export function RetentionView({ result, query, view, onDrill }: { result: RetentionResult; query: RetentionQuery; view: ReportView; onDrill?: Drill }) {
  const { names } = useProject();
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<Sort>({ col: 'date', dir: 1 });
  const lost = view.retentionMode === 'lost';
  const overall = result.groups[0]!;
  const groups = result.groups.slice(1);
  const days = Array.from({ length: result.days + 1 }, (_, k) => k);

  const chartOption = useMemo(() => {
    const keys = visibleGroups(view, result.groups.map((g) => g.key));
    const shown = result.groups.filter((g) => keys.includes(g.key));
    return {
      color: COLORS,
      grid: { left: 8, right: 16, top: 14, bottom: 34, containLabel: true },
      legend: LEGEND,
      tooltip: { ...TOOLTIP, trigger: 'axis', valueFormatter: (v: number | null) => (v === null || v === undefined ? '-' : v.toFixed(2) + '%') },
      xAxis: { type: 'category', data: days.map((k) => (k ? `第${k}日` : '当日')), boundaryGap: false, ...AXIS },
      yAxis: { type: 'value', ...AXIS, axisLine: { show: false }, axisLabel: { ...AXIS.axisLabel, formatter: '{value}%' } },
      series: shown.map((g) => ({
        id: g.key,
        name: groupLabel(g.key),
        type: 'line',
        symbolSize: 6,
        lineStyle: { width: 2 },
        data: days.map((k) => {
          const d = g.stage.den[k]!;
          if (!d) return null;
          return ((lost ? d - g.stage.num[k]! : g.stage.num[k]!) / d) * 100;
        }),
      })),
    };
  }, [result, view]);

  if (view.chart === 'retention_line') {
    return (
      <div className="result">
        <div className="result-chart">
          <Chart
            option={chartOption}
            label="留存曲线"
            onClick={(e) =>
              onDrill?.(
                { type: 'retention', day: e.dataIndex, kind: lost ? 'lost' : 'retained', ...(e.seriesId === OVERALL ? {} : { group: e.seriesId! }) },
                `第 ${e.dataIndex} 日${lost ? '流失' : '留存'}用户（${groupLabel(e.seriesId!)}）`,
              )
            }
          />
        </div>
      </div>
    );
  }

  const max = Math.max(0, ...overall.rows.flatMap((r) => r.values.slice(1).map((v) => (r.init && v !== null ? (lost ? r.init - v : v) / r.init : 0))));
  const rate = (r: { init: number; values: (number | null)[] }, k: number) => (r.values[k] === null || !r.init ? -1 : r.values[k]! / r.init);
  const rows = [...overall.rows].sort((a, b) => {
    const d = sort.col === 'date' ? (a.date < b.date ? -1 : 1) : sort.col === 'init' ? a.init - b.init : rate(a, sort.col) - rate(b, sort.col);
    return d * sort.dir;
  });
  const toggle = (k: string) => {
    const next = new Set(open);
    if (!next.delete(k)) next.add(k);
    setOpen(next);
  };
  const head = (col: Sort['col'], text: React.ReactNode) => (
    <button type="button" className="sort" onClick={() => setSort((s) => ({ col, dir: s.col === col ? (-s.dir as 1 | -1) : col === 'date' ? 1 : -1 }))}>
      {text}
      <span className="sort-icon">
        <CaretUpOutlined className={sort.col === col && sort.dir === 1 ? 'on' : ''} />
        <CaretDownOutlined className={sort.col === col && sort.dir === -1 ? 'on' : ''} />
      </span>
    </button>
  );

  const cell = (g: RetentionGroup, date: string | null, k: number, value: number | null, den: number) => {
    const pending = date !== null && k > 0 && addDays(date, k) === result.today;
    if (value === null || (date === null && !den)) return <td key={k} className="dim">-</td>;
    const n = lost && k > 0 ? den - value : value;
    const group = g.key === OVERALL ? {} : { group: g.key };
    const title = `${date ?? '阶段值'} ${k ? `第 ${k} 日${lost ? '流失' : '留存'}` : '当日'}用户（${groupLabel(g.key)}）`;
    return (
      <td key={k} className={`heat${k === 0 ? ' day0' : ''}${pending ? ' pending' : ''}`} style={k === 0 || pending ? undefined : shade(n / den, max)} title={pending ? '当天还没结束，不计入阶段值' : undefined}>
        <button
          type="button"
          className="num"
          onClick={() => onDrill?.({ type: 'retention', ...(date ? { date } : {}), day: k, kind: lost && k > 0 ? 'lost' : 'retained', ...group }, title)}
        >
          {int(n)}
        </button>
        <span>{pct(n, den)}</span>
      </td>
    );
  };
  const initCell = (g: RetentionGroup, date: string | null, n: number) => (
    <td>
      <button
        type="button"
        className="num"
        onClick={() => onDrill?.({ type: 'retention', ...(date ? { date } : {}), day: 'init', ...(g.key === OVERALL ? {} : { group: g.key }) }, `${date ?? '全部日期'} 初始用户（${groupLabel(g.key)}）`)}
      >
        {int(n)}
      </button>
    </td>
  );
  const expander = (k: string) =>
    groups.length > 0 && (
      <button type="button" className="expander" aria-label={open.has(k) ? '收起分组' : '展开分组'} aria-expanded={open.has(k)} onClick={() => toggle(k)}>
        {open.has(k) ? <MinusSquareOutlined /> : <PlusSquareOutlined />}
      </button>
    );
  const stageRow = (g: RetentionGroup) => days.map((k) => cell(g, null, k, g.stage.num[k]!, g.stage.den[k]!));

  return (
    <div className="result">
      <div className="table-wrap">
        <table className="data-table retention">
          <thead>
            <tr>
              <th className="sticky">{head('date', '日期')}</th>
              <th>{head('init', `${query.initial.label || names.event(query.initial.event)}用户数`)}</th>
              {days.map((k) => (
                <th key={k}>{head(k, k ? `第${k}日` : '当日')}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="stage">
              <td className="sticky">
                {expander('stage')}
                阶段值{' '}
                <Tooltip title="把各日期合在一起算。第 N 日的分子和分母都只算第 N 日已经结束的日期，所以可能和用上面的总用户数直接相除不同。">
                  <InfoCircleOutlined className="muted" />
                </Tooltip>
              </td>
              {initCell(overall, null, overall.stage.init)}
              {stageRow(overall)}
            </tr>
            {open.has('stage') &&
              groups.map((g) => (
                <tr key={g.key} className="sub">
                  <td className="sticky">{g.key}</td>
                  {initCell(g, null, g.stage.init)}
                  {stageRow(g)}
                </tr>
              ))}
            {rows.flatMap((r) => [
              <tr key={r.date}>
                <td className="sticky">
                  {expander(r.date)}
                  {withWeekday(r.date)}
                </td>
                {initCell(overall, r.date, r.init)}
                {days.map((k) => cell(overall, r.date, k, r.values[k]!, r.init))}
              </tr>,
              ...(open.has(r.date)
                ? groups.map((g) => {
                    const x = g.rows.find((y) => y.date === r.date)!;
                    return (
                      <tr key={r.date + g.key} className="sub">
                        <td className="sticky">{g.key}</td>
                        {initCell(g, r.date, x.init)}
                        {days.map((k) => cell(g, r.date, k, x.init ? x.values[k]! : null, x.init))}
                      </tr>
                    );
                  })
                : []),
            ])}
          </tbody>
        </table>
      </div>
    </div>
  );
}
