import {
  addDays,
  type AnalysisQuery,
  type AnalysisResult,
  dateInTz,
  diffDays,
  type DrillSelector,
  type EventQuery,
  type EventResult,
  type FunnelQuery,
  type FunnelResult,
  OVERALL,
  type Project,
  type PropMeta,
  resolveRange,
  type RetentionGroup,
  type RetentionQuery,
  type RetentionResult,
} from '@gda/shared';
import { type ClickHouse, isMissing, quote } from '../common/clickhouse.ts';
import { Builder, QueryError } from './builder.ts';

const MAX_GROUPS = 100;
const WINDOW_MS = { minute: 60_000, hour: 3600_000, day: 86400_000 };
const MAX_WINDOW_MS = 180 * 86400_000;
/** 漏斗排序键共 64 位：毫秒 41 位（从 2010 年起算）、接收序号 18 位、步骤 5 位 */
const SEQ_BITS = 18;
const STEP_BITS = 5;
const TS_BASE = Date.UTC(2010, 0, 1);

export interface QueryContext {
  ch: ClickHouse;
  project: Project;
  props: PropMeta[];
  /** 测试用：固定当前时间 */
  now?: number;
}

async function run<T>(ctx: QueryContext, sql: string): Promise<T[]> {
  try {
    return await ctx.ch.query<T>(sql);
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

function today(ctx: QueryContext): string {
  return dateInTz(ctx.now ?? Date.now(), ctx.project.timezone);
}

const builder = (ctx: QueryContext) => new Builder(ctx.project.id, ctx.project.timezone, ctx.props);

export async function analyze(ctx: QueryContext, q: AnalysisQuery): Promise<AnalysisResult> {
  switch (q.type) {
    case 'event':
      return eventAnalysis(ctx, q);
    case 'funnel':
      return funnelAnalysis(ctx, q);
    case 'retention':
      return retentionAnalysis(ctx, q);
  }
}

// ---------------- 事件分析 ----------------

function bucketExpr(b: Builder, interval: EventQuery['interval']): string {
  const t = `toTimeZone(e._time, ${b.tz})`;
  switch (interval) {
    case 'hour':
      return `formatDateTime(${t}, '%Y-%m-%d %H:00', ${b.tz})`;
    case 'day':
      return `toString(toDate(${t}))`;
    case 'week':
      return `toString(toMonday(${t}))`;
    case 'month':
      return `toString(toStartOfMonth(${t}))`;
    case 'total':
      return `'合计'`;
  }
}

function buckets(start: string, end: string, interval: EventQuery['interval']): string[] {
  if (interval === 'total') return ['合计'];
  const out: string[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    if (interval === 'hour') {
      for (let h = 0; h < 24; h++) out.push(`${d} ${String(h).padStart(2, '0')}:00`);
      continue;
    }
    const key = interval === 'day' ? d : interval === 'month' ? d.slice(0, 7) + '-01' : addDays(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7));
    if (out.at(-1) !== key) out.push(key);
  }
  return out;
}

function metricParts(ctx: QueryContext, q: EventQuery, i: number, start: string, end: string) {
  const m = q.metrics[i];
  if (!m) throw new QueryError('指标不存在');
  const b = builder(ctx);
  const where = [b.timeRange(start, end), b.event(m.event), b.filter(q.filter), b.filter(m.filter)];
  if (q.newUserOnly) where.push(b.isNewUser());
  const group = `[${(q.groupBy ?? []).map((g) => b.groupExpr(g)).join(', ')}]::Array(String)`;

  let value: string;
  if (m.agg === 'total') value = 'count()';
  else if (m.agg === 'users') value = 'uniqExact(e._user_id)';
  else if (m.agg === 'per_user') value = 'count() / uniqExact(e._user_id)';
  else {
    if (!m.prop) throw new QueryError('请选择要计算的属性');
    const c = b.column({ scope: 'event', name: m.prop });
    if (m.agg === 'distinct') value = c.type === 'list' ? `uniqExactArray(${c.sql})` : `uniqExact(${c.sql})`;
    else {
      if (c.type !== 'number') throw new QueryError(`属性「${m.prop}」不是数值，不能计算`);
      value = {
        sum: `sum(${c.sql})`,
        avg: `avg(${c.sql})`,
        max: `max(${c.sql})`,
        min: `min(${c.sql})`,
        sum_per_user: `sum(${c.sql}) / uniqExact(e._user_id)`,
      }[m.agg];
    }
  }
  return { b, where: where.join(' AND '), group, value: `ifNull(toFloat64(${value}), 0)`, bucket: bucketExpr(b, q.interval) };
}

async function eventAnalysis(ctx: QueryContext, q: EventQuery): Promise<EventResult> {
  const t0 = performance.now();
  const { start, end } = resolveRange(q.range, today(ctx));
  if (q.interval === 'hour' && diffDays(start, end) > 31) throw new QueryError('按小时查看时，时间范围不能超过 32 天');
  const names = buckets(start, end, q.interval);
  const index = new Map(names.map((n, i) => [n, i]));
  let groupTotal = 0;

  const perMetric = await Promise.all(
    q.metrics.map(async (_, metric) => {
      const p = metricParts(ctx, q, metric, start, end);
      const from = p.b.from();
      // 合计单独计算：去重用户数、均值不能由各时间段相加得到
      const totals = await run<{ g: string[]; v: number; n: number }>(
        ctx,
        `SELECT ${p.group} AS g, ${p.value} AS v, count() OVER () AS n FROM ${from} WHERE ${p.where} GROUP BY g ORDER BY v DESC, g LIMIT ${MAX_GROUPS}`,
      );
      groupTotal = Math.max(groupTotal, totals[0]?.n ?? 0);
      const series = new Map(totals.map((t) => [t.g.join('\0'), { metric, group: t.g, total: t.v, values: names.map(() => 0) }]));
      if (!q.groupBy?.length && !series.size) series.set('', { metric, group: [], total: 0, values: names.map(() => 0) });
      if (q.interval === 'total') for (const s of series.values()) s.values = [s.total];
      else if (totals.length) {
        const only = q.groupBy?.length ? ` AND g IN (${totals.map((t) => `[${t.g.map(quote).join(', ')}]`).join(', ')})` : '';
        const rows = await run<{ b: string; g: string[]; v: number }>(
          ctx,
          `SELECT ${p.bucket} AS b, ${p.group} AS g, ${p.value} AS v FROM ${from} WHERE ${p.where}${only} GROUP BY b, g`,
        );
        for (const r of rows) {
          const i = index.get(r.b);
          const s = series.get(r.g.join('\0'));
          if (s && i !== undefined) s.values[i] = r.v;
        }
      }
      return [...series.values()];
    }),
  );
  return { type: 'event', buckets: names, series: perMetric.flat(), groupTotal, start, end, elapsedMs: Math.round(performance.now() - t0) };
}

// ---------------- 漏斗分析 ----------------

/**
 * 每个用户一行：uid、lv（到达的最远步骤）、g（分组值）。
 *
 * - 步骤 1 必须落在时间范围内，后续步骤只要在窗口期内即可，可以晚于范围结束日。
 * - 同一毫秒内的多条事件按服务端接收顺序排先后：排序键是「毫秒 | 接收序号低 18 位 | 步骤倒序」。
 * - 一条事件可能同时满足几个步骤，这里按满足的步骤拆成多行，靠后的步骤排在前面，
 *   再用 strict_increase，保证同一条事件不会在一次转化里算作两个步骤。
 *   不拆行而直接把多个条件交给 windowFunnel，重复步骤的漏斗会少算。
 * - 按事件属性分组时取步骤 1 的属性值；同一用户在多个分组值下都走过漏斗时，只归入走得最远的那个，
 *   一样远则归入步骤 1 最早出现的那个。所以各分组相加等于总体。
 */
function funnelPerUser(ctx: QueryContext, q: FunnelQuery, start: string, end: string): string {
  const b = builder(ctx);
  const windowMs = q.window.value * WINDOW_MS[q.window.unit];
  if (windowMs > MAX_WINDOW_MS) throw new QueryError('窗口期最长 180 天');
  const steps = q.steps.map((s, i) => {
    const c = [b.event(s.event), b.filter(s.filter)];
    if (i === 0) {
      c.push(b.timeRange(start, end));
      if (q.newUserOnly) c.push(b.isNewUser());
    }
    return `(${c.join(' AND ')})`;
  });
  const byEventProp = q.groupBy?.scope === 'event';
  const g = q.groupBy ? b.groupExpr(q.groupBy) : `''`;
  const names = [...new Set(q.steps.map((s) => s.event))];
  const lastDay = addDays(end, Math.ceil(windowMs / 86400_000));
  const where = [b.timeRange(start, lastDay), names.includes('*') ? '1' : `e._event IN (${names.map(quote).join(', ')})`, b.filter(q.filter)];
  const n = steps.length;
  const tick = 1n << BigInt(SEQ_BITS + STEP_BITS);
  const base = `
    SELECT uid, g, st, t * ${tick} + q * ${1 << STEP_BITS} + toUInt8(${n} - st) AS ts FROM (
      SELECT e._user_id AS uid, ${g} AS g,
        toUInt64(greatest(toUnixTimestamp64Milli(e._time) - ${TS_BASE}, 0)) AS t, bitAnd(e._seq, ${2 ** SEQ_BITS - 1}) AS q,
        arrayJoin(arrayFilter(x -> x > 0, [${steps.map((s, i) => `if(${s}, ${i + 1}, 0)`).join(', ')}])) AS st
      FROM ${b.from()} WHERE ${where.join(' AND ')}
    )`;
  const marks = steps.map((_, i) => `st = ${i + 1}`);
  const fn = (conds: string[]) => `windowFunnel(${(BigInt(windowMs) + 1n) * tick - 1n}, 'strict_increase')(ts, ${conds.join(', ')})`;

  if (!byEventProp) return `SELECT uid, ${fn(marks)} AS lv, any(g) AS g FROM (${base}) GROUP BY uid HAVING lv > 0`;
  return `
    SELECT uid, max(lv0) AS lv, argMin(g0, (-toInt16(lv0), t0)) AS g FROM (
      SELECT x.uid AS uid, y.g0 AS g0, ${fn(['st = 1 AND x.g = y.g0', ...marks.slice(1)])} AS lv0, minIf(ts, st = 1 AND x.g = y.g0) AS t0
      FROM (${base}) AS x INNER JOIN (SELECT DISTINCT uid, g AS g0 FROM (${base}) WHERE st = 1) AS y ON x.uid = y.uid
      GROUP BY uid, g0
    ) GROUP BY uid HAVING lv > 0`;
}

async function funnelAnalysis(ctx: QueryContext, q: FunnelQuery): Promise<FunnelResult> {
  const t0 = performance.now();
  const { start, end } = resolveRange(q.range, today(ctx));
  const counts = q.steps.map((_, i) => `countIf(lv >= ${i + 1})`).join(', ');
  const rows = await run<{ g: string; o: number; c: number[]; n: number }>(
    ctx,
    `SELECT g, grouping(g) AS o, [${counts}] AS c, uniqExact(g) AS n FROM (${funnelPerUser(ctx, q, start, end)})
     GROUP BY GROUPING SETS ((g), ()) ORDER BY o DESC, c[1] DESC, g LIMIT ${MAX_GROUPS + 1}`,
  );
  const all = rows.find((r) => r.o === 1);
  const groups = q.groupBy ? rows.filter((r) => r.o === 0).map((r) => ({ key: r.g, counts: r.c })) : [];
  return {
    type: 'funnel',
    steps: q.steps.map((s) => ({ event: s.event, label: s.label })),
    groups: [{ key: OVERALL, counts: all?.c ?? q.steps.map(() => 0) }, ...groups],
    groupTotal: q.groupBy ? (all?.n ?? 0) : 0,
    start,
    end,
    elapsedMs: Math.round(performance.now() - t0),
  };
}

// ---------------- 留存分析 ----------------

/** 每个用户一行：uid、ids（初始日期和分组值）、rd（回访日期）。 */
function retentionPerUser(ctx: QueryContext, q: RetentionQuery, start: string, end: string, grouped: boolean): string {
  const b = builder(ctx);
  const init = [b.event(q.initial.event), b.filter(q.initial.filter), b.timeRange(start, end)];
  if (q.newUserOnly) init.push(b.isNewUser());
  const ret = [b.event(q.returning.event), b.filter(q.returning.filter)];
  const g = grouped && q.groupBy ? b.groupExpr(q.groupBy) : `''`;
  const names = [...new Set([q.initial.event, q.returning.event])];
  const where = [b.timeRange(start, addDays(end, q.days)), names.includes('*') ? '1' : `e._event IN (${names.map(quote).join(', ')})`, b.filter(q.filter)];
  return `
    SELECT e._user_id AS uid,
      groupUniqArrayIf((${b.localDate}, ${g}), ${init.join(' AND ')}) AS ids,
      groupUniqArrayIf(${b.localDate}, ${ret.join(' AND ')}) AS rd
    FROM ${b.from()} WHERE ${where.join(' AND ')} GROUP BY uid HAVING notEmpty(ids)`;
}

async function retentionRows(ctx: QueryContext, q: RetentionQuery, start: string, end: string, grouped: boolean) {
  const sql = `
    SELECT toString(x.1) AS d, x.2 AS g, count() AS init, sumForEach(arrayMap(k -> toUInt64(has(rd, x.1 + k)), range(0, ${q.days + 1}))) AS r,
      sum(init) OVER (PARTITION BY g) AS gt
    FROM (${retentionPerUser(ctx, q, start, end, grouped)}) ARRAY JOIN ids AS x GROUP BY x.1, x.2`;
  return run<{ d: string; g: string; init: number; r: number[]; n: number }>(
    ctx,
    `SELECT * FROM (SELECT *, max(rk) OVER () AS n FROM (SELECT *, dense_rank() OVER (ORDER BY gt DESC, g) AS rk FROM (${sql}))) WHERE rk <= ${MAX_GROUPS} ORDER BY rk, d`,
  );
}

async function retentionAnalysis(ctx: QueryContext, q: RetentionQuery): Promise<RetentionResult> {
  const t0 = performance.now();
  const now = today(ctx);
  const { start, end } = resolveRange(q.range, now);
  const [overall, grouped] = await Promise.all([
    retentionRows(ctx, q, start, end, false),
    q.groupBy ? retentionRows(ctx, q, start, end, true) : Promise.resolve([]),
  ]);

  const dates: string[] = [];
  for (let d = start; d <= end && d <= now; d = addDays(d, 1)) dates.push(d);

  const build = (key: string, rows: { d: string; init: number; r: number[] }[]): RetentionGroup => {
    const byDate = new Map(rows.map((r) => [r.d, r]));
    const num = new Array<number>(q.days + 1).fill(0);
    const den = new Array<number>(q.days + 1).fill(0);
    let init = 0;
    const out = dates.map((date) => {
      const r = byDate.get(date);
      const n = r?.init ?? 0;
      init += n;
      const values = Array.from({ length: q.days + 1 }, (_, k) => {
        const day = addDays(date, k);
        if (day > now) return null;
        const v = r?.r[k] ?? 0;
        // 阶段值只累计当天已经结束的日期，分子分母口径一致
        if (day < now) {
          num[k]! += v;
          den[k]! += n;
        }
        return v;
      });
      return { date, init: n, values };
    });
    return { key, rows: out, stage: { init, num, den } };
  };

  const byGroup = new Map<string, typeof grouped>();
  for (const r of grouped) byGroup.set(r.g, [...(byGroup.get(r.g) ?? []), r]);
  return {
    type: 'retention',
    days: q.days,
    today: now,
    groups: [build(OVERALL, overall), ...[...byGroup].map(([k, rows]) => build(k, rows))],
    groupTotal: grouped[0]?.n ?? 0,
    start,
    end,
    elapsedMs: Math.round(performance.now() - t0),
  };
}

// ---------------- 下钻到用户 ----------------

/** 返回一段 SQL，结果是命中的 uid（可能重复）。 */
export function drillSql(ctx: QueryContext, q: AnalysisQuery, s: DrillSelector): string {
  const now = today(ctx);
  const { start, end } = resolveRange(q.range, now);
  if (q.type === 'event' && s.type === 'event') {
    const p = metricParts(ctx, q, s.metric, start, end);
    const where = [p.where];
    if (s.bucket !== undefined && q.interval !== 'total') where.push(`${p.bucket} = ${quote(s.bucket)}`);
    if (s.group?.length) where.push(`${p.group} = [${s.group.map(quote).join(', ')}]`);
    return `SELECT e._user_id AS uid FROM ${p.b.from()} WHERE ${where.join(' AND ')}`;
  }
  if (q.type === 'funnel' && s.type === 'funnel') {
    if (s.step > q.steps.length) throw new QueryError('漏斗步骤不存在');
    if (s.kind === 'lost' && s.step < 2) throw new QueryError('第一步没有流失用户');
    const cond = s.kind === 'reached' ? `lv >= ${s.step}` : `lv = ${s.step - 1}`;
    const g = s.group !== undefined && s.group !== OVERALL ? ` AND g = ${quote(s.group)}` : '';
    return `SELECT uid FROM (${funnelPerUser(ctx, q, start, end)}) WHERE ${cond}${g}`;
  }
  if (q.type === 'retention' && s.type === 'retention') {
    const grouped = s.group !== undefined && s.group !== OVERALL;
    const cond: string[] = [];
    if (grouped) cond.push(`x.2 = ${quote(s.group!)}`);
    if (s.date) cond.push(`x.1 = toDate(${quote(s.date)})`);
    if (s.day !== 'init') {
      if (s.day > q.days) throw new QueryError('留存天数超出范围');
      cond.push(`${s.kind === 'lost' ? 'NOT ' : ''}has(rd, x.1 + ${s.day})`);
      if (!s.date) cond.push(`x.1 + ${s.day} < toDate(${quote(now)})`);
    }
    return `SELECT uid FROM (${retentionPerUser(ctx, q, start, end, grouped)}) ARRAY JOIN ids AS x WHERE ${cond.join(' AND ') || '1'}`;
  }
  throw new QueryError('下钻条件和报表类型不匹配');
}

