import type { PropType } from '@gda/shared';
import { formatUtc, parseWall, wallToUtc } from '@gda/shared';

export const TRACK_TYPES = new Set(['track', 'track_update', 'track_overwrite']);
export const USER_TYPES = new Set(['user_set', 'user_setOnce', 'user_add', 'user_unset', 'user_append', 'user_uniq_append', 'user_del']);

const EVENT_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,49}$/;
const PROP_NAME = /^[a-zA-Z#][a-zA-Z0-9_]{0,49}$/;
const MAX_ID = 128;
const MAX_STRING_BYTES = 2048;
const MAX_LIST = 500;
const MAX_LIST_ITEM_BYTES = 255;
const MAX_OBJECT_KEYS = 100;
const MAX_NUMBER = 9e15;
const DAY = 86400_000;

export interface PropIssue {
  name: string;
  reason: string;
}

export type PropValue = string | number | boolean | string[];

export interface TypedProp {
  name: string;
  type: PropType;
  value: PropValue;
}

export interface ValidEvent {
  type: string;
  event: string;
  /** UTC 毫秒 */
  time: number;
  accountId: string;
  distinctId: string;
  uuid: string;
  eventId: string;
  firstCheckId: string;
  ip: string;
  appId: string;
  props: TypedProp[];
  issues: PropIssue[];
}

export interface ValidateContext {
  /** 服务端收到数据的时间 */
  recv: number;
  timezone: string;
  maxPastDays: number;
  maxFutureDays: number;
}

export type ValidateResult = { ok: true; ev: ValidEvent } | { ok: false; reason: string };

const fail = (reason: string): ValidateResult => ({ ok: false, reason });

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function idOf(v: unknown): string | null {
  if (v === undefined || v === null) return '';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' ? v : null;
}

/** 按 UTF-8 字节数截断，不切断多字节字符。 */
function clip(s: string, maxBytes: number): string {
  if (s.length * 3 <= maxBytes || Buffer.byteLength(s) <= maxBytes) return s;
  const buf = Buffer.from(s);
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.toString('utf8', 0, end);
}

/** 识别属性值的类型并规范化。返回字符串表示不合法的原因；null/undefined 视为没传。 */
export function classify(v: unknown): { type: PropType; value: PropValue; clipped?: boolean } | string | null {
  switch (typeof v) {
    case 'undefined':
      return null;
    case 'string': {
      if (v.length === 19 || v.length === 23) {
        const ms = parseWall(v);
        if (ms !== null) return { type: 'datetime', value: formatUtc(ms) };
      }
      const s = clip(v, MAX_STRING_BYTES);
      return { type: 'string', value: s, clipped: s !== v };
    }
    case 'number':
      if (!Number.isFinite(v) || Math.abs(v) > MAX_NUMBER) return '数值超出范围（-9E15 至 9E15）';
      return { type: 'number', value: v };
    case 'boolean':
      return { type: 'bool', value: v };
    case 'object': {
      if (v === null) return null;
      if (!Array.isArray(v)) {
        if (Object.keys(v).length > MAX_OBJECT_KEYS) return `对象的子属性超过 ${MAX_OBJECT_KEYS} 个`;
        return { type: 'object', value: JSON.stringify(v) };
      }
      if (v.length > MAX_LIST) return `列表超过 ${MAX_LIST} 个元素`;
      if (v.length > 0 && v.every(isObject)) return { type: 'object_list', value: JSON.stringify(v) };
      return {
        type: 'list',
        value: v.map((x) => clip(typeof x === 'string' ? x : typeof x === 'object' ? JSON.stringify(x) : String(x), MAX_LIST_ITEM_BYTES)),
      };
    }
    default:
      return '不支持的数据类型';
  }
}

/** 校验一条数据。只看数据本身，不查字典。 */
export function validateEvent(raw: unknown, ctx: ValidateContext): ValidateResult {
  if (!isObject(raw)) return fail('数据必须是 JSON 对象');
  if ('ekey' in raw && 'payload' in raw) return fail('收到加密数据，当前版本不支持加密上报，请在 SDK 中关闭 enableEncrypt');

  const type = raw['#type'];
  if (typeof type !== 'string' || !type) return fail('缺少 #type 字段');
  const isTrack = TRACK_TYPES.has(type);
  if (!isTrack && !USER_TYPES.has(type)) return fail(`#type 取值不支持：${type}`);

  const accountId = idOf(raw['#account_id']);
  const distinctId = idOf(raw['#distinct_id']);
  if (accountId === null) return fail('#account_id 必须是字符串');
  if (distinctId === null) return fail('#distinct_id 必须是字符串');
  if (!accountId && !distinctId) return fail('#account_id 和 #distinct_id 至少要传一个');
  if (accountId.length > MAX_ID) return fail(`#account_id 超过 ${MAX_ID} 个字符`);
  if (distinctId.length > MAX_ID) return fail(`#distinct_id 超过 ${MAX_ID} 个字符`);

  const rawProps = raw.properties ?? {};
  if (!isObject(rawProps)) return fail('properties 必须是 JSON 对象');

  let event = '';
  if (isTrack) {
    const name = raw['#event_name'];
    if (typeof name !== 'string' || !name) return fail('缺少 #event_name 字段');
    if (!EVENT_NAME.test(name)) return fail(`事件名不合法：${name.slice(0, 80)}。必须以字母开头，只含字母、数字和下划线，最长 50 个字符`);
    event = name;
  }

  const rawTime = raw['#time'];
  if (rawTime === undefined || rawTime === null || rawTime === '') return fail('缺少 #time 字段');
  const wall = typeof rawTime === 'string' ? parseWall(rawTime) : null;
  if (wall === null) return fail('#time 字段格式不对，需要 yyyy-MM-dd HH:mm:ss 或 yyyy-MM-dd HH:mm:ss.SSS');
  const zone = rawProps['#zone_offset'];
  const time =
    typeof zone === 'number' && zone >= -12 && zone <= 14 ? wall - Math.round(zone * 3600_000) : wallToUtc(wall, ctx.timezone);
  if (isTrack) {
    if (time < ctx.recv - ctx.maxPastDays * DAY) return fail(`#time 早于 ${ctx.maxPastDays} 天前，超出接收时限`);
    if (time > ctx.recv + ctx.maxFutureDays * DAY) return fail(`#time 晚于服务器时间 ${ctx.maxFutureDays} 天以上，超出接收时限`);
  }

  const eventId = idOf(raw['#event_id']) ?? '';
  if ((type === 'track_update' || type === 'track_overwrite') && !eventId) return fail(`${type} 缺少 #event_id 字段`);

  const props: TypedProp[] = [];
  const issues: PropIssue[] = [];
  if (type !== 'user_del') {
    for (const key in rawProps) {
      if (!PROP_NAME.test(key)) {
        issues.push({ name: key.slice(0, 80), reason: '属性名不合法。必须以字母开头（预置属性以 # 开头），只含字母、数字和下划线，最长 50 个字符' });
        continue;
      }
      const c = classify(rawProps[key]);
      if (c === null) continue;
      if (typeof c === 'string') {
        issues.push({ name: key, reason: c });
        continue;
      }
      if (c.clipped) issues.push({ name: key, reason: '文本超过 2KB，已截断' });
      if (type === 'user_add' && c.type !== 'number') {
        issues.push({ name: key, reason: 'user_add 只支持数值' });
        continue;
      }
      if ((type === 'user_append' || type === 'user_uniq_append') && c.type !== 'list') {
        issues.push({ name: key, reason: `${type} 只支持列表` });
        continue;
      }
      props.push({ name: key, type: c.type, value: c.value });
    }
  }

  return {
    ok: true,
    ev: {
      type,
      event,
      time,
      accountId,
      distinctId,
      uuid: idOf(raw['#uuid']) ?? '',
      eventId,
      firstCheckId: idOf(raw['#first_check_id']) ?? '',
      ip: typeof raw['#ip'] === 'string' ? raw['#ip'].slice(0, 64) : '',
      appId: typeof raw['#app_id'] === 'string' ? raw['#app_id'] : '',
      props,
      issues,
    },
  };
}
