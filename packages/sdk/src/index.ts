import { detectPlatform, type Platform, type Props } from './platform.ts';

export type { Platform, Props } from './platform.ts';
export { detectPlatform } from './platform.ts';

export const SDK_VERSION = '0.1.0';

export interface Options {
  /** 管理端「项目设置」里的 APPID */
  appId: string;
  /** 上报地址，例如 https://collect.example.com */
  serverUrl: string;
  /** 每批最多条数，默认 50 */
  batchSize?: number;
  /** 自动上报间隔（毫秒），默认 3000 */
  flushInterval?: number;
  /** 本地最多缓存条数，超出时丢弃最旧的，默认 2000 */
  maxQueue?: number;
  /** 请求超时（毫秒），默认 10000 */
  timeout?: number;
  /** 自动采集 app_start、app_show、app_hide（带 #duration），默认关闭 */
  autoTrack?: boolean;
  /** 在控制台打印每条数据和上报结果 */
  debug?: boolean;
  /** 自定义平台适配，默认自动识别 */
  platform?: Platform;
}

interface Item extends Props {
  '#type': string;
}

interface Saved {
  at: number;
  items: Item[];
}

const RETRY_MAX = 60_000;
/** 超过这个时间没有更新的队列，视为所在标签页已经关闭 */
const ORPHAN_MS = 60_000;
const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,49}$/;

function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 3) | 8).toString(16);
  });
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function formatTime(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** 日期转成约定的文本格式，去掉无法上报的值。 */
function normalize(v: unknown): unknown {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : formatTime(v);
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (Array.isArray(v)) return v.map(normalize).filter((x) => x !== undefined);
  if (v === null || typeof v === 'function' || typeof v === 'symbol') return undefined;
  if (typeof v === 'object') return normalizeProps(v as Props);
  return v;
}

function normalizeProps(p: Props | undefined): Props {
  const out: Props = {};
  for (const k of Object.keys(p ?? {})) {
    const v = normalize(p![k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export class Analytics {
  private readonly o: Required<Omit<Options, 'platform'>>;
  private readonly p: Platform;
  private readonly prefix: string;
  private readonly queueKey: string;
  private readonly device: Props;
  private queue: Item[] = [];
  private distinctId: string;
  private accountId: string;
  private superProps: Props;
  private dynamicProps: (() => Props) | null = null;
  private readonly timers: Record<string, number> = {};
  private sending = false;
  private retryAt = 0;
  private fails = 0;
  private batch: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private waiters: (() => void)[] = [];
  /** 页面正在卸载，剩下的数据可以立即交给下一个页面 */
  private closing = false;

  constructor(options: Options) {
    if (!options.appId || !options.serverUrl) throw new Error('需要填写 appId 和 serverUrl');
    this.o = { batchSize: 50, flushInterval: 3000, maxQueue: 2000, timeout: 10_000, autoTrack: false, debug: false, ...options };
    this.batch = this.o.batchSize;
    this.p = options.platform ?? detectPlatform();
    this.prefix = `gda_${options.appId}_`;
    this.queueKey = this.prefix + 'q_' + (this.p.keys ? uuid().slice(0, 8) : 'main');

    let deviceId = this.p.get(this.prefix + 'device');
    if (!deviceId) this.p.set(this.prefix + 'device', (deviceId = uuid()));
    this.distinctId = this.p.get(this.prefix + 'distinct') ?? deviceId;
    this.accountId = this.p.get(this.prefix + 'account') ?? '';
    this.superProps = this.readJson<Props>(this.prefix + 'super') ?? {};
    this.device = { '#lib': 'gda_js', '#lib_version': SDK_VERSION, '#device_id': deviceId, ...this.p.props() };

    this.queue = this.readJson<Saved>(this.queueKey)?.items ?? [];
    this.adoptOrphans();
    this.p.onHide?.((closing) => {
      this.closing ||= closing;
      this.save();
      void this.flush();
    });
    this.p.onShow?.(() => void (this.closing = false));
    if (this.o.autoTrack) this.startAutoTrack();
    if (this.queue.length) this.schedule(0);
  }

  // ---- 事件 ----

  /** 上报事件。time 默认为当前时间。 */
  track(event: string, props?: Props, time?: Date): void {
    this.event('track', event, props, time);
  }

  /** 首次事件：同一个 checkId（默认设备 ID）只会入库一次。 */
  trackFirst(event: string, props?: Props, checkId?: string, time?: Date): void {
    this.event('track', event, props, time, { '#first_check_id': checkId ?? (this.device['#device_id'] as string) });
  }

  /** 开始计时，下一次上报同名事件时自动带上 #duration（秒）。 */
  timeEvent(event: string): void {
    this.timers[event] = Date.now();
  }

  // ---- 用户属性 ----

  userSet(props: Props): void {
    this.user('user_set', props);
  }
  userSetOnce(props: Props): void {
    this.user('user_setOnce', props);
  }
  userAdd(props: Record<string, number>): void {
    this.user('user_add', props);
  }
  userAppend(props: Record<string, unknown[]>): void {
    this.user('user_append', props);
  }
  userUniqAppend(props: Record<string, unknown[]>): void {
    this.user('user_uniq_append', props);
  }
  userUnset(...names: string[]): void {
    this.user('user_unset', Object.fromEntries(names.map((n) => [n, 0])));
  }
  userDelete(): void {
    this.user('user_del', {});
  }

  // ---- 身份 ----

  /** 登录后调用，之后的数据都带账号 ID。 */
  login(accountId: string): void {
    this.accountId = String(accountId);
    this.p.set(this.prefix + 'account', this.accountId);
  }
  logout(): void {
    this.accountId = '';
    this.p.remove(this.prefix + 'account');
  }
  /** 用自己的访客 ID（如 openid）代替自动生成的 ID，应在上报任何事件之前调用。 */
  identify(distinctId: string): void {
    this.distinctId = String(distinctId);
    this.p.set(this.prefix + 'distinct', this.distinctId);
  }
  getDistinctId(): string {
    return this.distinctId;
  }
  getAccountId(): string {
    return this.accountId;
  }
  getDeviceId(): string {
    return this.device['#device_id'] as string;
  }

  // ---- 公共属性 ----

  setSuperProperties(props: Props): void {
    this.superProps = { ...this.superProps, ...normalizeProps(props) };
    this.p.set(this.prefix + 'super', JSON.stringify(this.superProps));
  }
  unsetSuperProperty(name: string): void {
    delete this.superProps[name];
    this.p.set(this.prefix + 'super', JSON.stringify(this.superProps));
  }
  clearSuperProperties(): void {
    this.superProps = {};
    this.p.remove(this.prefix + 'super');
  }
  setDynamicSuperProperties(fn: (() => Props) | null): void {
    this.dynamicProps = fn;
  }

  // ---- 发送 ----

  /** 立即上报。队列发完，或这一次尝试失败后返回；失败的数据留在本地稍后重试。 */
  flush(): Promise<void> {
    this.retryAt = 0;
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.send();
    });
  }

  /** 还没有上报成功的条数 */
  get pending(): number {
    return this.queue.length;
  }

  private event(type: string, event: string, props?: Props, time?: Date, extra?: Props): void {
    if (!NAME_RE.test(event)) this.warn(`事件名「${event}」不合法：需以字母开头，只含字母、数字、下划线，最长 50 位`);
    const now = time ?? new Date();
    const auto: Props = { ...this.device, '#zone_offset': -now.getTimezoneOffset() / 60 };
    const started = this.timers[event];
    if (started !== undefined) {
      auto['#duration'] = Math.max(0, (Date.now() - started) / 1000);
      delete this.timers[event];
    }
    let dynamic: Props = {};
    try {
      dynamic = this.dynamicProps?.() ?? {};
    } catch (e) {
      this.warn('动态公共属性执行出错：' + String(e));
    }
    this.push({ '#type': type, '#event_name': event, ...extra }, { ...auto, ...this.superProps, ...normalizeProps(dynamic), ...normalizeProps(props) }, now);
  }

  private user(type: string, props: Props): void {
    this.push({ '#type': type }, normalizeProps(props), new Date());
  }

  private push(head: Item, properties: Props, time: Date): void {
    const item: Item = {
      ...head,
      '#time': formatTime(time),
      '#uuid': uuid(),
      '#distinct_id': this.distinctId,
      ...(this.accountId ? { '#account_id': this.accountId } : {}),
      properties,
    };
    this.queue.push(item);
    if (this.queue.length > this.o.maxQueue) {
      this.queue.splice(0, this.queue.length - this.o.maxQueue);
      this.warn('本地缓存已满，丢弃了最旧的数据');
    }
    if (this.o.debug) console.log('[gda]', item);
    // 合并短时间内的多次写入
    this.saveTimer ??= setTimeout(() => this.save(), 200);
    this.schedule(this.queue.length >= this.batch ? 0 : this.o.flushInterval);
  }

  private schedule(delay: number): void {
    const wait = Math.max(delay, this.retryAt - Date.now());
    if (this.timer !== null) {
      if (wait > 0) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.send();
    }, wait);
  }

  private send(): void {
    if (this.sending) return;
    if (!this.queue.length) return this.settle();
    const items = this.queue.slice(0, this.batch);
    this.sending = true;
    const url = this.o.serverUrl.replace(/\/+$/, '').replace(/\/sync_xcx$/, '') + '/sync_xcx';
    const body = JSON.stringify({ '#app_id': this.o.appId, '#flush_time': Date.now(), data: items });
    this.p.request(url, body, this.o.timeout, (status, text) => {
      this.sending = false;
      this.onResult(items, status, text);
    });
  }

  private onResult(items: Item[], status: number, text: string): void {
    let code: unknown;
    let msg = '';
    try {
      const r = JSON.parse(text) as { code: unknown; msg?: string };
      code = r.code;
      msg = r.msg ?? '';
    } catch {
      // 不是上报接口的响应（例如网关错误页），按失败处理
    }
    const accepted = status === 200 && code === 0;
    const invalid = status === 200 && code === -1;
    if (status === 413 && items.length > 1) {
      this.batch = Math.max(1, Math.floor(items.length / 2));
      return this.schedule(0);
    }
    if (accepted || invalid || status === 413) {
      if (!accepted) this.warn(`${items.length} 条数据被拒绝，不再重试：${msg || status}`);
      // 等待期间队列头部可能因为超出上限被丢弃，按对象移除而不是按数量
      const done = new Set(items);
      this.queue = this.queue.filter((i) => !done.has(i));
      this.fails = 0;
      this.retryAt = 0;
      this.save();
      if (this.o.debug && accepted) console.log(`[gda] 已上报 ${items.length} 条`);
      if (this.queue.length) return this.send();
      return this.settle();
    }
    this.fails++;
    const delay = Math.min(1000 * 2 ** this.fails, RETRY_MAX);
    this.retryAt = Date.now() + delay * (0.5 + Math.random() / 2);
    this.warn(`上报失败（${status ? `HTTP ${status} ${msg}` : '网络错误'}），数据保留在本地，稍后重试`);
    this.schedule(0);
    this.settle();
  }

  private settle(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  // ---- 本地存储 ----

  private readJson<T>(key: string): T | null {
    try {
      return JSON.parse(this.p.get(key) ?? 'null') as T | null;
    } catch {
      return null;
    }
  }

  private save(): void {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      if (this.queue.length) this.p.set(this.queueKey, JSON.stringify({ at: this.closing ? 0 : Date.now(), items: this.queue } satisfies Saved));
      else this.p.remove(this.queueKey);
    } catch (e) {
      this.warn('写入本地存储失败：' + String(e));
    }
  }

  /** 接管已关闭标签页没发完的数据。万一两个标签页同时接管，服务端会按 uuid 去重。 */
  private adoptOrphans(): void {
    for (const k of this.p.keys?.() ?? []) {
      if (k.indexOf(this.prefix + 'q_') !== 0 || k === this.queueKey) continue;
      const s = this.readJson<Saved>(k);
      if (s && Date.now() - s.at < ORPHAN_MS) continue;
      this.p.remove(k);
      if (s) this.queue = s.items.concat(this.queue);
    }
    if (this.queue.length) this.save();
  }

  private startAutoTrack(): void {
    this.track('app_start');
    let shownAt: number | null = Date.now();
    this.p.onShow?.(() => {
      if (shownAt !== null) return;
      shownAt = Date.now();
      this.track('app_show');
    });
    this.p.onHide?.(() => {
      if (shownAt === null) return;
      this.track('app_hide', { '#duration': (Date.now() - shownAt) / 1000 });
      shownAt = null;
      this.save();
      void this.flush();
    });
  }

  private warn(msg: string): void {
    if (this.o.debug) console.warn('[gda] ' + msg);
  }
}

export function createAnalytics(options: Options): Analytics {
  return new Analytics(options);
}
