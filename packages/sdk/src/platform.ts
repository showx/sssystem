export type Props = Record<string, unknown>;

export interface Platform {
  /** 写入 #lib 之外的平台标识，如 web、wechat、douyin、cocos */
  name: string;
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  /** 列出所有键，用来找回其他标签页没发完的数据；单实例平台不需要 */
  keys?(): string[];
  /** 完成后回调 HTTP 状态码（网络错误为 0）和响应文本 */
  request(url: string, body: string, timeoutMs: number, done: (status: number, text: string) => void): void;
  onShow?(cb: () => void): void;
  /** closing 表示页面正在卸载，而不只是切到后台 */
  onHide?(cb: (closing: boolean) => void): void;
  /** 设备信息，会附加到每条事件 */
  props(): Props;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const g = globalThis as any;

function clean(p: Props): Props {
  const out: Props = {};
  for (const k of Object.keys(p)) if (p[k] !== undefined && p[k] !== null && p[k] !== '') out[k] = p[k];
  return out;
}

/** 微信、抖音小游戏和小程序。两家的接口同名。 */
function miniGame(api: any, name: string): Platform {
  return {
    name,
    get: (k) => {
      const v = api.getStorageSync(k);
      return typeof v === 'string' && v ? v : null;
    },
    set: (k, v) => api.setStorageSync(k, v),
    remove: (k) => api.removeStorageSync(k),
    request: (url, body, timeout, done) =>
      api.request({
        url,
        method: 'POST',
        data: body,
        dataType: 'text',
        timeout,
        header: { 'content-type': 'text/plain' },
        success: (r: any) => done(r.statusCode, typeof r.data === 'string' ? r.data : JSON.stringify(r.data)),
        fail: () => done(0, ''),
      }),
    onShow: (cb) => api.onShow?.(cb) ?? api.onAppShow?.(cb),
    onHide: (cb) => (api.onHide ?? api.onAppHide)?.call(api, () => cb(false)),
    props: () => {
      let i: any = {};
      try {
        i = api.getDeviceInfo ? { ...api.getDeviceInfo(), ...api.getWindowInfo?.(), ...api.getAppBaseInfo?.() } : api.getSystemInfoSync();
      } catch {
        // 取不到设备信息时照常上报
      }
      const sys = String(i.system ?? '');
      return clean({
        '#mp_platform': name,
        '#os': i.platform,
        '#os_version': sys.split(' ')[1] ?? sys,
        '#manufacturer': i.brand,
        '#device_model': i.model,
        '#screen_width': i.screenWidth,
        '#screen_height': i.screenHeight,
        '#system_language': i.language,
      });
    },
  };
}

function xhr(url: string, body: string, timeout: number, done: (status: number, text: string) => void) {
  const x = new g.XMLHttpRequest();
  x.open('POST', url, true);
  // 纯文本请求不触发跨域预检
  x.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8');
  x.timeout = timeout;
  x.onload = () => done(x.status, x.responseText);
  x.onerror = x.ontimeout = x.onabort = () => done(0, '');
  x.send(body);
}

function cocos(cc: any): Platform {
  const store = cc.sys?.localStorage ?? g.localStorage;
  return {
    name: 'cocos',
    get: (k) => store.getItem(k),
    set: (k, v) => store.setItem(k, v),
    remove: (k) => store.removeItem(k),
    request: xhr,
    // 事件名取自 cc.Game.EVENT_SHOW / EVENT_HIDE，2.x 和 3.x 一致
    onShow: (cb) => cc.game?.on?.(cc.Game?.EVENT_SHOW ?? cc.game.EVENT_SHOW ?? 'game_on_show', cb),
    onHide: (cb) => cc.game?.on?.(cc.Game?.EVENT_HIDE ?? cc.game.EVENT_HIDE ?? 'game_on_hide', () => cb(false)),
    props: () => {
      const size = cc.view?.getFrameSize?.() ?? {};
      return clean({
        '#os': cc.sys?.os,
        '#os_version': cc.sys?.osVersion === undefined ? undefined : String(cc.sys.osVersion),
        '#system_language': cc.sys?.languageCode ?? cc.sys?.language,
        '#screen_width': size.width,
        '#screen_height': size.height,
      });
    },
  };
}

function browserOs(ua: string): string | undefined {
  for (const [re, os] of [
    [/HarmonyOS|OpenHarmony/, 'HarmonyOS'],
    [/iPhone|iPad|iPod/, 'iOS'],
    [/Android/, 'Android'],
    [/Windows/, 'Windows'],
    [/Mac OS X/, 'Mac OS X'],
    [/Linux/, 'Linux'],
  ] as const)
    if (re.test(ua)) return os;
  return undefined;
}

function web(): Platform {
  const memory: Record<string, string> = {};
  // 隐私模式或 iframe 里读 localStorage 可能抛错，退回内存
  const safe = <T>(fn: () => T, fallback: () => T): T => {
    try {
      return fn();
    } catch {
      return fallback();
    }
  };
  return {
    name: 'web',
    get: (k) => safe(() => g.localStorage.getItem(k), () => memory[k] ?? null),
    set: (k, v) => safe(() => g.localStorage.setItem(k, v), () => void (memory[k] = v)),
    remove: (k) => safe(() => g.localStorage.removeItem(k), () => void delete memory[k]),
    keys: () => safe(() => Object.keys(g.localStorage), () => Object.keys(memory)),
    request: (url, body, timeout, done) => {
      // keepalive 请求在页面关闭后仍会发出，浏览器限制 64KB
      if (typeof g.fetch === 'function' && body.length < 20_000 && g.document?.visibilityState === 'hidden') {
        g.fetch(url, { method: 'POST', body, keepalive: true }).then(
          (r: Response) => r.text().then((t) => done(r.status, t)),
          () => done(0, ''),
        );
      } else xhr(url, body, timeout, done);
    },
    onShow: (cb) => {
      g.document?.addEventListener('visibilitychange', () => g.document.visibilityState === 'visible' && cb());
      g.addEventListener?.('pageshow', (e: any) => e.persisted && cb());
    },
    onHide: (cb) => {
      g.document?.addEventListener('visibilitychange', () => g.document.visibilityState === 'hidden' && cb(false));
      g.addEventListener?.('pagehide', () => cb(true));
    },
    props: () => {
      const n = g.navigator ?? {};
      return clean({
        '#os': browserOs(n.userAgent ?? ''),
        '#system_language': n.language,
        '#screen_width': g.screen?.width,
        '#screen_height': g.screen?.height,
      });
    },
  };
}

/** 按运行环境选择适配。小游戏优先：Cocos 发布到微信、抖音时应该走平台自己的接口。 */
export function detectPlatform(): Platform {
  // 微信内网页也有 wx 对象，但没有 getStorageSync
  for (const [key, name] of [['tt', 'douyin'], ['wx', 'wechat']] as const) {
    const api = g[key];
    if (api && typeof api.getStorageSync === 'function' && typeof api.request === 'function') return miniGame(api, name);
  }
  if (g.cc?.sys && (g.cc.sys.isNative || !g.document)) return cocos(g.cc);
  return web();
}
