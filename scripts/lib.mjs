import { execFileSync } from 'node:child_process';

export const { ADMIN_URL = 'http://127.0.0.1:8080', SERVER_URL = 'http://127.0.0.1:8991', ADMIN_USER = 'admin', ADMIN_PASSWORD, CHROME } = process.env;

let cookie = '';
export async function api(method, url, body) {
  const r = await fetch(`${ADMIN_URL}/api${url}`, { method, headers: { 'X-Requested-With': 'script', cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
  if (!r.ok) throw new Error(`${method} ${url} ${r.status} ${await r.text()}`);
  return r.json();
}
export async function login() {
  if (!ADMIN_PASSWORD) throw new Error('请用环境变量 ADMIN_PASSWORD 传入管理员密码');
  await api('POST', '/login', { username: ADMIN_USER, password: ADMIN_PASSWORD });
}
export const ensureProject = async (name) => (await api('GET', '/projects')).find((p) => p.name === name) ?? (await api('POST', '/projects', { name, timezone: 'Asia/Shanghai' }));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const compose = (...args) => execFileSync('docker', ['compose', ...args], { encoding: 'utf8', maxBuffer: 1024 ** 3, stdio: ['ignore', 'pipe', 'pipe'] });
export const sql = (q) => compose('exec', '-T', 'clickhouse', 'sh', '-c', 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" -d gda -q "$0"', q).trim();
export async function drained(timeout = 300_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const ok = await fetch(SERVER_URL + '/health').then((r) => r.json()).then((h) => h.backlogBytes === 0, () => false);
    if (ok) return;
    await sleep(500);
  }
  throw new Error('等待入库超时');
}
