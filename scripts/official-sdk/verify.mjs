// 用官方 SDK 向正在运行的系统真实上报，再从管理端接口读回来逐项核对。用法见同目录 README.md。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { api, CHROME, ensureProject, login, SERVER_URL, sleep } from '../lib.mjs';

const here = import.meta.dirname;
const { SDK_ROOT = path.join(here, '.sdk-cache'), ONLY } = process.env;
const run = Date.now().toString(36);
// SDK 把日期属性写成设备本地时间，固定时区后预期值才确定
const env = { ...process.env, SERVER_URL, TZ: 'Asia/Shanghai' };

function sh(cmd, args, extra, cwd = here) {
  const r = spawnSync(cmd, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 180_000 });
  if (r.status !== 0) throw new Error(`${cmd} 退出码 ${r.status}\n${(r.stdout + r.stderr).slice(-1500)}`);
}

/** 官方 SDK 不随本仓库分发。缺文件时从 GitHub、npm、Maven Central 下载到 SDK_ROOT。 */
function ensureOfficialSdks() {
  fs.mkdirSync(SDK_ROOT, { recursive: true });
  const clone = (name) => {
    const dir = path.join(SDK_ROOT, name);
    if (!fs.existsSync(dir)) sh('git', ['clone', '--depth', '1', `https://github.com/ThinkingDataAnalytics/${name}.git`, dir], {}, SDK_ROOT);
  };
  for (const name of ['mp-sdk', 'python-sdk', 'go-sdk', 'java-sdk']) clone(name);

  const unpack = (pkg, version) => {
    const destName = `${pkg}-${version}`;
    const dest = path.join(SDK_ROOT, destName);
    if (fs.existsSync(path.join(dest, 'package'))) return dest;
    fs.mkdirSync(dest, { recursive: true });
    sh('npm', ['pack', `${pkg}@${version}`], {}, SDK_ROOT);
    sh('tar', ['xzf', path.join(SDK_ROOT, `${destName}.tgz`), '-C', dest], {}, SDK_ROOT);
    return dest;
  };
  unpack('thinkingdata-browser', '2.7.3');
  const nodeDir = unpack('thinkingdata-node', '1.5.0');
  if (!fs.existsSync(path.join(nodeDir, 'package/node_modules'))) {
    sh('npm', ['install', '--omit=dev'], {}, path.join(nodeDir, 'package'));
  }

  const mpDir = path.join(SDK_ROOT, 'mp-sdk');
  const mpBuilt = ['tdanalytics.mg.wx.js', 'tdanalytics.mg.tt.js', 'tdanalytics.wx.js', 'tdanalytics.mg.cocoscreator.js']
    .every((f) => fs.existsSync(path.join(mpDir, 'build', f)));
  if (!mpBuilt) {
    if (!fs.existsSync(path.join(mpDir, 'node_modules'))) sh('npm', ['install', '--ignore-scripts'], {}, mpDir);
    fs.writeFileSync(path.join(mpDir, '.babelrc'), '{"presets":[["@babel/preset-env",{"modules":false}]]}\n');
    for (const build of ['WECHAT_MG', 'TOUTIAO_MG', 'WECHAT_MP', 'COCOSCREATOR_MG']) {
      sh('npx', ['rollup', '-c'], { BUILD: build, npm_package_version: '3.8.2' }, mpDir);
    }
  }

  sh('go', ['mod', 'tidy'], {}, path.join(SDK_ROOT, 'go-sdk'));

  const javaOut = path.join(SDK_ROOT, 'java-out');
  fs.mkdirSync(javaOut, { recursive: true });
  for (const jarPath of [
    'com/alibaba/fastjson2/fastjson2/2.0.64/fastjson2-2.0.64.jar',
    'org/apache/httpcomponents/httpclient/4.5.13/httpclient-4.5.13.jar',
    'org/apache/httpcomponents/httpcore/4.4.13/httpcore-4.4.13.jar',
    'commons-logging/commons-logging/1.2/commons-logging-1.2.jar',
    'commons-codec/commons-codec/1.11/commons-codec-1.11.jar',
  ]) {
    const dest = path.join(javaOut, path.basename(jarPath));
    if (!fs.existsSync(dest)) sh('curl', ['-sSfL', '-o', dest, `https://repo1.maven.org/maven2/${jarPath}`], {}, javaOut);
  }
}

ensureOfficialSdks();

await login();
const project = await ensureProject('官方 SDK 上报验证');
env.APP_ID = project.appId;

let browser;
async function web(o, { file, global, mini, init, leave }) {
  browser ??= await chromium.launch({ executablePath: CHROME || undefined, args: ['--no-sandbox'] });
  const server = http.createServer((q, s) => {
    const f = q.url === '/sdk.js' ? file : q.url === '/scenario.js' ? path.join(here, 'scenario.js') : path.join(here, 'web.html');
    s.setHeader('content-type', f.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8');
    s.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const page = await (await browser.newContext({ timezoneId: 'Asia/Shanghai' })).newPage();
  const sent = new Set();
  page.on('request', (q) => q.url().startsWith(SERVER_URL) && sent.add(`${q.method()} ${new URL(q.url()).pathname}`));
  page.on('pageerror', (e) => console.log('  页面报错', e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  if (mini) await page.evaluate(() => (window.module = { exports: {} }));
  await page.addScriptTag({ url: '/sdk.js' });
  await page.evaluate(
    async ({ global, mini, conf, o, leave }) => {
      const T = mini ? (window.module.exports.default ?? window.module.exports) : window[global];
      T.init(conf);
      window.T = T;
      await window.runScenario(T, { ...o, mini, noFlush: leave, gap: 120 });
    },
    { global, mini, conf: { appId: project.appId, serverUrl: SERVER_URL, ...init }, o, leave },
  );
  // 批量模式下队列里剩的数据，在离开页面时由 SDK 用 sendBeacon 发出
  if (leave) await page.goto(`http://127.0.0.1:${server.address().port}/?next`);
  await page.waitForTimeout(2500);
  await page.context().close();
  server.close();
  return [...sent].join('，');
}

const browserSdk = path.join(SDK_ROOT, 'thinkingdata-browser-2.7.3/package/thinkingdata.umd.min.js');
const mp = (f) => path.join(SDK_ROOT, 'mp-sdk/build', f);
const node = path.join(SDK_ROOT, 'thinkingdata-node-1.5.0/package');
const goDir = path.join(SDK_ROOT, 'go-sdk');
const jar = path.join(SDK_ROOT, 'java-out');
const cases = {
  'Web 2.7.3 图片（默认）': (o) => web(o, { file: browserSdk, global: 'thinkingdata', init: {} }),
  'Web 2.7.3 ajax': (o) => web(o, { file: browserSdk, global: 'thinkingdata', init: { send_method: 'ajax' } }),
  'Web 2.7.3 批量': (o) => web(o, { file: browserSdk, global: 'thinkingdata', init: { send_method: 'ajax', batch: true } }),
  'Web 2.7.3 批量，离开页面时补发': (o) => web(o, { file: browserSdk, global: 'thinkingdata', init: { send_method: 'ajax', batch: { size: 10, interval: 60_000 } }, leave: true }),
  'Web 2.7.3 beacon': (o) => web(o, { file: browserSdk, global: 'thinkingdata', init: { send_method: 'beacon' } }),
  'Web 2.7.3 debug': (o) => web(o, { file: browserSdk, global: 'thinkingdata', init: { mode: 'debug' } }),
  'Cocos Creator 3.8.2（浏览器平台）': (o) => web(o, { file: mp('tdanalytics.mg.cocoscreator.js'), mini: true, init: {} }),
  '微信小游戏 3.8.2': (o) => sh('node', ['mini.cjs'], { ...o, SDK_FILE: mp('tdanalytics.mg.wx.js'), PLATFORM: 'wx' }),
  '微信小游戏 3.8.2 批量': (o) => sh('node', ['mini.cjs'], { ...o, SDK_FILE: mp('tdanalytics.mg.wx.js'), PLATFORM: 'wx', OPTIONS: '{"enableBatch":true}' }),
  '微信小游戏 3.8.2 debug': (o) => sh('node', ['mini.cjs'], { ...o, SDK_FILE: mp('tdanalytics.mg.wx.js'), PLATFORM: 'wx', OPTIONS: '{"debugMode":"debug"}' }),
  '微信小程序 3.8.2': (o) => sh('node', ['mini.cjs'], { ...o, SDK_FILE: mp('tdanalytics.wx.js'), PLATFORM: 'wx' }),
  '抖音小游戏 3.8.2': (o) => sh('node', ['mini.cjs'], { ...o, SDK_FILE: mp('tdanalytics.mg.tt.js'), PLATFORM: 'tt' }),
  'Node 1.5.0 批量（gzip）': (o) => sh('node', ['node.cjs'], { ...o, SDK_DIR: node, MODE: 'batch' }),
  'Node 1.5.0 异步批量': (o) => sh('node', ['node.cjs'], { ...o, SDK_DIR: node, MODE: 'async' }),
  'Node 1.5.0 debug': (o) => sh('node', ['node.cjs'], { ...o, SDK_DIR: node, MODE: 'debug' }),
  'Python 批量（gzip）': (o) => sh('python3', ['python.py'], { ...o, SDK_DIR: path.join(SDK_ROOT, 'python-sdk'), MODE: 'batch' }),
  'Python 异步批量': (o) => sh('python3', ['python.py'], { ...o, SDK_DIR: path.join(SDK_ROOT, 'python-sdk'), MODE: 'async' }),
  'Python debug': (o) => sh('python3', ['python.py'], { ...o, SDK_DIR: path.join(SDK_ROOT, 'python-sdk'), MODE: 'debug' }),
  'Go 批量（gzip）': (o) => (goPrepare(), sh('go', ['run', './verify'], { ...o, MODE: 'batch' }, goDir)),
  'Go debug': (o) => (goPrepare(), sh('go', ['run', './verify'], { ...o, MODE: 'debug' }, goDir)),
  'Java 批量（gzip）': (o) => (javaPrepare(), sh('java', ['-cp', `${jar}/classes:${jar}/*`, 'Verify'], { ...o, MODE: 'batch' })),
  'Java debug': (o) => (javaPrepare(), sh('java', ['-cp', `${jar}/classes:${jar}/*`, 'Verify'], { ...o, MODE: 'debug' })),
};
function goPrepare() {
  fs.mkdirSync(path.join(goDir, 'verify'), { recursive: true });
  fs.copyFileSync(path.join(here, 'main.go.txt'), path.join(goDir, 'verify/main.go'));
}
let javaReady = false;
function javaPrepare() {
  if (javaReady) return;
  const files = fs.globSync(path.join(SDK_ROOT, 'java-sdk/src/main/java/**/*.java'));
  sh('javac', ['-nowarn', '-encoding', 'UTF-8', '-cp', `${jar}/*`, '-d', `${jar}/classes`, ...files, 'Verify.java']);
  javaReady = true;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function check(account, guest) {
  const list = await api('GET', `/projects/${project.id}/app-users?keyword=${account}`);
  if (list.total !== 1) return [`按账号 ID 查到 ${list.total} 个用户`];
  const byGuest = await api('GET', `/projects/${project.id}/app-users?keyword=${guest}`);
  const uid = list.rows[0].userId;
  const u = await api('GET', `/projects/${project.id}/app-users/${uid}`);
  const ev = await api('GET', `/projects/${project.id}/app-users/${uid}/events?order=asc&limit=100`);
  const rows = (ev.rows ?? ev).filter((e) => e.event.startsWith('sdk_'));
  const two = rows.filter((e) => e.event === 'sdk_event');
  const first = two.find((e) => e.props.num === 1)?.props ?? {};
  const bad = [];
  const want = (name, got, exp) => same(got, exp) || bad.push(`${name}：应为 ${JSON.stringify(exp)}，实际 ${JSON.stringify(got)}`);
  want('访客和账号归并成一个用户', byGuest.rows.map((r) => r.userId), [uid]);
  want('sdk_event 条数', two.length, 2);
  want('sdk_first 条数', rows.filter((e) => e.event === 'sdk_first').length, 1);
  want('文本', first.text, '中文 & "引号" + 100%');
  want('布尔', first.flag, true);
  want('时间', String(first.when).slice(0, 19).replace('T', ' '), '2026-01-01 08:00:00');
  want('列表', first.list, ['甲', '乙']);
  want('对象', first.obj, { k: 1 });
  want('对象组', first.objs, [{ k: 1 }, { k: 2 }]);
  want('公共属性', two.map((e) => e.props.channel), ['抖音', '抖音']);
  want('user_set', u.props.nick, '小明');
  want('user_setOnce', u.props.first_src, 'a');
  want('user_add', u.props.score, 8);
  want('user_append 和 user_uniq_append', u.props.tags, ['x', 'y', 'z']);
  want('user_unset', u.props.tmp ?? null, null);
  return bad;
}

let failed = 0;
const results = [];
for (const [name, fn] of Object.entries(cases)) {
  if (ONLY && !name.includes(ONLY)) continue;
  const k = `${results.length}_${run}`;
  const o = { ACCOUNT: `acc_${k}`, GUEST: `guest_${k}`, account: `acc_${k}`, guest: `guest_${k}` };
  let bad;
  let note = '';
  try {
    note = (await fn(o)) ?? '';
    for (let i = 0; i < 12; i++) {
      await sleep(1000);
      bad = await check(o.account, o.guest);
      if (!bad.length) break;
    }
  } catch (e) {
    bad = [e.message];
  }
  if (bad.length) failed++;
  results.push(name);
  console.log(`${bad.length ? '失败' : '通过'}  ${name}${note ? `  [${note}]` : ''}`);
  for (const b of bad) console.log('      ' + b);
}
await browser?.close();
console.log(`\n${results.length - failed} / ${results.length} 通过`);
process.exit(failed ? 1 : 0);
