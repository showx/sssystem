import {
  type AppUserDetail,
  type AppUserEvent,
  dateInTz,
  type IngestLogRow,
  type IngestStatus,
  type IngestSummary,
  type PropRef,
  type PropType,
  type UserListResult,
  wallToUtc,
} from '@gda/shared';
import { ident, isMissing, quote } from '../common/clickhouse.ts';
import { eventsTable, usersTable } from '../common/schema.ts';
import { Builder, QueryError } from '../query/builder.ts';
import type { QueryContext } from '../query/engine.ts';

async function rows<T>(ctx: QueryContext, sql: string): Promise<T[]> {
  try {
    return await ctx.ch.query<T>(sql);
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

/** 时间属性在库里存的是上报时的墙上时间，对象存的是 JSON 文本，这里还原成便于展示的值。 */
function readProps(ctx: QueryContext, scope: 'event' | 'user', row: Record<string, unknown>): Record<string, unknown> {
  const types = new Map<string, PropType>(ctx.props.filter((p) => p.scope === scope).map((p) => [p.name, p.type]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const t = types.get(k);
    if (!t || v === null || (Array.isArray(v) && !v.length)) continue;
    out[k] = (t === 'object' || t === 'object_list') && typeof v === 'string' ? JSON.parse(v) : v;
  }
  return out;
}

const localTime = (ctx: QueryContext, col: string) => `if(isNull(${col}), NULL, toString(toTimeZone(${col}, ${quote(ctx.project.timezone)})))`;

const listCols = (ctx: QueryContext) => {
  const user = ctx.props.filter((p) => p.scope === 'user').map((p) => ident(p.name));
  return ['toString(_user_id) AS uid', '_account_id', '_distinct_id', `${localTime(ctx, '_first_time')} AS ft`, ...user].join(', ');
};

interface UserRow extends Record<string, unknown> {
  uid: string;
  _account_id: string;
  _distinct_id: string;
  ft: string | null;
}

async function userList(ctx: QueryContext, where: string, limit: number, offset: number): Promise<UserListResult> {
  const t = usersTable(ctx.project.id);
  const [count, list] = await Promise.all([
    rows<{ n: number }>(ctx, `SELECT count() AS n FROM ${t} FINAL WHERE ${where}`),
    rows<UserRow>(ctx, `SELECT ${listCols(ctx)} FROM ${t} FINAL WHERE ${where} ORDER BY _first_time DESC NULLS LAST, _user_id DESC LIMIT ${limit} OFFSET ${offset}`),
  ]);
  return {
    total: count[0]?.n ?? 0,
    rows: list.map((r) => ({ userId: r.uid, accountId: r._account_id, distinctId: r._distinct_id, firstTime: r.ft, props: readProps(ctx, 'user', r) })),
  };
}

/** 报表数字对应的用户。uidSql 由查询引擎生成。 */
export const drillUsers = (ctx: QueryContext, uidSql: string, limit: number, offset: number) => userList(ctx, `_user_id IN (${uidSql})`, limit, offset);

export function searchUsers(ctx: QueryContext, keyword: string, limit: number, offset: number): Promise<UserListResult> {
  if (!keyword) return userList(ctx, '_deleted = 0', limit, offset);
  const k = quote(keyword);
  // 一个账号可能用过多个访客 ID，用户表只存第一个，其余的要到事件里找
  const cond = [`_account_id = ${k}`, `_distinct_id = ${k}`, `_user_id IN (SELECT _user_id FROM ${eventsTable(ctx.project.id)} WHERE _distinct_id = ${k})`];
  if (/^\d{1,15}$/.test(keyword)) cond.push(`_user_id = ${keyword}`);
  return userList(ctx, `(${cond.join(' OR ')})`, limit, offset);
}

export async function userDetail(ctx: QueryContext, uid: string): Promise<AppUserDetail | null> {
  const pid = ctx.project.id;
  const tz = quote(ctx.project.timezone);
  const [u] = await rows<UserRow>(ctx, `SELECT ${listCols(ctx)} FROM ${usersTable(pid)} FINAL WHERE _user_id = ${uid}`);
  if (!u) return null;
  const [[stat], days] = await Promise.all([
    rows<{ n: number; last: string }>(ctx, `SELECT count() AS n, toString(toTimeZone(max(_time), ${tz})) AS last FROM ${eventsTable(pid)} WHERE _user_id = ${uid}`),
    rows<{ date: string; count: number }>(
      ctx,
      `SELECT toString(toDate(_time, ${tz})) AS date, count() AS count FROM ${eventsTable(pid)} WHERE _user_id = ${uid} GROUP BY date ORDER BY date DESC LIMIT 60`,
    ),
  ]);
  return {
    userId: u.uid,
    accountId: u._account_id,
    distinctId: u._distinct_id,
    firstTime: u.ft,
    lastTime: stat?.n ? stat.last : null,
    eventCount: stat?.n ?? 0,
    props: readProps(ctx, 'user', u),
    days: days.reverse(),
  };
}

export async function userEvents(
  ctx: QueryContext,
  uid: string,
  o: { date?: string; events?: string[]; order: 'asc' | 'desc'; limit: number; offset: number },
): Promise<{ rows: AppUserEvent[]; hasMore: boolean }> {
  const b = new Builder(ctx.project.id, ctx.project.timezone, ctx.props);
  const where = [`e._user_id = ${uid}`];
  if (o.date) where.push(b.timeRange(o.date, o.date));
  if (o.events?.length) where.push(`e._event IN (${o.events.map(quote).join(', ')})`);
  const list = await rows<Record<string, unknown>>(
    ctx,
    `SELECT *, ${localTime(ctx, '_time')} AS _t, ${localTime(ctx, '_server_time')} AS _st FROM ${eventsTable(ctx.project.id)} AS e
     WHERE ${where.join(' AND ')} ORDER BY e._time ${o.order}, e._seq ${o.order} LIMIT ${o.limit + 1} OFFSET ${o.offset}`,
  );
  return {
    hasMore: list.length > o.limit,
    rows: list.slice(0, o.limit).map((r) => ({
      event: r._event as string,
      time: r._t as string,
      serverTime: r._st as string,
      accountId: r._account_id as string,
      distinctId: r._distinct_id as string,
      ip: r._ip as string,
      uuid: r._uuid as string,
      props: readProps(ctx, 'event', r),
    })),
  };
}

/** 筛选框里的候选值：近 90 天出现最多的值。 */
export async function propValues(ctx: QueryContext, ref: PropRef, search: string, event?: string): Promise<string[]> {
  const b = new Builder(ctx.project.id, ctx.project.timezone, ctx.props);
  const { sql, type } = b.column(ref);
  if (type === 'datetime') throw new QueryError('时间属性没有候选值');
  const v = type === 'list' ? `arrayJoin(${sql})` : `toString(${sql})`;
  const like = search ? `HAVING positionCaseInsensitive(v, ${quote(search)}) > 0` : '';
  const from =
    ref.scope === 'user'
      ? `(SELECT * FROM ${usersTable(ctx.project.id)} FINAL) AS u WHERE 1`
      : `${eventsTable(ctx.project.id)} AS e WHERE e._time > now() - INTERVAL 90 DAY${event && event !== '*' ? ` AND ${b.event(event)}` : ''}`;
  const res = await rows<{ v: string | null }>(ctx, `SELECT ${v} AS v, count() AS n FROM ${from} GROUP BY v ${like} ORDER BY n DESC, v LIMIT 100`);
  return res.map((r) => r.v).filter((x): x is string => x !== null && x !== '');
}

export async function eventVolumes(ctx: QueryContext): Promise<Record<string, number>> {
  const res = await rows<{ e: string; n: number }>(ctx, `SELECT _event AS e, count() AS n FROM ${eventsTable(ctx.project.id)} WHERE _time > now() - INTERVAL 30 DAY GROUP BY e`);
  return Object.fromEntries(res.map((r) => [r.e, r.n]));
}

export async function ingestLatest(ctx: QueryContext, o: { statuses: IngestStatus[]; keyword: string; limit: number; offset: number }): Promise<IngestLogRow[]> {
  const where = [`project_id = ${ctx.project.id}`];
  if (o.statuses.length) where.push(`status IN (${o.statuses.map(quote).join(', ')})`);
  if (o.keyword) {
    const k = quote(o.keyword);
    where.push(`(event_name = ${k} OR account_id = ${k} OR distinct_id = ${k} OR positionCaseInsensitive(reason, ${k}) > 0)`);
  }
  const res = await rows<Record<string, string> & { seq: number }>(
    ctx,
    `SELECT seq, ${localTime(ctx, 'server_time')} AS st, status, data_type, event_name, toString(user_id) AS uid, account_id, distinct_id, source, ip, reason, raw
     FROM ingest_log WHERE ${where.join(' AND ')} ORDER BY project_id DESC, server_time DESC, seq DESC LIMIT ${o.limit} OFFSET ${o.offset}`,
  );
  return res.map((r) => ({
    seq: r.seq,
    serverTime: r.st!,
    status: r.status as IngestStatus,
    dataType: r.data_type!,
    eventName: r.event_name!,
    userId: r.uid!,
    accountId: r.account_id!,
    distinctId: r.distinct_id!,
    source: r.source!,
    ip: r.ip!,
    reason: r.reason!,
    raw: r.raw!,
  }));
}

export async function ingestSummary(ctx: QueryContext, collector: IngestSummary['collector']): Promise<IngestSummary> {
  const now = ctx.now ?? Date.now();
  const tz = ctx.project.timezone;
  const dayStart = Math.floor(wallToUtc(Date.parse(dateInTz(now, tz) + 'T00:00:00Z'), tz) / 1000);
  const p = `project_id = ${ctx.project.id}`;
  const [minutes, today, reasons] = await Promise.all([
    rows<IngestSummary['minutes'][number]>(
      ctx,
      `SELECT formatDateTime(minute, '%Y-%m-%d %H:%i', ${quote(tz)}) AS minute, status, sum(cnt) AS count
       FROM ingest_stats WHERE ${p} AND ingest_stats.minute > toDateTime(${Math.floor(now / 1000) - 3600}) GROUP BY ingest_stats.minute, status ORDER BY minute`,
    ),
    rows<{ status: IngestStatus; count: number }>(ctx, `SELECT status, sum(cnt) AS count FROM ingest_stats WHERE ${p} AND minute >= toDateTime(${dayStart}) GROUP BY status`),
    rows<IngestSummary['reasons'][number]>(
      ctx,
      `SELECT status, reason, count() AS count FROM ingest_log WHERE ${p} AND server_time >= toDateTime(${dayStart}) AND status IN ('error', 'warning')
       GROUP BY status, reason ORDER BY count DESC LIMIT 20`,
    ),
  ]);
  const total = { ok: 0, warning: 0, error: 0, duplicate: 0 };
  for (const r of today) total[r.status] = r.count;
  return { minutes, today: total, reasons, collector };
}
