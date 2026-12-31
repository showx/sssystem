import cookie from '@fastify/cookie';
import {
  type AppStatus,
  type Dashboard,
  type DashboardSummary,
  type Folder,
  isValidTimezone,
  type Me,
  type Project,
  type Report,
  type Role,
  type Tree,
  type UserAccount,
} from '@gda/shared';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type ClickHouse, ClickHouseError } from '../common/clickhouse.ts';
import { errText, log } from '../common/log.ts';
import type { MetaDb } from '../common/metadb.ts';
import { QueryError } from '../query/builder.ts';
import { analyze, drillSql, type QueryContext } from '../query/engine.ts';
import { drillSchema, querySchema, rangeSchema } from '../query/schema.ts';
import { createSession, destroySession, destroyUserSessions, hashPassword, LoginGuard, sameText, sessionUser, setupCode, verifyPassword } from './auth.ts';
import { drillUsers, eventVolumes, ingestLatest, ingestSummary, propValues, searchUsers, userDetail, userEvents } from './explore.ts';
import { serveStatic } from './static.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** 访问所需的最低角色；'public' 不需要登录。没有声明的接口无法注册。 */
    access?: Role | 'public';
  }
  interface FastifyRequest {
    me: Me | null;
  }
}

export interface ApiDeps {
  meta: MetaDb;
  ch: ClickHouse;
  appName: string;
  collectorUrl: string;
  collectorPort: number;
  secureCookie: boolean;
  trustProxy: boolean;
  webRoot?: string;
  /** 测试用：固定当前时间 */
  now?: number;
  /** 测试用：收集全部接口和所需权限 */
  onRoute?: (method: string, url: string, access: string) => void;
}

class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const notFound = (what: string) => new ApiError(404, `${what}不存在或已删除`);

const RANK: Record<Role, number> = { viewer: 1, analyst: 2, admin: 3 };
const COOKIE = 'gda_session';
/** 看板会同时发起很多查询，限制并发，避免把 ClickHouse 的内存占满 */
const MAX_PARALLEL_QUERIES = 6;

const id = z.coerce.number().int().positive();
const title = z.string().trim().min(1, '名称不能为空').max(60, '名称最长 60 个字');
const username = z.string().trim().regex(/^[\w.@-]{2,64}$/, '用户名为 2–64 位字母、数字或 . _ @ -');
const password = z.string().min(8, '密码至少 8 位').max(200);
const role = z.enum(['admin', 'analyst', 'viewer']);
const space = z.enum(['project', 'personal']);
const paging = { limit: z.coerce.number().int().min(1).max(1000).default(50), offset: z.coerce.number().int().min(0).max(1_000_000).default(0) };
const timezone = z.string().refine(isValidTimezone, '时区不合法');

const viewSchema = z.object({
  chart: z.enum(['line', 'bar', 'pie', 'table', 'number', 'funnel', 'retention_table', 'retention_line']).optional(),
  visibleGroups: z.array(z.string()).max(50).optional(),
  retentionMode: z.enum(['retained', 'lost']).optional(),
});
const reportBody = z.object({ name: title, description: z.string().max(500).default(''), query: querySchema, view: viewSchema.default({}) });

interface ReportRow {
  id: number;
  project_id: number;
  name: string;
  description: string;
  query: string;
  view: string;
  owner_id: number;
  owner_name: string | null;
  updated_at: number;
}
const toReport = (r: ReportRow): Report => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  description: r.description,
  query: JSON.parse(r.query),
  view: JSON.parse(r.view),
  ownerId: r.owner_id,
  ownerName: r.owner_name ?? '',
  updatedAt: r.updated_at,
});
const REPORT_SQL = 'SELECT r.*, u.name AS owner_name FROM reports r LEFT JOIN users u ON u.id = r.owner_id';

interface DashboardRow {
  id: number;
  project_id: number;
  name: string;
  space: 'project' | 'personal';
  folder_id: number | null;
  owner_id: number;
  range: string | null;
  sort: number;
}
const toSummary = (d: DashboardRow): DashboardSummary => ({ id: d.id, name: d.name, space: d.space, folderId: d.folder_id, sort: d.sort });

export function createApi(deps: ApiDeps): FastifyInstance {
  const { meta, ch } = deps;
  const app = Fastify({ trustProxy: deps.trustProxy, bodyLimit: 1024 * 1024 });
  const guard = new LoginGuard(5);
  // 同一办公网可能共用出口 IP，按 IP 的上限放宽
  const ipGuard = new LoginGuard(30);
  let running = 0;
  const waiting: (() => void)[] = [];

  async function limited<T>(fn: () => Promise<T>): Promise<T> {
    if (running >= MAX_PARALLEL_QUERIES) await new Promise<void>((r) => waiting.push(r));
    running++;
    try {
      return await fn();
    } finally {
      running--;
      waiting.shift()?.();
    }
  }

  void app.register(cookie);
  // 只接受 JSON：表单和纯文本请求可以跨站发起，拒收能挡掉这类伪造请求
  app.removeContentTypeParser('text/plain');

  app.decorateRequest('me', null);
  app.addHook('onRoute', (r) => {
    if (!r.config?.access) throw new Error(`接口 ${String(r.method)} ${r.url} 没有声明访问权限`);
    for (const m of [r.method].flat()) if (m !== 'HEAD') deps.onRoute?.(m, r.url, r.config.access);
  });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'SAMEORIGIN').header('Referrer-Policy', 'same-origin');
    const need = req.routeOptions.config.access;
    if (!need) return;
    reply.header('Cache-Control', 'no-store');
    // 自定义请求头无法由跨站表单带上，和 SameSite Cookie 一起防 CSRF
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.headers['x-requested-with']) throw new ApiError(403, '缺少 X-Requested-With 请求头');
    req.me = sessionUser(meta, req.cookies[COOKIE]);
    if (need === 'public') return;
    if (!req.me) throw new ApiError(401, '请先登录');
    if (RANK[req.me.role] < RANK[need]) throw new ApiError(403, '当前账号没有权限执行此操作');
  });

  app.setErrorHandler((e: Error & { statusCode?: number }, req, reply) => {
    if (e instanceof ApiError) return reply.code(e.status).send({ error: e.message });
    if (e instanceof z.ZodError) {
      const i = e.issues[0];
      return reply.code(400).send({ error: i ? `${i.message}${i.path.length ? `（${i.path.join('.')}）` : ''}` : '参数不正确' });
    }
    if (e instanceof QueryError) return reply.code(400).send({ error: e.message });
    if (e instanceof ClickHouseError) {
      log.error('查询失败', { path: req.url, error: e.message.slice(0, 1000) });
      const msg = e.code === 159 ? '查询超过 60 秒，请缩小时间范围' : e.code === 241 ? '查询占用内存过多，请缩小时间范围或减少分组' : `查询出错（ClickHouse 错误码 ${e.code}）`;
      return reply.code(e.code === 159 || e.code === 241 ? 400 : 500).send({ error: msg });
    }
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: '请求格式不正确' });
    if (e.message === 'fetch failed') return reply.code(503).send({ error: 'ClickHouse 暂时不可用，上报数据仍在正常接收' });
    log.error('接口异常', { path: req.url, error: errText(e), stack: e.stack });
    return reply.code(500).send({ error: '服务器内部错误' });
  });

  // ---- 通用取数 ----

  const params = <T extends z.ZodRawShape>(req: FastifyRequest, shape: T) => z.object(shape).parse(req.params);
  const query = <T extends z.ZodRawShape>(req: FastifyRequest, shape: T) => z.object(shape).parse(req.query);
  const body = <T extends z.ZodType>(req: FastifyRequest, schema: T): z.output<T> => schema.parse(req.body ?? {});

  function project(req: FastifyRequest): Project {
    const p = meta.getProject(params(req, { pid: id }).pid);
    if (!p) throw notFound('项目');
    return p;
  }
  function ctx(req: FastifyRequest): QueryContext {
    const p = project(req);
    return { ch, project: p, props: meta.listProps(p.id), now: deps.now };
  }
  function report(req: FastifyRequest): ReportRow {
    const { pid, rid } = params(req, { pid: id, rid: id });
    const r = meta.get<ReportRow>(`${REPORT_SQL} WHERE r.id = ? AND r.project_id = ?`, rid, pid);
    if (!r) throw notFound('报表');
    return r;
  }
  /** 个人空间的看板和文件夹只有本人可见 */
  function visible<T extends { space: string; owner_id: number }>(req: FastifyRequest, r: T | undefined, what: string): T {
    if (!r || (r.space === 'personal' && r.owner_id !== req.me!.id)) throw notFound(what);
    return r;
  }
  function dashboard(req: FastifyRequest): DashboardRow {
    const { pid, did } = params(req, { pid: id, did: id });
    return visible(req, meta.get<DashboardRow>('SELECT * FROM dashboards WHERE id = ? AND project_id = ?', did, pid), '看板');
  }
  type FolderRow = Folder & { owner_id: number };
  const folderById = (req: FastifyRequest, pid: number, fid: number) =>
    visible(req, meta.get<FolderRow>('SELECT * FROM folders WHERE id = ? AND project_id = ?', fid, pid), '文件夹');

  // ---- 登录 ----

  const PUBLIC = { config: { access: 'public' as const } };
  const VIEW = { config: { access: 'viewer' as const } };
  const EDIT = { config: { access: 'analyst' as const } };
  const ADMIN = { config: { access: 'admin' as const } };

  const login = (reply: { setCookie: (n: string, v: string, o: object) => unknown }, userId: number) => {
    const s = createSession(meta, userId);
    reply.setCookie(COOKIE, s.token, { path: '/', httpOnly: true, sameSite: 'lax', secure: deps.secureCookie, maxAge: s.maxAge });
  };

  app.get('/api/health', PUBLIC, async () => ({ ok: true }));

  app.get('/api/status', PUBLIC, async (req): Promise<AppStatus> => ({
    appName: deps.appName,
    needSetup: !meta.get('SELECT 1 FROM users LIMIT 1'),
    collectorUrl: deps.collectorUrl,
    collectorPort: deps.collectorPort,
    user: req.me,
  }));

  app.post('/api/setup', PUBLIC, async (req, reply) => {
    const b = body(req, z.object({ code: z.string().max(100), username, name: title, password }));
    const code = setupCode(meta);
    if (!code) throw new ApiError(409, '管理员已经创建过了，请直接登录');
    const key = 'setup:' + req.ip;
    const wait = guard.wait(key);
    if (wait) throw new ApiError(429, `尝试次数过多，请 ${wait} 秒后再试`);
    if (!sameText(b.code.trim(), code)) {
      guard.fail(key);
      throw new ApiError(400, '初始化码不正确，请从服务日志中复制');
    }
    const hash = await hashPassword(b.password);
    const uid = meta.tx(() => {
      if (meta.get('SELECT 1 FROM users LIMIT 1')) throw new ApiError(409, '管理员已经创建过了，请直接登录');
      meta.run("DELETE FROM kv WHERE k = 'setup_code'");
      return meta.run('INSERT INTO users(username, name, role, password, created_at) VALUES(?,?,?,?,?)', b.username, b.name, 'admin', hash, Date.now()).id;
    });
    login(reply, uid);
    return { ok: true };
  });

  const dummy = hashPassword('不存在的账号也做一次同样耗时的校验');
  app.post('/api/login', PUBLIC, async (req, reply) => {
    const b = body(req, z.object({ username: z.string().max(100), password: z.string().max(200) }));
    const name = b.username.trim().toLowerCase();
    const key = `${name}|${req.ip}`;
    const wait = Math.max(guard.wait(key), ipGuard.wait(req.ip));
    if (wait) throw new ApiError(429, `登录失败次数过多，请 ${wait} 秒后再试`);
    const u = meta.get<{ id: number; password: string; disabled: number }>('SELECT id, password, disabled FROM users WHERE username = ?', name);
    const ok = await verifyPassword(b.password, u?.password ?? (await dummy));
    if (!u || !ok || u.disabled) {
      guard.fail(key);
      ipGuard.fail(req.ip);
      throw new ApiError(401, '用户名或密码不正确');
    }
    guard.clear(key);
    login(reply, u.id);
    return { ok: true };
  });

  app.post('/api/logout', PUBLIC, async (req, reply) => {
    const t = req.cookies[COOKIE];
    if (t) destroySession(meta, t);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.post('/api/me/password', VIEW, async (req) => {
    const b = body(req, z.object({ current: z.string().max(200), password }));
    const u = meta.get<{ password: string }>('SELECT password FROM users WHERE id = ?', req.me!.id)!;
    if (!(await verifyPassword(b.current, u.password))) throw new ApiError(400, '当前密码不正确');
    meta.run('UPDATE users SET password = ? WHERE id = ?', await hashPassword(b.password), req.me!.id);
    destroyUserSessions(meta, req.me!.id, req.cookies[COOKIE]);
    return { ok: true };
  });

  // ---- 成员 ----

  app.get('/api/users', ADMIN, async (): Promise<UserAccount[]> =>
    meta
      .all<Me & { disabled: number; created_at: number }>('SELECT id, username, name, role, disabled, created_at FROM users ORDER BY id')
      .map((u) => ({ id: u.id, username: u.username, name: u.name, role: u.role, disabled: !!u.disabled, createdAt: u.created_at })),
  );
  app.post('/api/users', ADMIN, async (req) => {
    const b = body(req, z.object({ username, name: title, role, password }));
    const hash = await hashPassword(b.password);
    if (meta.get('SELECT 1 FROM users WHERE username = ?', b.username)) throw new ApiError(409, '用户名已存在');
    return { id: meta.run('INSERT INTO users(username, name, role, password, created_at) VALUES(?,?,?,?,?)', b.username, b.name, b.role, hash, Date.now()).id };
  });
  app.patch('/api/users/:uid', ADMIN, async (req) => {
    const { uid } = params(req, { uid: id });
    const b = body(req, z.object({ name: title, role, disabled: z.boolean(), password }).partial());
    const hash = b.password ? await hashPassword(b.password) : null;
    meta.tx(() => {
      const u = meta.get<{ role: Role; disabled: number }>('SELECT role, disabled FROM users WHERE id = ?', uid);
      if (!u) throw notFound('账号');
      const losesAdmin = u.role === 'admin' && !u.disabled && ((b.role && b.role !== 'admin') || b.disabled);
      if (losesAdmin && !meta.get("SELECT 1 FROM users WHERE role = 'admin' AND disabled = 0 AND id <> ?", uid)) throw new ApiError(400, '至少要保留一个可用的管理员');
      meta.run(
        'UPDATE users SET name = coalesce(?, name), role = coalesce(?, role), disabled = coalesce(?, disabled), password = coalesce(?, password) WHERE id = ?',
        b.name ?? null,
        b.role ?? null,
        b.disabled === undefined ? null : Number(b.disabled),
        hash,
        uid,
      );
    });
    if (b.disabled || hash) destroyUserSessions(meta, uid, uid === req.me!.id ? req.cookies[COOKIE] : undefined);
    return { ok: true };
  });

  // ---- 项目 ----

  app.get('/api/projects', VIEW, async () => meta.listProjects());
  app.post('/api/projects', ADMIN, async (req) => {
    const b = body(req, z.object({ name: title, timezone: timezone.default('Asia/Shanghai') }));
    return meta.createProject(b.name, b.timezone);
  });
  app.patch('/api/projects/:pid', ADMIN, async (req) => {
    const p = project(req);
    const b = body(req, z.object({ name: title, timezone }).partial());
    meta.run('UPDATE projects SET name = ?, timezone = ? WHERE id = ?', b.name ?? p.name, b.timezone ?? p.timezone, p.id);
    return meta.getProject(p.id);
  });

  // ---- 字典 ----

  app.get('/api/projects/:pid/dict', VIEW, async (req) => {
    const p = project(req);
    const links = Map.groupBy(meta.listEventProps(p.id), (l) => l.prop.toLowerCase());
    return {
      events: meta.listEvents(p.id),
      props: meta.listProps(p.id).map((x) => (x.scope === 'event' ? { ...x, events: (links.get(x.name.toLowerCase()) ?? []).map((l) => l.event) } : x)),
    };
  });
  app.get('/api/projects/:pid/dict/volumes', VIEW, async (req) => limited(() => eventVolumes(ctx(req))));
  const metaPatch = z.object({ displayName: z.string().trim().max(60), description: z.string().trim().max(500), hidden: z.boolean() }).partial();
  app.patch('/api/projects/:pid/dict/event', EDIT, async (req) => {
    const p = project(req);
    const b = body(req, metaPatch.extend({ name: z.string() }));
    const r = meta.run(
      'UPDATE meta_events SET display_name = coalesce(?, display_name), description = coalesce(?, description), hidden = coalesce(?, hidden) WHERE project_id = ? AND name = ?',
      b.displayName ?? null,
      b.description ?? null,
      b.hidden === undefined ? null : Number(b.hidden),
      p.id,
      b.name,
    );
    if (!r.changes) throw notFound('事件');
    return { ok: true };
  });
  app.patch('/api/projects/:pid/dict/prop', EDIT, async (req) => {
    const p = project(req);
    const b = body(req, metaPatch.extend({ name: z.string(), scope: z.enum(['event', 'user']) }));
    const r = meta.run(
      'UPDATE meta_props SET display_name = coalesce(?, display_name), description = coalesce(?, description), hidden = coalesce(?, hidden) WHERE project_id = ? AND scope = ? AND name = ?',
      b.displayName ?? null,
      b.description ?? null,
      b.hidden === undefined ? null : Number(b.hidden),
      p.id,
      b.scope,
      b.name,
    );
    if (!r.changes) throw notFound('属性');
    return { ok: true };
  });
  app.get('/api/projects/:pid/prop-values', VIEW, async (req) => {
    const q = query(req, { scope: z.enum(['event', 'user']), name: z.string().max(64), search: z.string().max(100).default(''), event: z.string().max(64).optional() });
    return limited(() => propValues(ctx(req), { scope: q.scope, name: q.name }, q.search, q.event));
  });

  // ---- 分析 ----

  app.post('/api/projects/:pid/query', VIEW, async (req) => {
    const q = body(req, querySchema);
    return limited(() => analyze(ctx(req), q));
  });
  app.post('/api/projects/:pid/query/users', VIEW, async (req) => {
    const b = body(req, z.object({ query: querySchema, selector: drillSchema, ...paging }));
    const c = ctx(req);
    return limited(() => drillUsers(c, drillSql(c, b.query, b.selector), b.limit, b.offset));
  });

  // ---- 用户 ----

  app.get('/api/projects/:pid/app-users', VIEW, async (req) => {
    const q = query(req, { keyword: z.string().trim().max(256).default(''), ...paging });
    return limited(() => searchUsers(ctx(req), q.keyword, q.limit, q.offset));
  });
  const uidParam = z.string().regex(/^\d{1,15}$/, '用户 ID 不合法');
  app.get('/api/projects/:pid/app-users/:uid', VIEW, async (req) => {
    const u = await limited(() => userDetail(ctx(req), params(req, { uid: uidParam }).uid));
    if (!u) throw notFound('用户');
    return u;
  });
  app.get('/api/projects/:pid/app-users/:uid/events', VIEW, async (req) => {
    const q = query(req, {
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      events: z.string().max(4000).optional(),
      order: z.enum(['asc', 'desc']).default('desc'),
      ...paging,
    });
    return limited(() => userEvents(ctx(req), params(req, { uid: uidParam }).uid, { ...q, events: q.events?.split(',').filter(Boolean) }));
  });

  // ---- 入库情况 ----

  app.get('/api/projects/:pid/ingest/summary', VIEW, async (req) => {
    const s = JSON.parse(meta.getKv('collector_status') ?? 'null') as { clickhouseOk: boolean; backlogBytes: number; lastError: string; at: number } | null;
    const collector = s && { ok: Date.now() - s.at < 15_000, clickhouseOk: s.clickhouseOk, backlogBytes: s.backlogBytes, lastError: s.lastError.slice(0, 300), at: s.at };
    return ingestSummary(ctx(req), collector);
  });
  app.get('/api/projects/:pid/ingest/latest', VIEW, async (req) => {
    const q = query(req, { status: z.string().max(100).default(''), keyword: z.string().trim().max(256).default(''), ...paging });
    const statuses = z.array(z.enum(['ok', 'warning', 'error', 'duplicate'])).parse(q.status.split(',').filter(Boolean));
    return ingestLatest(ctx(req), { statuses, keyword: q.keyword, limit: q.limit, offset: q.offset });
  });

  // ---- 报表 ----

  app.get('/api/projects/:pid/reports', VIEW, async (req) =>
    meta.all<ReportRow>(`${REPORT_SQL} WHERE r.project_id = ? ORDER BY r.updated_at DESC, r.id DESC`, project(req).id).map(toReport),
  );
  app.get('/api/projects/:pid/reports/:rid', VIEW, async (req) => {
    const r = report(req);
    const used = meta.all<DashboardRow>(
      "SELECT DISTINCT d.* FROM cards c JOIN dashboards d ON d.id = c.dashboard_id WHERE c.report_id = ? AND (d.space = 'project' OR d.owner_id = ?)",
      r.id,
      req.me!.id,
    );
    return { ...toReport(r), usedBy: used.map((d) => ({ id: d.id, name: d.name })) };
  });
  app.post('/api/projects/:pid/reports', EDIT, async (req) => {
    const p = project(req);
    const b = body(req, reportBody);
    const { id: rid } = meta.run(
      'INSERT INTO reports(project_id, name, description, query, view, owner_id, updated_at) VALUES(?,?,?,?,?,?,?)',
      p.id,
      b.name,
      b.description,
      JSON.stringify(b.query),
      JSON.stringify(b.view),
      req.me!.id,
      Date.now(),
    );
    return { id: rid };
  });
  app.put('/api/projects/:pid/reports/:rid', EDIT, async (req) => {
    const r = report(req);
    const b = body(req, reportBody);
    meta.run('UPDATE reports SET name = ?, description = ?, query = ?, view = ?, updated_at = ? WHERE id = ?', b.name, b.description, JSON.stringify(b.query), JSON.stringify(b.view), Date.now(), r.id);
    return { ok: true };
  });
  app.delete('/api/projects/:pid/reports/:rid', EDIT, async (req) => {
    meta.run('DELETE FROM reports WHERE id = ?', report(req).id);
    return { ok: true };
  });

  // ---- 文件夹和看板 ----

  app.get('/api/projects/:pid/tree', VIEW, async (req): Promise<Tree> => {
    const pid = project(req).id;
    const mine = "project_id = ? AND (space = 'project' OR owner_id = ?) ORDER BY sort, id";
    return {
      folders: meta.all<FolderRow>(`SELECT * FROM folders WHERE ${mine}`, pid, req.me!.id).map((f) => ({ id: f.id, name: f.name, space: f.space, sort: f.sort })),
      dashboards: meta.all<DashboardRow>(`SELECT * FROM dashboards WHERE ${mine}`, pid, req.me!.id).map(toSummary),
    };
  });
  app.post('/api/projects/:pid/folders', EDIT, async (req) => {
    const p = project(req);
    const b = body(req, z.object({ name: title, space }));
    return {
      id: meta.run(
        'INSERT INTO folders(project_id, name, space, owner_id, sort) SELECT ?,?,?,?, coalesce(max(sort), 0) + 1 FROM folders WHERE project_id = ?',
        p.id,
        b.name,
        b.space,
        req.me!.id,
        p.id,
      ).id,
    };
  });
  app.patch('/api/projects/:pid/folders/:fid', EDIT, async (req) => {
    const { pid, fid } = params(req, { pid: id, fid: id });
    const f = folderById(req, pid, fid);
    meta.run('UPDATE folders SET name = ? WHERE id = ?', body(req, z.object({ name: title })).name, f.id);
    return { ok: true };
  });
  app.delete('/api/projects/:pid/folders/:fid', EDIT, async (req) => {
    const { pid, fid } = params(req, { pid: id, fid: id });
    const f = folderById(req, pid, fid);
    // 只删文件夹，里面的看板移到上一层
    meta.run('DELETE FROM folders WHERE id = ?', f.id);
    return { ok: true };
  });

  function checkFolder(req: FastifyRequest, pid: number, fid: number | null, sp: string) {
    if (fid !== null && folderById(req, pid, fid).space !== sp) throw new ApiError(400, '看板和文件夹不在同一个空间');
  }
  app.post('/api/projects/:pid/dashboards', EDIT, async (req) => {
    const p = project(req);
    const b = body(req, z.object({ name: title, space, folderId: id.nullable().default(null) }));
    checkFolder(req, p.id, b.folderId, b.space);
    return {
      id: meta.run(
        'INSERT INTO dashboards(project_id, name, space, folder_id, owner_id, sort) SELECT ?,?,?,?,?, coalesce(max(sort), 0) + 1 FROM dashboards WHERE project_id = ?',
        p.id,
        b.name,
        b.space,
        b.folderId,
        req.me!.id,
        p.id,
      ).id,
    };
  });
  app.get('/api/projects/:pid/dashboards/:did', VIEW, async (req): Promise<Dashboard> => {
    const d = dashboard(req);
    const cards = meta.all<{ id: number; report_id: number; x: number; y: number; w: number; h: number }>('SELECT * FROM cards WHERE dashboard_id = ? ORDER BY y, x, id', d.id);
    const reports = new Map(
      meta.all<ReportRow>(`${REPORT_SQL} WHERE r.id IN (SELECT report_id FROM cards WHERE dashboard_id = ?)`, d.id).map((r) => [r.id, toReport(r)]),
    );
    return {
      ...toSummary(d),
      range: d.range ? JSON.parse(d.range) : null,
      cards: cards.map((c) => ({ id: c.id, reportId: c.report_id, x: c.x, y: c.y, w: c.w, h: c.h, report: reports.get(c.report_id)! })),
    };
  });
  app.patch('/api/projects/:pid/dashboards/:did', EDIT, async (req) => {
    const d = dashboard(req);
    const b = body(req, z.object({ name: title, folderId: id.nullable(), range: rangeSchema.nullable(), sort: z.number() }).partial());
    if (b.folderId !== undefined) checkFolder(req, d.project_id, b.folderId, d.space);
    meta.run(
      'UPDATE dashboards SET name = ?, folder_id = ?, range = ?, sort = ? WHERE id = ?',
      b.name ?? d.name,
      b.folderId === undefined ? d.folder_id : b.folderId,
      b.range === undefined ? d.range : b.range && JSON.stringify(b.range),
      b.sort ?? d.sort,
      d.id,
    );
    return { ok: true };
  });
  app.delete('/api/projects/:pid/dashboards/:did', EDIT, async (req) => {
    meta.run('DELETE FROM dashboards WHERE id = ?', dashboard(req).id);
    return { ok: true };
  });

  const pos = { x: z.number().int().min(0).max(23), y: z.number().int().min(0).max(100_000), w: z.number().int().min(1).max(24), h: z.number().int().min(1).max(100) };
  app.post('/api/projects/:pid/dashboards/:did/cards', EDIT, async (req) => {
    const d = dashboard(req);
    const b = body(req, z.object({ reportId: id, w: pos.w.default(12), h: pos.h.default(8) }));
    if (!meta.get('SELECT 1 FROM reports WHERE id = ? AND project_id = ?', b.reportId, d.project_id)) throw notFound('报表');
    const { id: cid } = meta.run(
      'INSERT INTO cards(dashboard_id, report_id, x, y, w, h) SELECT ?, ?, 0, coalesce(max(y + h), 0), ?, ? FROM cards WHERE dashboard_id = ?',
      d.id,
      b.reportId,
      b.w,
      b.h,
      d.id,
    );
    return { id: cid };
  });
  app.put('/api/projects/:pid/dashboards/:did/layout', EDIT, async (req) => {
    const d = dashboard(req);
    const cards = body(req, z.array(z.object({ id, ...pos })).max(200));
    meta.tx(() => {
      for (const c of cards) meta.run('UPDATE cards SET x = ?, y = ?, w = ?, h = ? WHERE id = ? AND dashboard_id = ?', c.x, c.y, c.w, c.h, c.id, d.id);
    });
    return { ok: true };
  });
  app.delete('/api/projects/:pid/dashboards/:did/cards/:cid', EDIT, async (req) => {
    const d = dashboard(req);
    if (!meta.run('DELETE FROM cards WHERE id = ? AND dashboard_id = ?', params(req, { cid: id }).cid, d.id).changes) throw notFound('卡片');
    return { ok: true };
  });

  if (deps.webRoot) serveStatic(app, deps.webRoot);
  else app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: '接口不存在' }));
  return app;
}
