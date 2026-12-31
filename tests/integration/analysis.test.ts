import {
  type AnalysisQuery,
  addDays,
  dateInTz,
  type EventResult,
  type FunnelQuery,
  type FunnelResult,
  NULL_LABEL,
  OVERALL,
  parseWall,
  type RetentionQuery,
  type RetentionResult,
} from '@gda/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyze, drillSql, type QueryContext } from '../../apps/server/src/query/engine.ts';
import { rng, type Stack, startStack, track } from '../helpers.ts';

const TODAY = '2026-12-20';
const NOW = Date.parse('2026-12-20T15:00:00+08:00');
const abs = (start: string, end: string) => ({ start: { type: 'abs' as const, date: start }, end: { type: 'abs' as const, date: end } });
const ctxOf = (s: Stack): QueryContext => ({ ch: s.ch, project: s.meta.getProject(s.project.id)!, props: s.meta.listProps(s.project.id), now: NOW });
const levelStep = (n: number) => ({ event: 'enter_level', filter: { relation: 'and' as const, items: [{ prop: { scope: 'event' as const, name: 'level' }, op: 'eq' as const, values: [n] }] } });
const enter = (u: string, level: number, time: string, props: Record<string, unknown> = {}) => track(u, 'enter_level', time, { level, ...props });

async function uids(s: Stack, q: AnalysisQuery, sel: Parameters<typeof drillSql>[2]): Promise<string[]> {
  const rows = await s.rows<{ d: string }>(
    `SELECT _distinct_id AS d FROM users_${s.project.id} FINAL WHERE _user_id IN (${drillSql(ctxOf(s), q, sel)}) ORDER BY d`,
  );
  return rows.map((r) => r.d);
}

describe('手算小样本', () => {
  let s: Stack;
  beforeAll(async () => void (s = await startStack({ maxFutureDays: 3 })));
  afterAll(() => s.close());

  it('新用户关卡漏斗：带「关卡 = N」筛选的同名事件，分组与总体并列', async () => {
    await s.send([
      // u1 A组：1→2→3 走完
      enter('u1', 1, '2026-12-18 10:00:00', { pack: 'A' }),
      enter('u1', 2, '2026-12-18 10:05:00', { pack: 'A' }),
      enter('u1', 3, '2026-12-18 10:09:00', { pack: 'A' }),
      // u2 A组：停在第 1 关
      enter('u2', 1, '2026-12-18 11:00:00', { pack: 'A' }),
      // u3 B组：跳过第 2 关直接到第 3 关，算在步骤 2 流失
      enter('u3', 1, '2026-12-19 09:00:00', { pack: 'B' }),
      enter('u3', 3, '2026-12-19 09:10:00', { pack: 'B' }),
      // u4 B组：第 2 关发生在 25 小时后，超出 1 天窗口
      enter('u4', 1, '2026-12-18 12:00:00', { pack: 'B' }),
      enter('u4', 2, '2026-12-19 13:00:00', { pack: 'B' }),
      // u5 老用户：12-17 首次上报，12-18 才进第 1 关，不是新用户
      track('u5', 'login', '2026-12-17 20:00:00'),
      enter('u5', 1, '2026-12-18 08:00:00', { pack: 'A' }),
      enter('u5', 2, '2026-12-18 08:10:00', { pack: 'A' }),
      // u6 B组：先第 2 关再第 1 关，顺序不对
      enter('u6', 2, '2026-12-18 07:00:00', { pack: 'B' }),
      enter('u6', 1, '2026-12-18 07:30:00', { pack: 'B' }),
    ]);
    await s.drain();
    const q: FunnelQuery = {
      type: 'funnel',
      steps: [levelStep(1), levelStep(2), levelStep(3)],
      range: abs('2026-12-18', '2026-12-20'),
      window: { value: 1, unit: 'day' },
      newUserOnly: true,
      groupBy: { scope: 'event', name: 'pack' },
    };
    const r = (await analyze(ctxOf(s), q)) as FunnelResult;
    expect(r.groups).toEqual([
      { key: OVERALL, counts: [5, 1, 1] }, // u1 u2 u3 u4 u6
      { key: 'B', counts: [3, 0, 0] },
      { key: 'A', counts: [2, 1, 1] },
    ]);
    const all = (await analyze(ctxOf(s), { ...q, newUserOnly: false, groupBy: undefined })) as FunnelResult;
    expect(all.groups).toEqual([{ key: OVERALL, counts: [6, 2, 1] }]);
    expect(await uids(s, q, { type: 'funnel', step: 2, kind: 'lost', group: 'B' })).toEqual(['u3', 'u4', 'u6']);
    expect(await uids(s, q, { type: 'funnel', step: 2, kind: 'lost' })).toEqual(['u2', 'u3', 'u4', 'u6']);
    expect(await uids(s, q, { type: 'funnel', step: 3, kind: 'reached' })).toEqual(['u1']);
  });

  it('留存阶段值：第 N 日的分子分母都只算已结束的日期', async () => {
    const e = (u: string, d: string) => track(u, 'play', `${d} 12:00:00`);
    // 12-17 新增 a b c d：次日留 a b；2 日留 a
    // 12-18 新增 e f：次日留 e；第 2 日是今天，未结束
    // 12-19 新增 g h：次日是今天，g 已经来过，但今天没结束，不进阶段值
    await s.send([
      ...['a', 'b', 'c', 'd'].map((u) => e(u, '2026-12-17')),
      ...['a', 'b'].map((u) => e(u, '2026-12-18')),
      e('a', '2026-12-19'),
      ...['e', 'f'].map((u) => e(u, '2026-12-18')),
      e('e', '2026-12-19'),
      e('f', '2026-12-20'),
      ...['g', 'h'].map((u) => e(u, '2026-12-19')),
      e('g', '2026-12-20'),
    ]);
    await s.drain();
    const q: RetentionQuery = {
      type: 'retention',
      initial: { event: 'play' },
      returning: { event: 'play' },
      range: abs('2026-12-17', '2026-12-19'),
      days: 3,
      newUserOnly: true,
    };
    const r = (await analyze(ctxOf(s), q)) as RetentionResult;
    expect(r.today).toBe(TODAY);
    expect(r.groups[0]!.rows).toEqual([
      { date: '2026-12-17', init: 4, values: [4, 2, 1, 0] },
      { date: '2026-12-18', init: 2, values: [2, 1, 1, null] },
      { date: '2026-12-19', init: 2, values: [2, 1, null, null] },
    ]);
    // 次日：(2+1)/(4+2)=50%，若按截图里错误的算法会是 (2+1)/8；2 日：1/4；3 日：没有已结束的日期
    expect(r.groups[0]!.stage).toEqual({ init: 8, num: [8, 3, 1, 0], den: [8, 6, 4, 0] });
    expect(await uids(s, q, { type: 'retention', day: 1 })).toEqual(['a', 'b', 'e']);
    expect(await uids(s, q, { type: 'retention', day: 1, kind: 'lost' })).toEqual(['c', 'd', 'f']);
    expect(await uids(s, q, { type: 'retention', date: '2026-12-19', day: 1 })).toEqual(['g']);
    expect(await uids(s, q, { type: 'retention', date: '2026-12-18', day: 'init' })).toEqual(['e', 'f']);
  });

  it('新用户按项目时区的自然日判断', async () => {
    // 北京时间 12-19 00:30 是 UTC 12-18；按北京时间属于 12-19 的新用户
    await s.send([track('tz1', 'tz_open', '2026-12-19 00:30:00'), track('tz1', 'tz_open', '2026-12-19 23:30:00')]);
    await s.drain();
    const q = (tzRange: [string, string]) =>
      ({ type: 'event', metrics: [{ event: 'tz_open', agg: 'total' }, { event: 'tz_open', agg: 'users' }], range: abs(...tzRange), interval: 'day', newUserOnly: true }) satisfies AnalysisQuery as AnalysisQuery;
    const r = (await analyze(ctxOf(s), q(['2026-12-18', '2026-12-19']))) as EventResult;
    expect(r.series.map((x) => x.values)).toEqual([[0, 2], [0, 1]]);
    s.meta.run('UPDATE projects SET timezone = ? WHERE id = ?', 'UTC', s.project.id);
    const u = (await analyze(ctxOf(s), q(['2026-12-18', '2026-12-19']))) as EventResult;
    expect(u.series.map((x) => x.values)).toEqual([[1, 0], [1, 0]]);
    s.meta.run('UPDATE projects SET timezone = ? WHERE id = ?', 'Asia/Shanghai', s.project.id);
  });
});

// ---------------- 与独立实现对比 ----------------

interface Ev {
  u: string;
  name: string;
  t: number;
  seq: number;
  day: string;
  level: number;
  pack: string | null;
}

const NAMES = ['enter_level', 'login', 'pay'];

function randomEvents(seed: number, users: number): { evs: Ev[]; raw: Record<string, unknown>[] } {
  const r = rng(seed);
  const evs: Ev[] = [];
  const raw: Record<string, unknown>[] = [];
  let seq = 0;
  for (let i = 0; i < users * 14; i++) {
    const u = 'r' + Math.floor(r() * users);
    const day = addDays('2026-12-12', Math.floor(r() * 9));
    // 分钟粒度并集中在少数时刻，制造大量同一时刻的事件和刚好等于窗口期的间隔
    const hh = r() < 0.3 ? 0 : Math.floor(r() * 24);
    const mm = Math.floor(r() * 6) * 10;
    const time = `${day} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000`;
    const t = parseWall(time)! - 8 * 3600_000;
    if (t > NOW) continue;
    const name = NAMES[Math.floor(r() * r() * 3)]!;
    const level = 1 + Math.floor(r() * 4);
    const pack = r() < 0.1 ? null : 'P' + Math.floor(r() * 3);
    evs.push({ u, name, t, seq: seq++, day, level, pack });
    raw.push(track(u, name, time, { level, ...(pack ? { pack } : {}) }));
  }
  return { evs, raw };
}

type Pred = (e: Ev) => boolean;

/** 直接按定义枚举：对每个步骤 1，贪心地找最早的后续步骤，取走得最远的。 */
function bruteFunnel(evs: Ev[], preds: Pred[], startDay: string, endDay: string, windowMs: number, first: Map<string, string>, newOnly: boolean) {
  const byUser = Map.groupBy(evs, (e) => e.u);
  const res: { u: string; level: number; group: string }[] = [];
  for (const [u, list] of byUser) {
    const sorted = [...list].sort((a, b) => a.t - b.t || a.seq - b.seq);
    const best = new Map<string, { level: number; at: number }>();
    sorted.forEach((s, i) => {
      if (!preds[0]!(s) || s.day < startDay || s.day > endDay) return;
      if (newOnly && first.get(u) !== s.day) return;
      let level = 1;
      for (let j = i + 1; j < sorted.length && level < preds.length; j++) {
        if (sorted[j]!.t - s.t > windowMs) break;
        if (preds[level]!(sorted[j]!)) level++;
      }
      const g = s.pack ?? NULL_LABEL;
      const b = best.get(g);
      if (!b) best.set(g, { level, at: i });
      else if (level > b.level) b.level = level;
    });
    if (!best.size) continue;
    // 走得最远的分组；一样远取步骤 1 最早出现的分组
    const [g, b] = [...best].sort((x, y) => y[1].level - x[1].level || x[1].at - y[1].at)[0]!;
    res.push({ u, level: b.level, group: g });
  }
  const count = (rows: typeof res) => preds.map((_, k) => rows.filter((x) => x.level >= k + 1).length);
  const groups = Object.fromEntries([...Map.groupBy(res, (x) => x.group)].map(([k, v]) => [k, count(v)]));
  return { overall: count(res), groups };
}

function bruteRetention(evs: Ev[], initP: Pred, retP: Pred, dates: string[], days: number, first: Map<string, string>, newOnly: boolean, group: ((e: Ev) => string) | null) {
  const rows = (g: string | null) =>
    dates.map((date) => {
      const init = new Set(evs.filter((e) => e.day === date && initP(e) && (!newOnly || first.get(e.u) === date) && (g === null || group!(e) === g)).map((e) => e.u));
      return {
        date,
        init: init.size,
        values: Array.from({ length: days + 1 }, (_, k) => {
          const d = addDays(date, k);
          if (d > TODAY) return null;
          return new Set(evs.filter((e) => e.day === d && retP(e) && init.has(e.u)).map((e) => e.u)).size;
        }),
      };
    });
  const stage = (rs: ReturnType<typeof rows>) => {
    const ks = Array.from({ length: days + 1 }, (_, k) => k);
    const done = (k: number) => rs.filter((r) => addDays(r.date, k) < TODAY);
    return {
      init: rs.reduce((n, r) => n + r.init, 0),
      num: ks.map((k) => done(k).reduce((n, r) => n + r.values[k]!, 0)),
      den: ks.map((k) => done(k).reduce((n, r) => n + r.init, 0)),
    };
  };
  const pack = (g: string | null) => {
    const r = rows(g);
    return { rows: r, stage: stage(r) };
  };
  const keys = group ? new Set(evs.filter((e) => initP(e)).map(group)) : [];
  return { overall: pack(null), groups: Object.fromEntries([...keys].map((g) => [g, pack(g)])) };
}

describe.each([1, 2, 3])('随机数据与独立实现一致（种子 %i）', (seed) => {
  let s: Stack;
  let evs: Ev[];
  const first = new Map<string, string>();
  beforeAll(async () => {
    s = await startStack();
    const d = randomEvents(seed, 250);
    evs = d.evs;
    for (const e of evs) if (!first.has(e.u) || e.day < first.get(e.u)!) first.set(e.u, e.day);
    // 分多批入库，让数据落在多个分片里
    for (let i = 0; i < d.raw.length; i += 700) {
      await s.send(d.raw.slice(i, i + 700));
      await s.drain();
    }
  });
  afterAll(() => s.close());

  const lv = (n: number): Pred => (e) => e.name === 'enter_level' && e.level === n;
  const named = (n: string): Pred => (e) => e.name === n;
  const funnels: [string, FunnelQuery['steps'], Pred[]][] = [
    ['关卡 1→2→3→4', [1, 2, 3, 4].map(levelStep), [1, 2, 3, 4].map(lv)],
    ['相同步骤重复', [{ event: 'enter_level' }, { event: 'enter_level' }, { event: 'enter_level' }], [named('enter_level'), named('enter_level'), named('enter_level')]],
    ['步骤条件互相重叠', [levelStep(1), { event: 'enter_level' }, { event: '*' }, levelStep(1)], [lv(1), named('enter_level'), () => true, lv(1)]],
    ['不同事件', [{ event: 'login' }, { event: 'enter_level' }, { event: 'pay' }], [named('login'), named('enter_level'), named('pay')]],
  ];
  const windows: [FunnelQuery['window'], number][] = [
    [{ value: 30, unit: 'minute' }, 1800_000],
    [{ value: 1, unit: 'day' }, 86400_000],
    [{ value: 7, unit: 'day' }, 7 * 86400_000],
  ];

  it.each(funnels)('漏斗：%s', async (_n, steps, preds) => {
    for (const [window, ms] of windows) {
      for (const newUserOnly of [false, true]) {
        const q: FunnelQuery = { type: 'funnel', steps, window, newUserOnly, range: abs('2026-12-13', '2026-12-18'), groupBy: { scope: 'event', name: 'pack' } };
        const want = bruteFunnel(evs, preds, '2026-12-13', '2026-12-18', ms, first, newUserOnly);
        const got = (await analyze(ctxOf(s), q)) as FunnelResult;
        const label = JSON.stringify({ window, newUserOnly });
        expect(got.groups[0]!.counts, label).toEqual(want.overall);
        expect(Object.fromEntries(got.groups.slice(1).map((g) => [g.key, g.counts])), label).toEqual(want.groups);
        const plain = (await analyze(ctxOf(s), { ...q, groupBy: undefined })) as FunnelResult;
        expect(plain.groups[0]!.counts, label + ' 不分组').toEqual(want.overall);
      }
    }
  });

  it('留存', async () => {
    const dates = Array.from({ length: 8 }, (_, i) => addDays('2026-12-13', i));
    const cases: [RetentionQuery['initial'], Pred, RetentionQuery['returning'], Pred][] = [
      [{ event: 'enter_level' }, named('enter_level'), { event: 'enter_level' }, named('enter_level')],
      [levelStep(1), lv(1), { event: 'login' }, named('login')],
      [{ event: '*' }, () => true, { event: 'pay' }, named('pay')],
    ];
    for (const [initial, ip, returning, rp] of cases) {
      for (const newUserOnly of [false, true]) {
        const q: RetentionQuery = { type: 'retention', initial, returning, days: 7, range: abs('2026-12-13', TODAY), newUserOnly, groupBy: { scope: 'event', name: 'pack' } };
        const got = (await analyze(ctxOf(s), q)) as RetentionResult;
        const want = bruteRetention(evs, ip, rp, dates, 7, first, newUserOnly, (e) => e.pack ?? NULL_LABEL);
        expect({ rows: got.groups[0]!.rows, stage: got.groups[0]!.stage }).toEqual(want.overall);
        for (const g of got.groups.slice(1)) expect({ rows: g.rows, stage: g.stage }).toEqual(want.groups[g.key]);
      }
    }
  });

  it('事件分析：次数、用户数、人均、求和，按天和合计', async () => {
    const got = (await analyze(ctxOf(s), {
      type: 'event',
      metrics: [
        { event: 'enter_level', agg: 'total' },
        { event: 'enter_level', agg: 'users' },
        { event: 'enter_level', agg: 'per_user' },
        { event: 'enter_level', agg: 'sum', prop: 'level' },
        { event: 'enter_level', agg: 'distinct', prop: 'level' },
      ],
      range: abs('2026-12-13', '2026-12-18'),
      interval: 'day',
      groupBy: [{ scope: 'event', name: 'pack' }],
    })) as EventResult;
    const inRange = evs.filter((e) => e.name === 'enter_level' && e.day >= '2026-12-13' && e.day <= '2026-12-18');
    const calc = (l: Ev[], m: number) => {
      const u = new Set(l.map((e) => e.u)).size;
      const sum = l.reduce((n, e) => n + e.level, 0);
      return [l.length, u, u ? l.length / u : 0, sum, new Set(l.map((e) => e.level)).size][m]!;
    };
    expect(got.series.length).toBe(5 * 4);
    for (const x of got.series) {
      const l = inRange.filter((e) => (e.pack ?? NULL_LABEL) === x.group[0]);
      expect(x.total).toBeCloseTo(calc(l, x.metric), 9);
      got.buckets.forEach((d, i) => expect(x.values[i]).toBeCloseTo(calc(l.filter((e) => e.day === d), x.metric), 9));
    }
  });

  it('首次上报日期与逐条计算一致', async () => {
    const rows = await s.rows<{ d: string; t: string }>(`SELECT _distinct_id d, toString(_first_time) t FROM users_${s.project.id} FINAL`);
    expect(rows.length).toBe(first.size);
    for (const r of rows) expect(dateInTz(Date.parse(r.t.replace(' ', 'T') + 'Z'), 'Asia/Shanghai')).toBe(first.get(r.d));
  });
});
