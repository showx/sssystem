// 故障恢复验证：持续上报的同时停掉 ClickHouse、强杀上报服务，最后核对「已确认接收的数据不丢、不重」。
// 会真的停止和重启 compose 里的容器，只在测试环境运行。
import { randomUUID } from 'node:crypto';
import { compose, drained, ensureProject, login, SERVER_URL, sleep, sql } from './lib.mjs';

await login();
const project = await ensureProject('故障恢复验证');
const table = `events_${project.id}`;
const acked = new Set();
const t0 = Date.now();
let sending = true;
let retries = 0;

const fmt = (d) => new Date(d + 8 * 3600_000).toISOString().replace('T', ' ').slice(0, 23);
async function lane(n) {
  while (sending) {
    const data = Array.from({ length: 20 }, () => ({ '#type': 'track', '#event_name': 'tick', '#distinct_id': `r_${n}`, '#time': fmt(Date.now()), '#uuid': randomUUID(), properties: { n } }));
    const body = JSON.stringify({ '#app_id': project.appId, data });
    // 和 SDK 一样：没有拿到成功应答就用同一批 #uuid 重发
    for (;;) {
      const ok = await fetch(SERVER_URL + '/sync_xcx', { method: 'POST', body, signal: AbortSignal.timeout(5000) }).then((r) => r.json()).then((j) => j.code === 0, () => false);
      if (ok) break;
      retries++;
      await sleep(200);
    }
    for (const d of data) acked.add(d['#uuid']);
    await sleep(40);
  }
}
const lanes = Array.from({ length: 8 }, (_, i) => lane(i));
const step = async (name, fn, wait) => {
  const before = acked.size;
  fn();
  await sleep(wait);
  console.log(`${name}：期间确认接收 ${acked.size - before} 条`);
};
await sleep(3000);
await step('停止 ClickHouse 15 秒', () => compose('stop', '-t', '1', 'clickhouse'), 15_000);
await step('ClickHouse 停机期间强杀上报服务再启动', () => (compose('kill', '-s', 'KILL', 'collector'), compose('up', '-d', '--no-deps', 'collector')), 8000);
await step('恢复 ClickHouse', () => compose('start', 'clickhouse'), 10_000);
for (let i = 1; i <= 4; i++) await step(`写入过程中强杀上报服务，第 ${i} 次`, () => (compose('kill', '-s', 'KILL', 'collector'), compose('up', '-d', '--no-deps', 'collector')), 4000 + i * 370);
await step('写入过程中强杀 ClickHouse 再启动', () => (compose('kill', '-s', 'KILL', 'clickhouse'), compose('up', '-d', '--no-deps', 'clickhouse')), 10_000);
sending = false;
await Promise.all(lanes);
await drained();

const inDb = sql(`SELECT _uuid FROM ${table} WHERE _server_time >= toDateTime64(${t0 / 1000}, 3)`).split('\n');
const distinct = new Set(inDb);
const lost = [...acked].filter((u) => !distinct.has(u)).length;
console.log(`\n确认接收 ${acked.size} 条，客户端重发 ${retries} 次`);
console.log(`入库 ${inDb.length} 条，其中不重复 ${distinct.size} 条`);
console.log(`丢失 ${lost} 条，重复 ${inDb.length - distinct.size} 条`);
process.exit(lost || inDb.length !== distinct.size ? 1 : 0);
