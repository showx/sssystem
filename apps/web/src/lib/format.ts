import type { AnalysisQuery, FilterGroup, FilterItem, FilterOp, PropType, ReportView } from '@gda/shared';
import { OVERALL } from '@gda/shared';
import type { Names } from './api.ts';

export const int = (n: number) => n.toLocaleString('zh-CN');
export const num = (n: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
export const pct = (n: number, d: number) => (d ? ((n / d) * 100).toFixed(2) + '%' : '-');
export const groupLabel = (k: string) => (k === OVERALL ? '总体' : k);
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
export const withWeekday = (d: string) => `${d}(${WEEK[new Date(d + 'T00:00:00Z').getUTCDay()]})`;
/** 不传时区时按浏览器所在时区显示 */
export const dateTime = (ms: number, timeZone?: string) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(ms);
export const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);

export const COLORS = ['#4c6fff', '#a78bfa', '#36a3f7', '#2ec4a6', '#f7b500', '#f2789f', '#8a94a6', '#7cb342', '#ff8a50', '#5c6bc0'];
export const TYPE_NAME: Record<AnalysisQuery['type'], string> = { event: '事件分析', funnel: '漏斗分析', retention: '留存分析' };
export const UNIT_NAME = { minute: '分钟', hour: '小时', day: '天' };

export const OP_NAME: Record<FilterOp, string> = {
  eq: '等于',
  neq: '不等于',
  contains: '包含',
  not_contains: '不包含',
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  between: '区间',
  is_true: '为真',
  is_false: '为假',
  has: '包含元素',
  not_has: '不包含元素',
  is_set: '有值',
  not_set: '没有值',
};
const TEXT_OPS: FilterOp[] = ['eq', 'neq', 'contains', 'not_contains', 'is_set', 'not_set'];
export const OPS: Record<PropType, FilterOp[]> = {
  string: TEXT_OPS,
  object: TEXT_OPS,
  object_list: TEXT_OPS,
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'is_set', 'not_set'],
  bool: ['is_true', 'is_false', 'is_set', 'not_set'],
  datetime: ['between', 'gte', 'lte', 'is_set', 'not_set'],
  list: ['has', 'not_has', 'is_set', 'not_set'],
};
export const NO_VALUE: FilterOp[] = ['is_true', 'is_false', 'is_set', 'not_set'];

const SYMBOL: Partial<Record<FilterOp, string>> = { eq: '=', neq: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤' };
export function describeFilter(f: FilterItem, names: Names): string {
  const v = f.op === 'between' ? (f.values ?? []).join(' ~ ') : (f.values ?? []).join('、');
  return `${names.prop(f.prop)} ${SYMBOL[f.op] ?? OP_NAME[f.op]}${NO_VALUE.includes(f.op) ? '' : ' ' + v}`;
}
export const describeFilters = (g: FilterGroup | undefined, names: Names) =>
  g?.items.length ? g.items.map((i) => describeFilter(i, names)).join(g.relation === 'or' ? ' 或 ' : ' 且 ') : '';

/** 筛选条件填了一半时返回原因，避免带着空值去查询。 */
export function filterProblem(g: FilterGroup | undefined, names: Names): string | null {
  for (const f of g?.items ?? []) {
    if (!f.prop.name) return '有筛选条件没有选择属性';
    const n = NO_VALUE.includes(f.op) ? 0 : f.op === 'between' ? 2 : 1;
    if ((f.values ?? []).filter((v) => v !== '' && v !== undefined && v !== null).length < n) return `「${names.prop(f.prop)}」的筛选条件没有填值`;
  }
  return null;
}

export function queryProblem(q: AnalysisQuery, names: Names): string | null {
  const steps = q.type === 'event' ? q.metrics : q.type === 'funnel' ? q.steps : [q.initial, q.returning];
  if (q.type === 'funnel' && q.steps.length < 2) return '漏斗至少需要两个步骤';
  if (steps.some((s) => !s.event)) return '请选择事件';
  if (q.type === 'event' && q.metrics.some((m) => !['total', 'users', 'per_user'].includes(m.agg) && !m.prop)) return '请选择要计算的属性';
  for (const g of [q.filter, ...steps.map((s) => s.filter)]) {
    const p = filterProblem(g, names);
    if (p) return p;
  }
  return null;
}

/** 默认显示总体和人数最多的两个分组 */
export function visibleGroups(view: ReportView, keys: string[]): string[] {
  const chosen = view.visibleGroups?.filter((k) => keys.includes(k));
  return chosen?.length ? chosen : keys.slice(0, 3);
}

export function downloadCsv(name: string, rows: (string | number | null | undefined)[][]) {
  const cell = (v: string | number | null | undefined) => {
    let s = v === null || v === undefined ? '' : String(v);
    // 以 = + - @ 开头的文本会被表格软件当成公式执行
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const blob = new Blob(['\ufeff' + rows.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name.replace(/[\\/:*?"<>|]/g, '_') + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
