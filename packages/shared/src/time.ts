import type { DateBound, DateRange } from './types.ts';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTimezone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

const offsetCache = new Map<string, number>();

/** 某一时刻该时区相对 UTC 的偏移（毫秒）。按小时缓存，Intl 每次调用约几微秒，逐条事件调用太贵。 */
export function tzOffset(tz: string, utcMs: number): number {
  // 半小时粒度可以覆盖所有现行时区的夏令时切换点
  const slot = Math.floor(utcMs / (HOUR / 2));
  const key = tz + slot;
  const cached = offsetCache.get(key);
  if (cached !== undefined) return cached;
  const base = slot * (HOUR / 2);
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(base)) p[part.type] = Number(part.value);
  const off = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - base;
  if (offsetCache.size > 200_000) offsetCache.clear();
  offsetCache.set(key, off);
  return off;
}

/** 把某时区的墙上时间（以 UTC 毫秒表示）换成真实 UTC 毫秒。 */
export function wallToUtc(wallMs: number, tz: string): number {
  const guess = wallMs - tzOffset(tz, wallMs);
  return wallMs - tzOffset(tz, guess);
}

const TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?)?$/;

/** 解析 yyyy-MM-dd HH:mm:ss[.SSS]，返回把它当作 UTC 时的毫秒数；非法返回 null。 */
export function parseWall(s: string, requireTime = true): number | null {
  const m = TIME_RE.exec(s);
  if (!m || (requireTime && m[4] === undefined)) return null;
  const [y, mo, d, h, mi, se] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0)) as [number, number, number, number, number, number];
  if (h > 23 || mi > 59 || se > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi, se, Number((m[7] ?? '0').padEnd(3, '0')));
  const back = new Date(ms);
  if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms;
}

/** UTC 毫秒 → 'yyyy-MM-dd HH:mm:ss.SSS'（UTC） */
export function formatUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 23);
}

export function formatInTz(ms: number, tz: string): string {
  return formatUtc(ms + tzOffset(tz, ms));
}

export function dateInTz(ms: number, tz: string): string {
  return formatInTz(ms, tz).slice(0, 10);
}

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(date + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
}

export function diffDays(from: string, to: string): number {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / DAY);
}

export function resolveBound(b: DateBound, today: string): string {
  return b.type === 'abs' ? b.date : addDays(today, -b.days);
}

/** 解析成具体日期；起止颠倒时自动交换。 */
export function resolveRange(r: DateRange, today: string): { start: string; end: string } {
  const start = resolveBound(r.start, today);
  const end = resolveBound(r.end, today);
  return start <= end ? { start, end } : { start: end, end: start };
}

export function describeRange(r: DateRange): string {
  const { start, end } = r;
  if (start.type === 'rel' && end.type === 'rel') {
    if (start.days === end.days) return start.days === 0 ? '今日' : start.days === 1 ? '昨日' : `${start.days} 天前`;
    if (end.days === 0) return `最近 ${start.days + 1} 天`;
    if (end.days === 1) return `过去 ${start.days} 天`;
    return `${start.days} 天前 → ${end.days} 天前`;
  }
  const one = (b: DateBound) =>
    b.type === 'abs' ? b.date.replaceAll('-', '/') : b.days === 0 ? '今日' : b.days === 1 ? '昨日' : `${b.days} 天前`;
  return `${one(start)} → ${one(end)}`;
}
