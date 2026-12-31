import type { AnalysisQuery, AnalysisResult, ReportView } from '@gda/shared';
import { describeRange, OVERALL } from '@gda/shared';
import { Alert, Button, Empty, Spin } from 'antd';
import type { Names } from '../lib/api.ts';
import { describeFilters, groupLabel, UNIT_NAME } from '../lib/format.ts';
import { bucketName, EventView, seriesName } from './EventView.tsx';
import { type Drill, FunnelView } from './FunnelView.tsx';
import { RetentionView } from './RetentionView.tsx';

export function isEmpty(r: AnalysisResult): boolean {
  if (r.type === 'event') return r.series.every((s) => !s.total);
  if (r.type === 'funnel') return !r.groups[0]!.counts[0];
  return !r.groups[0]!.stage.init;
}

export function ResultView(p: {
  query: AnalysisQuery;
  view: ReportView;
  data?: AnalysisResult;
  error: Error | null;
  loading: boolean;
  onRetry: () => void;
  onDrill?: Drill;
  /** 图表下方带明细表格（分析页用） */
  table?: boolean;
}) {
  const { query, data, view, onDrill, table } = p;
  if (p.error && !p.loading)
    return (
      <div className="center">
        <Alert type="error" showIcon title={p.error.message} action={<Button size="small" onClick={p.onRetry}>重试</Button>} />
      </div>
    );
  if (!data || data.type !== query.type)
    return (
      <div className="center">
        <Spin />
      </div>
    );
  let body: React.ReactNode = null;
  if (isEmpty(data)) body = <div className="center"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`${data.start} 至 ${data.end} 没有符合条件的数据`} /></div>;
  else if (data.type === 'event' && query.type === 'event') body = <EventView result={data} query={query} view={view} onDrill={onDrill} table={table} />;
  // 步骤数变化时旧结果还在屏幕上，等新结果回来再画
  else if (data.type === 'funnel' && query.type === 'funnel' && data.steps.length === query.steps.length) body = <FunnelView result={data} query={query} view={view} onDrill={onDrill} table={table} />;
  else if (data.type === 'retention' && query.type === 'retention') body = <RetentionView result={data} query={query} view={view} onDrill={onDrill} />;
  return <div className={`result-host${p.loading ? ' stale' : ''}`}>{body}</div>;
}

/** 卡片标题下方的一行说明 */
export function describeQuery(q: AnalysisQuery, names: Names): string[] {
  const out: string[] = [];
  if (q.type === 'funnel') out.push(`全步骤 ${q.steps.length} 步`, `窗口期 ${q.window.value} ${UNIT_NAME[q.window.unit]}`);
  if (q.type === 'retention') out.push(`${q.days}日`);
  if (q.type === 'event') out.push({ hour: '按小时', day: '按天', week: '按周', month: '按月', total: '合计' }[q.interval]);
  if (q.newUserOnly) out.push('新用户');
  out.push(describeRange(q.range));
  const f = describeFilters(q.filter, names);
  if (f) out.push(f);
  return out;
}

export function toCsv(q: AnalysisQuery, r: AnalysisResult, names: Names): (string | number | null)[][] {
  if (r.type === 'event' && q.type === 'event') return [['', '合计', ...r.buckets.map((b) => bucketName(q, b))], ...r.series.map((s) => [seriesName(q, s, names), s.total, ...s.values])];
  if (r.type === 'funnel' && q.type === 'funnel') return [['分组', ...q.steps.map((s, i) => `步骤${i + 1} ${s.label || names.event(s.event)} ${describeFilters(s.filter, names)}`)], ...r.groups.map((g) => [groupLabel(g.key), ...g.counts])];
  if (r.type === 'retention') {
    const head = ['分组', '日期', '初始人数', ...Array.from({ length: r.days + 1 }, (_, k) => (k ? `第${k}日` : '当日'))];
    return [
      head,
      ...r.groups.flatMap((g) => [
        [groupLabel(g.key), '阶段值人数', g.stage.init, ...g.stage.num],
        [groupLabel(g.key), '阶段值分母', '', ...g.stage.den],
        ...g.rows.map((x) => [g.key === OVERALL ? '总体' : g.key, x.date, x.init, ...x.values]),
      ]),
    ];
  }
  return [];
}
