import type { IncomingHttpHeaders } from 'node:http';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gunzip = promisify(zlib.gunzip);

/** 能直接回给客户端的协议错误。code 与官方 SDK 的约定一致：-1 数据无效，-2 APPID 无效。 */
export class ProtocolError extends Error {
  readonly code: number;
  constructor(message: string, code = -1) {
    super(message);
    this.code = code;
  }
}

export interface Payload {
  appId: string;
  /** JSON 原文，可能是数组、单条或 {data: []} */
  body: string;
  parsed: unknown;
}

export interface DebugPayload {
  appId: string;
  body: string;
  dryRun: boolean;
}

async function inflate(buf: Buffer, max: number): Promise<Buffer> {
  try {
    return await gunzip(buf, { maxOutputLength: max });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new ProtocolError(`解压后超过 ${max >> 20}MB 上限`);
    throw new ProtocolError('gzip 解压失败');
  }
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new ProtocolError('请求体不是合法的 JSON');
  }
}

const isGzip = (b: Buffer) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

function headerOf(headers: IncomingHttpHeaders, name: string): string {
  const v = headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? '';
}

/** 只为 sendBeacon 的 FormData 准备：文本字段，不支持文件。 */
export function parseMultipart(buf: Buffer, contentType: string): URLSearchParams {
  const out = new URLSearchParams();
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) throw new ProtocolError('multipart 请求缺少 boundary');
  const text = buf.toString('utf8');
  for (const part of text.split('--' + (m[1] ?? m[2]))) {
    const sep = part.indexOf('\r\n\r\n');
    if (sep < 0) continue;
    const name = /name="([^"]*)"/i.exec(part.slice(0, sep))?.[1];
    if (name) out.append(name, part.slice(sep + 4).replace(/\r\n$/, ''));
  }
  return out;
}

export function parseForm(buf: Buffer, headers: IncomingHttpHeaders): URLSearchParams {
  const ct = headerOf(headers, 'content-type');
  return ct.startsWith('multipart/form-data') ? parseMultipart(buf, ct) : new URLSearchParams(buf.toString('utf8'));
}

/** base64 文本，内容可能是 JSON，也可能是 gzip 后的 JSON。 */
async function decodeBase64(text: string, max: number): Promise<string> {
  const raw = Buffer.from(text, 'base64');
  if (!raw.length) throw new ProtocolError('data 不是合法的 base64');
  return (isGzip(raw) ? await inflate(raw, max) : raw).toString('utf8');
}

function appIdOf(parsed: unknown, headers: IncomingHttpHeaders): string {
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const v = (parsed as Record<string, unknown>)['#app_id'];
    if (typeof v === 'string') return v;
  }
  return headerOf(headers, 'appid');
}

/** Web SDK：GET（图片方式）或 POST 表单，data = base64(JSON)。 */
export async function decodeSyncJs(params: URLSearchParams, headers: IncomingHttpHeaders, max: number): Promise<Payload> {
  const data = params.get('data');
  if (!data) throw new ProtocolError('缺少 data 参数');
  // URLSearchParams 会把没有转义的 + 解析成空格
  const body = await decodeBase64(data.replaceAll(' ', '+'), max);
  const parsed = parse(body);
  return { appId: appIdOf(parsed, headers), body, parsed };
}

/** 小程序和小游戏 SDK（明文 JSON）、原生 SDK（base64(gzip(JSON))）、服务端 SDK（gzip 字节流，头部带 appid 和 compress）。 */
export async function decodeSyncBody(buf: Buffer, headers: IncomingHttpHeaders, max: number): Promise<Payload> {
  const compress = headerOf(headers, 'compress').toLowerCase();
  if (compress && !['gzip', 'none', '0', '1'].includes(compress)) {
    throw new ProtocolError(`不支持的压缩方式 ${compress}，请改用 gzip 或 none`);
  }
  let body: string;
  if (isGzip(buf)) body = (await inflate(buf, max)).toString('utf8');
  else {
    const first = buf.toString('latin1', 0, 64).trimStart()[0];
    body = first === '{' || first === '[' ? buf.toString('utf8') : await decodeBase64(buf.toString('latin1'), max);
  }
  const parsed = parse(body);
  return { appId: appIdOf(parsed, headers), body, parsed };
}

/** RESTful 接口 /sync_data：appid + data 或 data_list。 */
export function decodeSyncData(params: URLSearchParams): Payload & { debug: boolean; forceIp: boolean } {
  const body = params.get('data_list') ?? params.get('data');
  if (!body) throw new ProtocolError('缺少 data 或 data_list 参数');
  return {
    appId: params.get('appid') ?? '',
    body,
    parsed: parse(body),
    debug: params.get('debug') === '1',
    forceIp: params.get('client') === '1',
  };
}

/** RESTful 接口 /sync_json：单个 {appid, data} 或它的数组，每条可以有不同的 APPID。 */
export async function decodeSyncJson(buf: Buffer, headers: IncomingHttpHeaders, max: number): Promise<{ payloads: Payload[]; debug: boolean }> {
  const { parsed } = await decodeSyncBody(buf, headers, max);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const byApp = new Map<string, unknown[]>();
  for (const it of list as Record<string, unknown>[]) {
    if (typeof it !== 'object' || it === null || typeof it.appid !== 'string' || it.data === undefined) {
      throw new ProtocolError('每条数据都需要 appid 和 data 字段');
    }
    const arr = byApp.get(it.appid) ?? [];
    arr.push(...(Array.isArray(it.data) ? it.data : [it.data]));
    byApp.set(it.appid, arr);
  }
  const single = !Array.isArray(parsed) && Number((parsed as Record<string, unknown>).debug) === 1;
  return {
    payloads: [...byApp].map(([appId, items]) => ({ appId, body: JSON.stringify(items), parsed: items })),
    debug: single,
  };
}

export function decodeDebug(params: URLSearchParams): DebugPayload {
  const body = params.get('data');
  if (!body) throw new ProtocolError('缺少 data 参数');
  return { appId: params.get('appid') ?? '', body, dryRun: params.get('dryRun') === '1' };
}
