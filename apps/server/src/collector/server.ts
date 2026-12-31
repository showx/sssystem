import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Project } from '@gda/shared';
import type { CollectorConfig } from '../common/config.ts';
import { errText, log } from '../common/log.ts';
import type { MetaDb } from '../common/metadb.ts';
import { Dict } from './dict.ts';
import { encodeRecord, itemsOf, type RecordMeta } from './pipeline.ts';
import {
  decodeDebug,
  decodeSyncBody,
  decodeSyncData,
  decodeSyncJs,
  decodeSyncJson,
  parseForm,
  type Payload,
  ProtocolError,
} from './protocol.ts';
import { RateLimiter } from './ratelimit.ts';
import { TRACK_TYPES, validateEvent } from './validate.ts';

export interface CollectorDeps {
  meta: MetaDb;
  cfg: CollectorConfig;
  trustProxy: boolean;
  append: (data: Buffer) => Promise<void>;
  /** 还没入库的字节数 */
  backlog: () => number;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

export function createCollector(deps: CollectorDeps): http.Server {
  const { meta, cfg } = deps;
  const ipLimit = new RateLimiter(cfg.ipRps);
  const appLimit = new RateLimiter(cfg.appEps);
  const projects = new Map<string, { project: Project | undefined; at: number }>();

  function findProject(appId: string): Project | undefined {
    const now = Date.now();
    const hit = projects.get(appId);
    // 不存在的 APPID 只缓存 1 秒，新建项目后马上就能上报
    if (hit && now - hit.at < (hit.project ? 30_000 : 1000)) return hit.project;
    const project = appId ? meta.projectByAppId(appId) : undefined;
    if (projects.size > 10_000) projects.clear();
    projects.set(appId, { project, at: now });
    return project;
  }

  function clientIp(req: IncomingMessage): string {
    if (deps.trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
      if (first) return first.slice(0, 64);
    }
    return (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  }

  function readBody(req: IncomingMessage): Promise<Buffer> {
    if (Number(req.headers['content-length'] ?? 0) > cfg.maxBodyBytes) {
      req.resume();
      return Promise.reject(new HttpError(413, `请求体超过 ${cfg.maxBodyBytes >> 20}MB 上限`));
    }
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > cfg.maxBodyBytes) {
          chunks.length = 0;
          reject(new HttpError(413, `请求体超过 ${cfg.maxBodyBytes >> 20}MB 上限`));
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function send(res: ServerResponse, status: number, body: unknown) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  }

  /** 校验 APPID 和频率后写入落盘队列。返回时数据已经 fsync。 */
  async function accept(p: Payload, m: Omit<RecordMeta, 'p'>): Promise<Project> {
    const project = findProject(p.appId);
    if (!project) throw new ProtocolError('APPID 不存在', -2);
    const count = itemsOf(p.parsed).length;
    if (count === 0) return project;
    if (!appLimit.allow(p.appId, count)) throw new HttpError(429, '该 APPID 上报过于频繁，请稍后重试');
    if (deps.backlog() > cfg.walMaxBytes) throw new HttpError(503, '待入库数据已达上限，请稍后重试');
    await deps.append(encodeRecord({ ...m, p: project.id }, p.body));
    return project;
  }

  /** 逐条检查，返回第一条不合格的原因。只用于调试模式。 */
  function check(project: Project, items: unknown[], recv: number) {
    const dict = new Dict(meta);
    for (const raw of items) {
      const v = validateEvent(raw, { recv, timezone: project.timezone, maxPastDays: cfg.maxPastDays, maxFutureDays: cfg.maxFutureDays });
      if (!v.ok) return { level: 2 as const, reason: v.reason, props: [] };
      const scope = TRACK_TYPES.has(v.ev.type) ? 'event' : 'user';
      const issues = [...v.ev.issues];
      for (const p of v.ev.props) {
        const r = dict.resolve(project.id, scope, p, recv, false);
        if (typeof r === 'string') issues.push({ name: p.name, reason: r });
      }
      if (issues.length) return { level: 1 as const, reason: issues.map((i) => `${i.name}：${i.reason}`).join('；'), props: issues };
    }
    return null;
  }

  async function debug(params: URLSearchParams, res: ServerResponse, ip: string) {
    const recv = Date.now();
    const p = decodeDebug(params);
    const project = findProject(p.appId);
    if (!project) return send(res, 200, { errorLevel: 2, errorProperties: [], errorReasons: ['APPID 不存在'] });
    let parsed: unknown;
    let bad: ReturnType<typeof check>;
    try {
      parsed = JSON.parse(p.body);
      bad = check(project, itemsOf(parsed), recv);
    } catch {
      bad = { level: 2, reason: 'data 不是合法的 JSON', props: [] };
    }
    // 调试模式按官方约定严格校验：有一个属性不合格，整条都不入库
    if (!p.dryRun) {
      if (!appLimit.allow(p.appId)) throw new HttpError(429, '该 APPID 上报过于频繁，请稍后重试');
      await deps.append(encodeRecord({ t: recv, p: project.id, ip, s: 'data_debug', c: 'fill', ...(bad ? { bad: '调试模式：' + bad.reason } : {}) }, p.body));
    }
    send(res, 200, {
      errorLevel: bad?.level ?? 0,
      errorProperties: bad?.props.map((x) => ({ propertyName: x.name, errorReason: x.reason })) ?? [],
      errorReasons: bad && bad.level === 2 ? [bad.reason] : [],
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://collector');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const ip = clientIp(req);

    if (path === '/health') return send(res, 200, { ok: true, backlogBytes: deps.backlog() });
    if (path === '/config') {
      return send(res, 200, { code: 0, msg: 'success', data: { sync_interval: 30, sync_batch_size: 30, disable_event_list: [] } });
    }

    // Web SDK 默认用图片发请求，数据在查询参数里
    const isGet = req.method === 'GET' && (path === '/sync_js' || path === '/data_debug');
    if (req.method !== 'POST' && !isGet) throw new HttpError(404, '接口不存在');
    if (!ipLimit.allow(ip)) throw new HttpError(429, '请求过于频繁，请稍后重试');
    const max = cfg.maxInflatedBytes;
    const m = { t: Date.now(), ip, s: path.slice(1) };

    switch (path) {
      case '/sync_js': {
        const params = isGet ? url.searchParams : parseForm(await readBody(req), req.headers);
        await accept(await decodeSyncJs(params, req.headers, max), { ...m, c: 'fill' });
        if (isGet) {
          res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': PIXEL.length, 'Cache-Control': 'no-store' });
          res.end(PIXEL);
          return;
        }
        break;
      }
      case '/sync':
      case '/sync_xcx':
        await accept(await decodeSyncBody(await readBody(req), req.headers, max), { ...m, c: 'fill' });
        break;
      case '/sync_server':
        await accept(await decodeSyncBody(await readBody(req), req.headers, max), m);
        break;
      case '/sync_data': {
        const p = decodeSyncData(parseForm(await readBody(req), req.headers));
        await acceptRest([p], p.debug, { ...m, ...(p.forceIp ? { c: 'force' as const } : {}) });
        break;
      }
      case '/sync_json': {
        const { payloads, debug: dbg } = await decodeSyncJson(await readBody(req), req.headers, max);
        await acceptRest(payloads, dbg, { ...m, ...(req.headers.client === '1' ? { c: 'force' as const } : {}) });
        break;
      }
      case '/data_debug':
        return debug(isGet ? url.searchParams : parseForm(await readBody(req), req.headers), res, ip);
      default:
        throw new HttpError(404, '接口不存在');
    }
    send(res, 200, { code: 0, msg: 'success' });
  }

  async function acceptRest(payloads: Payload[], dbg: boolean, m: Omit<RecordMeta, 'p'>) {
    for (const p of payloads) if (!findProject(p.appId)) throw new ProtocolError('APPID 不存在', -2);
    let reason = '';
    for (const p of payloads) {
      const project = await accept(p, m);
      if (dbg) reason ||= check(project, itemsOf(p.parsed), m.t)?.reason ?? '';
    }
    if (reason) throw new ProtocolError(reason);
  }

  // 图片方式上报把数据放在 URL 里，默认 16KB 的头部上限偏小
  const server = http.createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => {
    // 上报接口不使用 Cookie，允许任意来源；sendBeacon 固定带凭证，所以要回显具体来源
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? 'content-type',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return;
    }
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return res.destroy();
      if (e instanceof ProtocolError) return send(res, 200, { code: e.code, msg: e.message });
      if (e instanceof HttpError) return send(res, e.status, { code: -3, msg: e.message });
      if (!req.destroyed) log.error('处理上报失败', { path: req.url?.split('?')[0], error: errText(e) });
      send(res, 500, { code: -3, msg: '服务器内部错误，数据未接收' });
    });
  });
  server.keepAliveTimeout = 65_000;
  server.requestTimeout = 60_000;
  return server;
}
