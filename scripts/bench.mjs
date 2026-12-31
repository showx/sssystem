// 压测：接收和入库速率，以及三种分析的查询耗时。会写入大量数据，用单独的部署跑，见 docs/verification.md。
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const DAYS = 30;
const LEVELS = 12;
const pad = (n, w = 2) => String(n).padStart(w, '0');
const fmt = (ms) => {
  const d = new Date(ms + 8 * 3600_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
};

/** 一个玩家若干天的事件，平均约 60 条，每条带 13 个属性。 */
function* events(id) {
  const now = Date.now();
  const install = now - Math.floor(Math.random() * DAYS) * 86400_000 - Math.random() * 20_000_000;
  const base = { '#os': ['Android', 'iOS', 'HarmonyOS'][id % 3], '#device_model': 'model_' + (id % 40), '#lib': 'bench', '#app_version': '1.' + (id % 5), '#network_type': 'WIFI', '#zone_offset': 8, '#screen_width': 1080, '#screen_height': 2400, channel: 'ch_' + (id % 6), level_group: 'g_' + (id % 4) };
  for (let d = 0; d < DAYS; d++) {
    let t = install + d * 86400_000;
    if (t > now || (d && Math.random() > 0.35 / Math.sqrt(d))) continue;
    for (let l = 1; l <= LEVELS; l++) {
      for (const e of ['enter_level', 'level_complete']) {
        t += 20_000 + Math.random() * 40_000;
        if (t < now) yield { '#type': 'track', '#event_name': e, '#time': fmt(t), '#uuid': randomUUID(), '#distinct_id': 'b_' + id, '#account_id': id % 3 ? '' : 'acc_' + id, properties: { ...base, level: l, duration: Math.floor(Math.random() * 90), stars: id % 4 } };
      }
      if (Math.random() > 0.93) break;
    }
  }
}

if (!isMainThread) {
  const { url, appId, total, batch, lanes, offset, step } = workerData;
  let id = offset;
  let made = 0;
  let it = events(id);
  const next = () => {
    for (;;) {
      const r = it.next();
      if (!r.done) return r.value;
      it = events((id += step));
    }
  };
  let bytes = 0;
  let retries = 0;
  const lat = [];
  const lane = async () => {
    while (made < total) {
      made += batch;
      const body = JSON.stringify({ '#app_id': appId, data: Array.from({ length: batch }, next) });
      bytes += body.length;
      for (;;) {
        const t0 = performance.now();
        const ok = await fetch(url + '/sync_xcx', { method: 'POST', body }).then(async (r) => (await r.json()).code === 0, () => false);
        lat.push(performance.now() - t0);
        if (ok) break;
        retries++;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  };
  await Promise.all(Array.from({ length: lanes }, lane));
  parentPort.postMessage({ made, bytes, retries, lat });
} else {
  const { api, drained, ensureProject, login, SERVER_URL, sql } = await import('./lib.mjs');
  await login();
  const project = await ensureProject('压测');
  let offset = Date.now() % 1e9;
  const load = async (total, batch, lanes) => {
    const workers = 2;
    const t0 = performance.now();
    const out = await Promise.all(
      Array.from({ length: workers }, (_, i) => new Promise((res, rej) => {
        const w = new Worker(new URL(import.meta.url), { workerData: { url: SERVER_URL, appId: project.appId, total: total / workers, batch, lanes: lanes / workers, offset: offset + i, step: workers } });
        w.on('message', res).on('error', rej);
      })),
    );
    offset += 10_000_000;
    const accept = (performance.now() - t0) / 1000;
    await drained(1800_000);
    const all = (performance.now() - t0) / 1000;
    const n = out.reduce((a, o) => a + o.made, 0);
    const lat = out.flatMap((o) => o.lat).sort((a, b) => a - b);
    const p = (q) => lat[Math.floor(lat.length * q)].toFixed(0);
    console.log(`每请求 ${batch} 条、${lanes} 并发：${n} 条，接收 ${Math.round(n / accept)} 条/秒（${Math.round(n / batch / accept)} 请求/秒），含入库 ${Math.round(n / all)} 条/秒；应答 P50 ${p(0.5)} ms、P99 ${p(0.99)} ms；每条 ${Math.round(out.reduce((a, o) => a + o.bytes, 0) / n)} 字节；重发 ${out.reduce((a, o) => a + o.retries, 0)}`);
  };
  const range = { start: { type: 'rel', days: DAYS - 1 }, end: { type: 'rel', days: 0 } };
  const ev = (name) => ({ scope: 'event', name });
  const lv = (n) => ({ event: 'enter_level', filter: { relation: 'and', items: [{ prop: ev('level'), op: 'eq', values: [n] }] } });
  const queries = {
    '事件分析（30 天按天，次数和人数，按渠道分组）': { type: 'event', metrics: [{ event: 'enter_level', agg: 'total' }, { event: 'enter_level', agg: 'users' }], range, interval: 'day', groupBy: [ev('channel')] },
    '漏斗（30 天，8 步，窗口 1 天，按关卡分组）': { type: 'funnel', steps: [1, 2, 3, 4, 5, 6, 7, 8].map(lv), range, window: { value: 1, unit: 'day' }, groupBy: ev('level_group') },
    '新用户漏斗（最近 3 天，8 步，按关卡分组）': { type: 'funnel', steps: [1, 2, 3, 4, 5, 6, 7, 8].map(lv), range: { start: { type: 'rel', days: 2 }, end: { type: 'rel', days: 0 } }, window: { value: 1, unit: 'day' }, newUserOnly: true, groupBy: ev('level_group') },
    '新用户留存（30 天，7 日，按关卡分组）': { type: 'retention', initial: { event: 'enter_level' }, returning: { event: 'enter_level' }, range, days: 7, newUserOnly: true, groupBy: ev('level_group') },
  };
  const measure = async () => {
    const [n, users, size] = sql(`SELECT count(), uniqExact(_user_id), (SELECT formatReadableSize(sum(bytes_on_disk)) FROM system.parts WHERE active AND table = 'events_${project.id}') FROM events_${project.id}`).split('\t');
    console.log(`\n库里 ${n} 条事件、${users} 个用户，磁盘占用 ${size}`);
    for (const [name, q] of Object.entries(queries)) {
      const ms = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        await api('POST', `/projects/${project.id}/query`, q);
        ms.push(performance.now() - t0);
      }
      const first = ms[0];
      ms.sort((a, b) => a - b);
      console.log(`${name}：中位 ${Math.round(ms[2])} ms，首次 ${Math.round(first)} ms`);
    }
  };
  console.log(`机器：${os.cpus()[0].model}，${os.cpus().length} 核，内存 ${(os.totalmem() / 1024 ** 3).toFixed(0)} GB；压测程序和服务在同一台机器上\n`);
  await load(20_000, 1, 64);
  await load(180_000, 10, 64);
  await load(800_000, 50, 32);
  await measure();
  await load(Number(process.env.MORE ?? 4_000_000), 50, 32);
  await measure();
  process.exit(0);
}
