import { type AnalysisQuery, addDays, type DateRange, dateInTz, OVERALL, type ReportView, wallToUtc } from '@gda/shared';
import { Analytics, type Platform } from '@gda/sdk';
import { sleep } from '../common/log.ts';
import type { MetaDb } from '../common/metadb.ts';

const TZ = 'Asia/Shanghai';
const DAY = 86400_000;

export interface DemoOptions {
  collectorUrl: string;
  /** 含今天在内往前多少天 */
  days?: number;
  /** 每天新增用户数的倍数，1 表示每天约 430–620 人 */
  scale?: number;
  seed?: number;
  now?: number;
  progress?: (text: string) => void;
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GROUPS = [
  { id: 'demo-group-a', weight: 0.34, keep: 1.0, pass: 1.0 },
  { id: 'demo-group-b', weight: 0.31, keep: 1.04, pass: 1.012 },
  { id: '100001488', weight: 0.2, keep: 0.93, pass: 0.985 },
  { id: '100001502', weight: 0.15, keep: 0.97, pass: 0.99 },
];
const CHANNELS = [
  { id: '抖音信息流', weight: 0.42 },
  { id: '微信广告', weight: 0.27 },
  { id: '自然量', weight: 0.19 },
  { id: '好友分享', weight: 0.12 },
];
const DEVICES = [
  { id: 'Redmi K70', weight: 0.2, os: 'Android', brand: 'Xiaomi' },
  { id: 'HUAWEI Mate 60', weight: 0.22, os: 'HarmonyOS', brand: 'HUAWEI' },
  { id: 'OPPO Reno12', weight: 0.18, os: 'Android', brand: 'OPPO' },
  { id: 'vivo S19', weight: 0.14, os: 'Android', brand: 'vivo' },
  { id: 'iPhone 15', weight: 0.26, os: 'iOS', brand: 'Apple' },
];
/** 新用户进到第 N 关之后，继续进到第 N+1 关的比例。第 5 关明显偏低，用来演示关卡流失。 */
const NEXT_LEVEL = [0.952, 0.958, 0.945, 0.858, 0.938, 0.957, 0.968];
const RETAIN = [0.224, 0.167, 0.155, 0.145, 0.135, 0.132, 0.129, 0.12, 0.112, 0.105, 0.1, 0.096, 0.093, 0.09];

function pick<T extends { weight: number }>(r: () => number, list: T[]): T {
  let x = r() * list.reduce((n, i) => n + i.weight, 0);
  for (const i of list) if ((x -= i.weight) < 0) return i;
  return list[0]!;
}

function memoryPlatform(props: Record<string, unknown>): Platform {
  const store = new Map<string, string>();
  return {
    name: 'demo',
    get: (k) => store.get(k) ?? null,
    set: (k, v) => void store.set(k, v),
    remove: (k) => void store.delete(k),
    request: (url, body, timeout, done) => {
      fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(timeout) }).then(
        async (r) => done(r.status, await r.text()),
        () => done(0, ''),
      );
    },
    props: () => props,
  };
}

/** 模拟一个玩家的全部行为，经 SDK 写进它自己的发送队列。返回 SDK 实例。 */
function simulate(r: () => number, n: number, installDay: string, now: number, appId: string, serverUrl: string): Analytics | null {
  const group = pick(r, GROUPS);
  const channel = pick(r, CHANNELS);
  const device = pick(r, DEVICES);
  const today = dateInTz(now, TZ);
  // 一天里的活跃高峰在中午和晚上
  const clock = () => {
    const x = r();
    const h = x < 0.12 ? 7 + r() * 4 : x < 0.38 ? 11 + r() * 3.5 : x < 0.55 ? 14.5 + r() * 4 : 18.5 + r() * 5;
    return h * 3600_000;
  };
  const at = (day: string) => wallToUtc(Date.parse(day + 'T00:00:00Z') + clock(), TZ);

  let t = at(installDay);
  if (t >= now) return null;
  const sdk = new Analytics({
    appId,
    serverUrl,
    batchSize: 1000,
    maxQueue: 100_000,
    flushInterval: 3600_000,
    platform: memoryPlatform({
      '#os': device.os,
      '#manufacturer': device.brand,
      '#device_model': device.id,
      '#mp_platform': channel.id === '抖音信息流' ? 'douyin' : 'wechat',
      '#app_version': installDay < addDays(today, -7) ? '1.3.0' : '1.4.0',
      '#network_type': r() < 0.7 ? 'WIFI' : '5G',
    }),
  });
  sdk.identify(`guest_${n.toString(36).padStart(5, '0')}${Math.floor(r() * 1296).toString(36).padStart(2, '0')}`);
  sdk.setSuperProperties({ channel: channel.id, level_group: group.id });

  const send = (event: string, props: Record<string, unknown> = {}) => {
    if (t < now) sdk.track(event, props, new Date(t));
  };
  const step = (minSec: number, maxSec: number) => (t += Math.floor((minSec + r() * (maxSec - minSec)) * 1000));

  let level = 1;
  let maxLevel = 0;
  let account = '';
  let paid = 0;
  const bindAccount = () => {
    if (account || r() > 0.4) return;
    account = `player_${100000 + n}`;
    sdk.login(account);
    send('login', { login_type: r() < 0.8 ? '微信授权' : '手机号' });
  };
  /** 玩当前关卡，返回是否过关 */
  const play = (): boolean => {
    const hard = level % 5 === 0;
    send('enter_level', { level, difficulty: hard ? '困难' : '普通' });
    maxLevel = Math.max(maxLevel, level);
    if (r() < 0.12) {
      step(10, 60);
      send('use_item', { level, item: ['提示', '撤销', '炸弹'][Math.floor(r() * 3)] });
    }
    const duration = Math.round((hard ? 70 : 35) + r() * 90);
    t += duration * 1000;
    if (r() < (hard ? 0.62 : 0.86)) {
      send('level_complete', { level, duration, stars: 1 + Math.floor(r() * 3) });
      if (r() < 0.35) {
        step(2, 8);
        send('ad_show', { placement: '过关双倍奖励', ad_type: '激励视频', revenue: Math.round((0.03 + r() * 0.12) * 10000) / 10000 });
      }
      level++;
      return true;
    }
    send('level_fail', { level, duration, reason: r() < 0.7 ? '没有可放置的位置' : '主动退出' });
    return false;
  };

  // 首日：按预设的比例逐关流失
  sdk.trackFirst('first_open', { from: channel.id }, sdk.getDistinctId(), new Date(t));
  sdk.userSetOnce({ first_channel: channel.id, register_date: installDay });
  send('app_start');
  step(3, 20);
  for (let k = 0; ; k++) {
    let tries = 0;
    while (!play() && tries++ < 4) step(4, 30);
    if (level === k + 1) level++;
    step(4, 40);
    if (k === 1) bindAccount();
    const p = (NEXT_LEVEL[k] ?? 0.93) * group.pass;
    if (r() > p) break;
  }

  const love = Math.exp((r() + r() + r() - 1.5) * 0.7);
  for (let d = 1; addDays(installDay, d) <= today; d++) {
    const p = (RETAIN[d - 1] ?? 0.086) * love * group.keep;
    if (r() > p) continue;
    t = at(addDays(installDay, d));
    send('app_start');
    step(3, 15);
    bindAccount();
    for (let k = 0, m = 3 + Math.floor(r() * 9); k < m; k++) {
      play();
      step(4, 40);
    }
    if (r() < 0.05 * love) {
      const [product, amount] = ([['去广告月卡', 18], ['道具礼包', 6], ['新手礼包', 1], ['豪华礼包', 68]] as const)[Math.floor(r() * 4)]!;
      send('pay_success', { product, amount });
      if (t < now) {
        paid += amount;
        sdk.userAdd({ total_pay: amount });
      }
    }
  }
  sdk.userSet({ max_level: maxLevel, ...(account ? { nickname: `玩家${100000 + n}` } : {}), ...(paid ? { is_payer: true } : {}) });
  return sdk;
}

const EVENT_NAMES: Record<string, string> = {
  app_start: '启动游戏',
  first_open: '首次打开',
  login: '登录',
  enter_level: '进入关卡',
  level_complete: '通过关卡',
  level_fail: '关卡失败',
  use_item: '使用道具',
  ad_show: '广告展示',
  pay_success: '付费成功',
};
const PROP_NAMES: Record<string, string> = {
  level: '关卡',
  level_group: '关卡分组',
  channel: '渠道',
  difficulty: '难度',
  duration: '用时（秒）',
  stars: '星级',
  reason: '失败原因',
  item: '道具',
  placement: '广告位',
  ad_type: '广告类型',
  revenue: '广告收入（元）',
  product: '商品',
  amount: '付费金额（元）',
  login_type: '登录方式',
  from: '来源',
  first_channel: '首次渠道',
  register_date: '注册日期',
  max_level: '最高关卡',
  total_pay: '累计付费（元）',
  nickname: '昵称',
  is_payer: '是否付费',
};

async function waitIngested(collectorUrl: string, progress: (t: string) => void) {
  for (;;) {
    const h = (await (await fetch(collectorUrl + '/health')).json()) as { backlogBytes: number };
    if (h.backlogBytes === 0) return;
    progress(`等待入库，还剩 ${(h.backlogBytes / 1024 / 1024).toFixed(1)} MB`);
    await sleep(1000);
  }
}

/** 创建演示项目：事件全部经 SDK 和上报接口进入系统，只有报表、看板这类配置直接写元数据库。 */
export async function createDemo(meta: MetaDb, o: DemoOptions): Promise<{ projectId: number; dashboardId: number; users: number; events: number }> {
  const now = o.now ?? Date.now();
  const days = o.days ?? 21;
  const progress = o.progress ?? (() => {});
  const today = dateInTz(now, TZ);
  const start = addDays(today, -(days - 1));
  const reachable = await fetch(o.collectorUrl + '/health', { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
  if (!reachable) throw new Error('连不上上报接口：' + o.collectorUrl + '，请先确认它已启动');
  const project = meta.createProject('方块数独（演示数据）', TZ, { isDemo: true });
  const r = rng(o.seed ?? 20261231);

  const plan: { n: number; day: string }[] = [];
  for (let i = 0; i < days; i++) {
    const day = addDays(start, i);
    const weekend = [0, 6].includes(new Date(day + 'T00:00:00Z').getUTCDay());
    const count = Math.round((430 + r() * 130 + (weekend ? 60 : 0)) * (o.scale ?? 1));
    for (let k = 0; k < count; k++) plan.push({ n: plan.length, day });
  }

  let users = 0;
  let events = 0;
  let next = 0;
  const lane = async () => {
    while (next < plan.length) {
      const { n, day } = plan[next++]!;
      const sdk = simulate(r, n, day, now, project.appId, o.collectorUrl);
      if (!sdk) continue;
      users++;
      events += sdk.pending;
      // 触发频率限制时 SDK 会保留数据，稍等再发
      for (let fails = 0; sdk.pending; ) {
        await sdk.flush();
        if (!sdk.pending) break;
        if (++fails > 60) throw new Error('上报一直失败，请确认上报接口已启动：' + o.collectorUrl);
        await sleep(500);
      }
      if (users % 1000 === 0) progress(`已上报 ${users} 个用户，${events} 条数据`);
    }
  };
  await Promise.all(Array.from({ length: 16 }, lane));

  // 几条不合格的数据，用来展示「异常数据」页
  const bad = new Analytics({ appId: project.appId, serverUrl: o.collectorUrl, flushInterval: 3600_000, platform: memoryPlatform({ '#os': 'Android' }) });
  bad.identify('guest_debug');
  bad.setSuperProperties({ channel: '自然量', level_group: 'demo-group-a' });
  const recent = (min: number) => new Date(now - min * 60_000);
  bad.track('level-complete', { level: 3 }, recent(9));
  bad.track('enter_level', { level: '第三关' }, recent(8));
  bad.track('pay_success', { amount: '6元', product: '道具礼包' }, recent(7));
  bad.track('enter_level', { level: 1, 'bad key': 1 }, recent(6));
  bad.track('app_start', {}, new Date(now + 30 * DAY));
  await bad.flush();
  await waitIngested(o.collectorUrl, progress);

  for (const [k, v] of Object.entries(EVENT_NAMES)) meta.run('UPDATE meta_events SET display_name = ? WHERE project_id = ? AND name = ?', v, project.id, k);
  for (const [k, v] of Object.entries(PROP_NAMES)) meta.run('UPDATE meta_props SET display_name = ? WHERE project_id = ? AND name = ?', v, project.id, k);

  const owner = meta.get<{ id: number }>("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id ?? 0;
  const report = (name: string, query: AnalysisQuery, view: ReportView, description = '') =>
    meta.run('INSERT INTO reports(project_id, name, description, query, view, owner_id, updated_at) VALUES(?,?,?,?,?,?,?)', project.id, name, description, JSON.stringify(query), JSON.stringify(view), owner, Date.now()).id;
  const rel = (a: number, b: number): DateRange => ({ start: { type: 'rel', days: a }, end: { type: 'rel', days: b } });
  const ev = (name: string) => ({ scope: 'event' as const, name });

  const dashboardId = meta.tx(() => {
    const folder = meta.run("INSERT INTO folders(project_id, name, space, owner_id, sort) VALUES(?, '方块数独', 'project', ?, 1)", project.id, owner).id;
    const board = (name: string, sort: number, cards: [number, number, number, number, number][]) => {
      const { id } = meta.run("INSERT INTO dashboards(project_id, name, space, folder_id, owner_id, sort) VALUES(?, ?, 'project', ?, ?, ?)", project.id, name, folder, owner, sort);
      for (const [rid, x, y, w, h] of cards) meta.run('INSERT INTO cards(dashboard_id, report_id, x, y, w, h) VALUES(?,?,?,?,?,?)', id, rid, x, y, w, h);
      return id;
    };
    const funnel = report(
      '新用户关卡流失-方块数独',
      {
        type: 'funnel',
        steps: Array.from({ length: 8 }, (_, i) => ({ event: 'enter_level', filter: { relation: 'and', items: [{ prop: ev('level'), op: 'eq', values: [i + 1] }] } })),
        range: rel(2, 0),
        window: { value: 1, unit: 'day' },
        newUserOnly: true,
        groupBy: ev('level_group'),
      },
      { chart: 'funnel', visibleGroups: [OVERALL, 'demo-group-a', 'demo-group-b'] },
      '每一步都是「进入关卡」，用「关卡 = N」区分',
    );
    const retention = report(
      '新用户留存-方块数独',
      { type: 'retention', initial: { event: 'enter_level' }, returning: { event: 'enter_level' }, range: { start: { type: 'abs', date: start }, end: { type: 'rel', days: 1 } }, days: 7, newUserOnly: true, groupBy: ev('level_group') },
      { chart: 'retention_table' },
    );
    const main = board('方块数独', 1, [
      [funnel, 0, 0, 24, 9],
      [retention, 0, 9, 24, 13],
    ]);
    const active = report('每日活跃与新增', { type: 'event', metrics: [{ event: '*', agg: 'users', label: '活跃用户' }, { event: 'first_open', agg: 'users', label: '新增用户' }], range: rel(13, 0), interval: 'day' }, { chart: 'line' });
    const ads = report('广告收入（按渠道）', { type: 'event', metrics: [{ event: 'ad_show', agg: 'sum', prop: 'revenue' }], range: rel(13, 0), interval: 'day', groupBy: [ev('channel')] }, { chart: 'bar' });
    const pay = report('付费概况', { type: 'event', metrics: [{ event: 'pay_success', agg: 'sum', prop: 'amount', label: '付费金额（元）' }, { event: 'pay_success', agg: 'users', label: '付费用户' }, { event: 'pay_success', agg: 'total', label: '付费次数' }], range: rel(13, 0), interval: 'total' }, { chart: 'number' });
    const channel = report('新增用户渠道分布', { type: 'event', metrics: [{ event: 'first_open', agg: 'users' }], range: rel(13, 0), interval: 'total', groupBy: [ev('channel')] }, { chart: 'pie' });
    board('运营日报', 2, [
      [active, 0, 0, 14, 9],
      [channel, 14, 0, 10, 9],
      [pay, 0, 9, 24, 5],
      [ads, 0, 14, 24, 9],
    ]);
    return main;
  });
  return { projectId: project.id, dashboardId, users, events };
}
