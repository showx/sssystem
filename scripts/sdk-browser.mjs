// 在真实 Chrome 里验证轻量 SDK：正常上报、断网缓存、刷新页面后补发、关闭页面前发送、多标签页互不影响。
import http from 'node:http';
import { chromium } from 'playwright';
import { ADMIN_URL, api, CHROME, drained, ensureProject, login, SERVER_URL, sleep } from './lib.mjs';

await login();
const project = await ensureProject('轻量 SDK 验证');
const browser = await chromium.launch({ executablePath: CHROME || undefined, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ timezoneId: 'Asia/Shanghai' });
const user = 'web_' + Date.now().toString(36);
const server = http.createServer((_, r) => r.setHeader('content-type', 'text/html').end(`<!doctype html><meta charset=utf-8><script src="${ADMIN_URL}/sdk/gda-sdk.min.js"></script>`));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const open = async () => {
  const p = await ctx.newPage();
  p.on('pageerror', (e) => console.log('页面报错', e.message));
  await start(p);
  return p;
};
const start = async (p) => {
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.evaluate(([appId, serverUrl, user]) => {
    window.sdk = new GDA.Analytics({ appId, serverUrl, flushInterval: 800 });
    sdk.login(user);
  }, [project.appId, SERVER_URL, user]);
};
const track = (p, step, n = 1) => p.evaluate(([step, n]) => { for (let i = 0; i < n; i++) sdk.track('web_step', { step, i }); }, [step, n]);

const a = await open();
await track(a, '正常', 3);
await sleep(1500);
await ctx.route(SERVER_URL + '/**', (r) => r.abort('internetdisconnected'));
await track(a, '断网', 60);
await sleep(2500);
const pending = await a.evaluate(() => sdk.pending);
const b = await open();
await track(b, '第二个标签页', 2);
await sleep(500);
await ctx.unroute(SERVER_URL + '/**');
await start(a);
await track(a, '刷新后', 2);
await sleep(4000);
await track(b, '关闭前', 2);
await b.close({ runBeforeUnload: true });
await sleep(1500);
await drained();
await sleep(1500);

const u = (await api('GET', `/projects/${project.id}/app-users?keyword=${user}`)).rows[0];
const ev = await api('GET', `/projects/${project.id}/app-users/${u.userId}/events?order=asc&limit=500`);
const got = {};
for (const e of ev.rows ?? ev) if (e.event === 'web_step') got[e.props.step] = (got[e.props.step] ?? 0) + 1;
const want = { 正常: 3, 断网: 60, 第二个标签页: 2, 刷新后: 2, 关闭前: 2 };
console.log('断网时本地缓存', pending, '条');
let bad = pending < 60 ? 1 : 0;
for (const [k, n] of Object.entries(want)) {
  if (got[k] !== n) bad++;
  console.log(got[k] === n ? '通过' : '失败', k, `应为 ${n} 条，入库 ${got[k] ?? 0} 条`);
}
await browser.close();
process.exit(bad ? 1 : 0);
