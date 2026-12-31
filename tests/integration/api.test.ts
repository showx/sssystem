import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi } from '../../apps/server/src/api/app.ts';
import { setupCode } from '../../apps/server/src/api/auth.ts';
import { fmtNow, type Stack, startStack, track } from '../helpers.ts';

let s: Stack;
let app: FastifyInstance;
const routes: { method: string; url: string; access: string }[] = [];
const cookies: Record<string, string> = {};
const H = { 'x-requested-with': 'fetch' };

async function call(who: string | null, method: string, url: string, payload?: unknown, headers: Record<string, string> = H) {
  const r = await app.inject({ method: method as InjectOptions['method'], url, payload: payload as InjectOptions['payload'], headers: { ...headers, ...(who ? { cookie: cookies[who]! } : {}) } });
  return { status: r.statusCode, json: r.body ? r.json() : null, setCookie: r.headers['set-cookie'] as string | undefined };
}
async function login(username: string, password: string) {
  const r = await call(null, 'POST', '/api/login', { username, password });
  if (r.setCookie) cookies[username] = r.setCookie.split(';')[0]!;
  return r;
}

beforeAll(async () => {
  s = await startStack();
  app = createApi({ meta: s.meta, ch: s.ch, appName: '测试', collectorUrl: '', collectorPort: 8991, secureCookie: false, trustProxy: false, onRoute: (method, url, access) => routes.push({ method, url, access }) });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await s.close();
});
const P = () => `/api/projects/${s.project.id}`;

describe('初始化和登录', () => {
  it('没有默认账号；初始化码错误不能创建管理员；只能创建一次', async () => {
    expect((await call(null, 'GET', '/api/status')).json).toMatchObject({ needSetup: true, user: null });
    const code = setupCode(s.meta)!;
    expect(setupCode(s.meta)).toBe(code);
    const b = { username: 'admin', name: '管理员', password: 'correct-horse' };
    expect((await call(null, 'POST', '/api/setup', { ...b, code: 'wrong' })).status).toBe(400);
    expect((await call(null, 'POST', '/api/setup', { ...b, code, password: 'short' })).status).toBe(400);
    const ok = await call(null, 'POST', '/api/setup', { ...b, code });
    expect(ok.status).toBe(200);
    expect(ok.setCookie).toMatch(/HttpOnly/);
    expect(ok.setCookie).toMatch(/SameSite=Lax/);
    expect((await call(null, 'POST', '/api/setup', { ...b, code })).status).toBe(409);
    expect(setupCode(s.meta)).toBeNull();
    expect(s.meta.get<{ password: string }>('SELECT password FROM users')!.password).not.toContain('correct-horse');
  });

  it('连续输错会被限制', async () => {
    for (let i = 0; i < 5; i++) expect((await login('admin2', 'bad-password')).status).toBe(401);
    expect((await login('admin2', 'bad-password')).status).toBe(429);
    expect((await login('admin', 'correct-horse')).status).toBe(200);
  });

  it('创建各角色账号，改密码后旧会话失效，不能移除最后一个管理员', async () => {
    for (const r of ['analyst', 'viewer']) expect((await call('admin', 'POST', '/api/users', { username: r, name: r, role: r, password: 'password-1' })).status).toBe(200);
    expect((await call('admin', 'POST', '/api/users', { username: 'Viewer', name: 'x', role: 'viewer', password: 'password-1' })).status).toBe(409);
    await login('analyst', 'password-1');
    await login('viewer', 'password-1');
    const old = cookies.viewer!;
    await login('viewer', 'password-1');
    expect((await call('viewer', 'POST', '/api/me/password', { current: 'nope', password: 'password-2' })).status).toBe(400);
    expect((await call('viewer', 'POST', '/api/me/password', { current: 'password-1', password: 'password-2' })).status).toBe(200);
    expect((await call('viewer', 'GET', '/api/projects')).status).toBe(200);
    cookies.old = old;
    expect((await call('old', 'GET', '/api/projects')).status).toBe(401);
    expect((await call('admin', 'PATCH', '/api/users/1', { role: 'viewer' })).status).toBe(400);
    expect((await call('admin', 'PATCH', '/api/users/1', { disabled: true })).status).toBe(400);
  });
});

describe('权限', () => {
  const fill = (url: string) => url.replace(':pid', String(s.project.id)).replace(/:\w+/g, '999999');

  it('除登录相关接口外，全部接口都要登录', async () => {
    const pub = routes.filter((r) => r.access === 'public').map((r) => `${r.method} ${r.url}`);
    expect(pub.sort()).toEqual(['GET /api/health', 'GET /api/status', 'POST /api/login', 'POST /api/logout', 'POST /api/setup']);
    const rest = routes.filter((r) => r.access !== 'public');
    expect(rest.length).toBeGreaterThan(30);
    for (const r of rest) expect((await call(null, r.method, fill(r.url))).status, `${r.method} ${r.url}`).toBe(401);
  });

  it('只读账号不能写，分析师不能管理成员和项目', async () => {
    for (const r of routes.filter((x) => x.access === 'analyst' || x.access === 'admin')) expect((await call('viewer', r.method, fill(r.url))).status, r.url).toBe(403);
    for (const r of routes.filter((x) => x.access === 'admin')) expect((await call('analyst', r.method, fill(r.url))).status, r.url).toBe(403);
    // 所有会改数据的接口都至少要求分析师，例外只有改自己的密码和两个查询接口
    const viewerWrites = routes.filter((r) => r.access === 'viewer' && r.method !== 'GET').map((r) => r.url);
    expect(viewerWrites.sort()).toEqual(['/api/me/password', '/api/projects/:pid/query', '/api/projects/:pid/query/users']);
  });

  it('拒绝跨站伪造请求', async () => {
    expect((await call('admin', 'POST', '/api/projects', { name: 'x' }, {})).status).toBe(403);
    expect((await call('admin', 'POST', '/api/projects', 'name=x', { ...H, 'content-type': 'text/plain' })).status).toBe(415);
  });

  it('停用账号立即失效', async () => {
    const { json } = await call('admin', 'POST', '/api/users', { username: 'tmp', name: 'tmp', role: 'analyst', password: 'password-1' });
    await login('tmp', 'password-1');
    expect((await call('tmp', 'GET', '/api/projects')).status).toBe(200);
    await call('admin', 'PATCH', `/api/users/${json.id}`, { disabled: true });
    expect((await call('tmp', 'GET', '/api/projects')).status).toBe(401);
    expect((await login('tmp', 'password-1')).status).toBe(401);
  });
});

describe('数据、报表和看板', () => {
  const q = {
    type: 'funnel',
    steps: [1, 2].map((n) => ({ event: 'enter_level', filter: { relation: 'and', items: [{ prop: { scope: 'event', name: 'level' }, op: 'eq', values: [n] }] } })),
    range: { start: { type: 'rel', days: 6 }, end: { type: 'rel', days: 0 } },
    window: { value: 1, unit: 'day' },
  };

  it('没有数据的新项目也能正常打开各页面', async () => {
    for (const u of ['/app-users', '/ingest/summary', '/ingest/latest', '/dict', '/dict/volumes', '/tree', '/reports']) expect((await call('viewer', 'GET', P() + u)).status, u).toBe(200);
    expect((await call('viewer', 'POST', P() + '/query', { ...q, steps: [{ event: 'a' }, { event: 'b' }] })).json.groups[0].counts).toEqual([0, 0]);
  });

  it('从报表数字下钻到用户，再到单个用户的行为序列', async () => {
    await s.send([
      track('d1', 'enter_level', fmtNow(-5000), { level: 1, first: true, tags: ['a', 'b'], cfg: { k: 1 } }),
      track('d1', 'enter_level', fmtNow(-4000), { level: 2 }, { '#account_id': 'acc1' }),
      track('d2', 'enter_level', fmtNow(-3000), { level: 1 }),
      { ...track('d1b', 'x', fmtNow(-2000)), '#account_id': 'acc1' },
      { '#type': 'user_set', '#distinct_id': 'd1', '#account_id': 'acc1', '#time': fmtNow(), properties: { nick: "O'Neil", joined: '2026-12-01 08:00:00' } },
      { '#type': 'track', '#distinct_id': 'd2', '#time': fmtNow(), properties: {} },
    ]);
    await s.drain();
    expect((await call('viewer', 'POST', P() + '/query', q)).json.groups[0].counts).toEqual([2, 1]);
    const lost = await call('viewer', 'POST', P() + '/query/users', { query: q, selector: { type: 'funnel', step: 2, kind: 'lost' } });
    expect(lost.json).toMatchObject({ total: 1, rows: [{ distinctId: 'd2' }] });
    const byOtherDevice = await call('viewer', 'GET', P() + '/app-users?keyword=d1b');
    expect(byOtherDevice.json).toMatchObject({ total: 1, rows: [{ accountId: 'acc1', props: { nick: "O'Neil" } }] });
    const uid = byOtherDevice.json.rows[0].userId;
    expect((await call('viewer', 'GET', P() + `/app-users/${uid}`)).json).toMatchObject({ eventCount: 3, props: { nick: "O'Neil" } });
    const ev = (await call('viewer', 'GET', P() + `/app-users/${uid}/events?order=asc&limit=2`)).json;
    expect(ev.hasMore).toBe(true);
    expect(ev.rows.map((r: { event: string }) => r.event)).toEqual(['enter_level', 'enter_level']);
    expect(ev.rows[0].props).toMatchObject({ level: 1, first: true, tags: ['a', 'b'], cfg: { k: 1 } });
    expect(ev.rows[0].time).toMatch(new RegExp('^' + fmtNow().slice(0, 10)));
    expect((await call('viewer', 'GET', P() + `/app-users/${uid}/events?events=x`)).json.rows.length).toBe(1);
    expect((await call('viewer', 'GET', P() + '/app-users/1%20OR%201')).status).toBe(400);
  });

  it('入库查看和异常原因', async () => {
    const sum = (await call('viewer', 'GET', P() + '/ingest/summary')).json;
    expect(sum.today).toMatchObject({ ok: 5, error: 1 });
    expect(sum.reasons[0]).toMatchObject({ status: 'error', count: 1 });
    expect(sum.minutes.length).toBeGreaterThan(0);
    const bad = (await call('viewer', 'GET', P() + '/ingest/latest?status=error')).json;
    expect(bad).toHaveLength(1);
    expect(bad[0].reason).toContain('#event_name');
    expect(JSON.parse(bad[0].raw)['#distinct_id']).toBe('d2');
    expect((await call('viewer', 'GET', P() + '/ingest/latest?keyword=acc1')).json).toHaveLength(3);
  });

  it('字典：自动登记，可改显示名，候选值', async () => {
    expect((await call('analyst', 'PATCH', P() + '/dict/event', { name: 'enter_level', displayName: '进入关卡' })).status).toBe(200);
    expect((await call('analyst', 'PATCH', P() + '/dict/prop', { scope: 'event', name: 'level', displayName: '关卡' })).status).toBe(200);
    expect((await call('analyst', 'PATCH', P() + '/dict/event', { name: '没有的事件', displayName: 'x' })).status).toBe(404);
    const d = (await call('viewer', 'GET', P() + '/dict')).json;
    expect(d.events.find((e: { name: string }) => e.name === 'enter_level').displayName).toBe('进入关卡');
    expect(d.props.find((e: { name: string }) => e.name === 'level')).toMatchObject({ displayName: '关卡', type: 'number', events: ['enter_level'] });
    expect((await call('viewer', 'GET', P() + '/prop-values?scope=event&name=level')).json).toEqual(['1', '2']);
    expect((await call('viewer', 'GET', P() + '/prop-values?scope=event&name=tags')).json).toEqual(['a', 'b']);
    expect((await call('viewer', 'GET', P() + "/prop-values?scope=user&name=nick&search=o'n")).json).toEqual(["O'Neil"]);
    expect((await call('viewer', 'GET', P() + '/dict/volumes')).json).toEqual({ enter_level: 3, x: 1 });
  });

  it('报表和看板的增删改，个人空间互不可见', async () => {
    const rid = (await call('analyst', 'POST', P() + '/reports', { name: '关卡流失', query: q, view: { chart: 'funnel' } })).json.id;
    const fid = (await call('analyst', 'POST', P() + '/folders', { name: '核心', space: 'project' })).json.id;
    const did = (await call('analyst', 'POST', P() + '/dashboards', { name: '新用户', space: 'project', folderId: fid })).json.id;
    const D = `${P()}/dashboards/${did}`;
    const cid = (await call('analyst', 'POST', D + '/cards', { reportId: rid })).json.id;
    const c2 = (await call('analyst', 'POST', D + '/cards', { reportId: rid })).json.id;
    expect((await call('analyst', 'PUT', D + '/layout', [{ id: cid, x: 12, y: 0, w: 12, h: 9 }, { id: c2, x: 0, y: 0, w: 12, h: 9 }])).status).toBe(200);
    await call('analyst', 'PATCH', D, { range: q.range });
    const d = (await call('viewer', 'GET', D)).json;
    expect(d.range).toEqual(q.range);
    expect(d.cards.map((c: { id: number; x: number }) => [c.id, c.x])).toEqual([[c2, 0], [cid, 12]]);
    expect(d.cards[0].report).toMatchObject({ name: '关卡流失', query: q });
    expect((await call('viewer', 'GET', `${P()}/reports/${rid}`)).json.usedBy).toEqual([{ id: did, name: '新用户' }]);
    expect((await call('analyst', 'DELETE', `${D}/cards/${c2}`)).status).toBe(200);
    // 删文件夹不删看板；删报表同时移除卡片
    await call('analyst', 'DELETE', `${P()}/folders/${fid}`);
    expect((await call('viewer', 'GET', P() + '/tree')).json).toMatchObject({ folders: [], dashboards: [{ id: did, folderId: null }] });
    await call('analyst', 'DELETE', `${P()}/reports/${rid}`);
    expect((await call('viewer', 'GET', D)).json.cards).toEqual([]);

    const mine = (await call('analyst', 'POST', P() + '/dashboards', { name: '我的', space: 'personal' })).json.id;
    expect((await call('admin', 'GET', `${P()}/dashboards/${mine}`)).status).toBe(404);
    expect((await call('admin', 'GET', P() + '/tree')).json.dashboards).toHaveLength(1);
    expect((await call('analyst', 'GET', P() + '/tree')).json.dashboards).toHaveLength(2);
    // 不能通过别的项目访问
    const other = (await call('admin', 'POST', '/api/projects', { name: '另一个' })).json.id;
    expect((await call('admin', 'GET', `/api/projects/${other}/dashboards/${did}`)).status).toBe(404);
  });

  it('错误的查询给出可读的原因', async () => {
    const r = await call('viewer', 'POST', P() + '/query', { ...q, groupBy: { scope: 'event', name: '不存在' } });
    expect(r).toMatchObject({ status: 400, json: { error: '事件属性不存在：不存在' } });
    expect((await call('viewer', 'POST', P() + '/query', { ...q, steps: [q.steps[0]] })).json.error).toContain('至少需要两个步骤');
  });
});
