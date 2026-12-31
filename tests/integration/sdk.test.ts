import { Analytics, detectPlatform, type Platform } from '@gda/sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Stack, startStack } from '../helpers.ts';

let s: Stack;
beforeAll(async () => void (s = await startStack()));
afterAll(() => s.close());

/** 可以控制网络状态的平台，存储在多个实例之间共享，用来模拟重启。 */
function fake(store = new Map<string, string>(), withKeys = false) {
  const net = { mode: 'ok' as 'ok' | 'down' | 'lost_reply', calls: 0 };
  const p: Platform = {
    name: 'test',
    get: (k) => store.get(k) ?? null,
    set: (k, v) => void store.set(k, v),
    remove: (k) => void store.delete(k),
    ...(withKeys ? { keys: () => [...store.keys()] } : {}),
    request: (url, body, _t, done) => {
      net.calls++;
      if (net.mode === 'down') return void setTimeout(() => done(0, ''), 1);
      fetch(url, { method: 'POST', body }).then(
        async (r) => (net.mode === 'lost_reply' ? done(0, '') : done(r.status, await r.text())),
        () => done(0, ''),
      );
    },
    props: () => ({ '#os': 'TestOS' }),
  };
  return { p, net, store };
}
const make = (p: Platform, extra = {}) => new Analytics({ appId: s.project.appId, serverUrl: s.url, platform: p, flushInterval: 60_000, ...extra });
const ev = (name: string) => s.rows(`SELECT * FROM events_${s.project.id} WHERE _event = '${name}' ORDER BY _seq`);

describe('轻量 SDK', () => {
  it('事件、公共属性、计时、用户属性和账号归并', async () => {
    const { p } = fake();
    const a = make(p);
    a.setSuperProperties({ channel: 'ch1' });
    a.setDynamicSuperProperties(() => ({ stage: 3 }));
    a.timeEvent('sdk_play');
    await new Promise((r) => setTimeout(r, 30));
    a.track('sdk_play', { mode: 'easy', at: new Date(2026, 11, 1, 8, 0, 0), bad: NaN, list: ['x', 'y'], nested: { k: 1 } });
    a.userSetOnce({ first_channel: 'ch1' });
    a.userSetOnce({ first_channel: 'ch2' });
    a.userAdd({ coins: 5 });
    a.userAdd({ coins: 7 });
    a.login('sdk_acc');
    a.track('sdk_play', { mode: 'hard', stage: 9 });
    await a.flush();
    expect(a.pending).toBe(0);
    await s.drain();
    const rows = await ev('sdk_play');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ channel: 'ch1', stage: 3, mode: 'easy', at: '2026-12-01 08:00:00.000', list: ['x', 'y'], '#os': 'TestOS', '#lib': 'gda_js', _account_id: '' });
    expect(rows[0]!['#duration']).toBeGreaterThan(0.02);
    expect(rows[0]!.bad).toBeUndefined();
    // 事件自己的属性优先于公共属性
    expect(rows[1]).toMatchObject({ stage: 9, _account_id: 'sdk_acc', '#duration': null });
    expect(rows[1]!._user_id).toBe(rows[0]!._user_id);
    expect(Math.abs(Date.parse(rows[0]!._time.replace(' ', 'T') + 'Z') - Date.now())).toBeLessThan(10_000);
    const [u] = await s.rows(`SELECT * FROM users_${s.project.id} FINAL WHERE _user_id = ${rows[0]!._user_id}`);
    expect(u).toMatchObject({ first_channel: 'ch1', coins: 12, _account_id: 'sdk_acc' });
  });

  it('断网时留在本地，重启后续传；响应丢失后重发不会重复入库', async () => {
    const f = fake();
    f.net.mode = 'down';
    const a = make(f.p);
    for (let i = 0; i < 5; i++) a.track('sdk_offline', { i });
    await a.flush();
    expect(a.pending).toBe(5);
    await new Promise((r) => setTimeout(r, 250));

    const b = make(f.p, { batchSize: 2 });
    expect(b.pending).toBe(5);
    expect(b.getDeviceId()).toBe(a.getDeviceId());
    f.net.mode = 'lost_reply';
    await b.flush();
    expect(b.pending).toBe(5);
    f.net.mode = 'ok';
    await b.flush();
    expect(b.pending).toBe(0);
    await s.drain();
    expect((await ev('sdk_offline')).map((r) => r.i)).toEqual([0, 1, 2, 3, 4]);
    expect([...f.store.keys()].some((k) => k.includes('_q_'))).toBe(false);
  });

  it('接管已关闭标签页遗留的数据，不动仍在使用的标签页', async () => {
    const f = fake(new Map(), true);
    const item = (n: string) => ({ '#type': 'track', '#event_name': n, '#time': '2026-12-20 10:00:00.000', '#uuid': crypto.randomUUID(), '#distinct_id': 'tab', properties: {} });
    f.store.set(`gda_${s.project.appId}_q_old`, JSON.stringify({ at: Date.now() - 120_000, items: [item('sdk_tab')] }));
    f.store.set(`gda_${s.project.appId}_q_live`, JSON.stringify({ at: Date.now(), items: [item('sdk_tab')] }));
    const a = make(f.p);
    expect(a.pending).toBe(1);
    await a.flush();
    expect(f.store.has(`gda_${s.project.appId}_q_live`)).toBe(true);
    expect(f.store.has(`gda_${s.project.appId}_q_old`)).toBe(false);
  });

  it('页面刷新后立即接管没发完的数据；切到后台不会被接管', async () => {
    const store = new Map<string, string>();
    const hide: ((closing: boolean) => void)[] = [];
    const f = fake(store, true);
    const a = make({ ...f.p, request: (_u, _b, _t, done) => done(0, ''), onHide: (cb) => hide.push(cb), onShow: () => {} });
    a.track('sdk_reload');
    a.track('sdk_reload');
    hide.forEach((cb) => cb(false));
    expect(make(fake(store, true).p).pending).toBe(0);
    hide.forEach((cb) => cb(true));
    const b = make(fake(store, true).p);
    expect(b.pending).toBe(2);
    await b.flush();
    await s.drain();
    expect(await s.rows(`SELECT count() n FROM events_${s.project.id} WHERE _event = 'sdk_reload'`)).toEqual([{ n: 2 }]);
  });

  it('首次事件按 checkId 只入库一次；APPID 错误时保留数据', async () => {
    const a = make(fake().p);
    a.trackFirst('sdk_first', {}, 'dev-1');
    a.trackFirst('sdk_first', {}, 'dev-1');
    a.trackFirst('sdk_first', {}, 'dev-2');
    await a.flush();
    await s.drain();
    expect(await ev('sdk_first')).toHaveLength(2);
    const b = new Analytics({ appId: 'wrong', serverUrl: s.url, platform: fake().p, flushInterval: 60_000 });
    b.track('x');
    await b.flush();
    expect(b.pending).toBe(1);
  });

  it('超过缓存上限丢弃最旧的', () => {
    const f = fake();
    f.net.mode = 'down';
    const a = make(f.p, { maxQueue: 3, batchSize: 100 });
    for (let i = 0; i < 6; i++) a.track('e', { i });
    expect(a.pending).toBe(3);
  });
});

describe('平台识别（模拟环境）', () => {
  afterEach(() => vi.unstubAllGlobals());

  const miniApi = () => {
    const store = new Map<string, unknown>();
    const hide: (() => void)[] = [];
    return {
      api: {
        getStorageSync: (k: string) => store.get(k) ?? '',
        setStorageSync: (k: string, v: unknown) => store.set(k, v),
        removeStorageSync: (k: string) => store.delete(k),
        getSystemInfoSync: () => ({ platform: 'ios', system: 'iOS 17.1', brand: 'iPhone', model: 'iPhone 15', screenWidth: 393, screenHeight: 852, language: 'zh_CN' }),
        request: (o: { url: string; data: string; success: (r: unknown) => void; fail: () => void }) =>
          fetch(o.url, { method: 'POST', body: o.data }).then(async (r) => o.success({ statusCode: r.status, data: await r.text() }), o.fail),
        onHide: (cb: () => void) => hide.push(cb),
        onShow: () => {},
      },
      hide,
    };
  };

  it.each([
    ['wx', 'wechat'],
    ['tt', 'douyin'],
  ])('%s 小游戏', async (key, name) => {
    const m = miniApi();
    vi.stubGlobal(key, m.api);
    const a = new Analytics({ appId: s.project.appId, serverUrl: s.url, flushInterval: 60_000, autoTrack: true });
    m.hide.forEach((cb) => cb());
    await a.flush();
    expect(a.pending).toBe(0);
    await s.drain();
    const [r] = await s.rows(`SELECT * FROM events_${s.project.id} WHERE _event = 'app_hide' AND \`#mp_platform\` = '${name}'`);
    expect(r).toMatchObject({ '#device_model': 'iPhone 15', '#os_version': '17.1' });
  });

  it('微信内网页有 wx 对象但不是小游戏，走网页适配', () => {
    vi.stubGlobal('wx', { config() {} });
    vi.stubGlobal('document', { addEventListener() {} });
    expect(detectPlatform().name).toBe('web');
  });

  it('Cocos Creator 原生', () => {
    const store = new Map<string, string>();
    const on = vi.fn();
    vi.stubGlobal('cc', {
      sys: { isNative: true, os: 'Android', osVersion: '14', language: 'zh', localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } },
      game: { on },
      Game: { EVENT_HIDE: 'game_on_hide', EVENT_SHOW: 'game_on_show' },
      view: { getFrameSize: () => ({ width: 1080, height: 2400 }) },
    });
    const p = detectPlatform();
    expect(p.name).toBe('cocos');
    expect(p.props()).toMatchObject({ '#os': 'Android', '#screen_width': 1080 });
    p.onHide!(() => {});
    expect(on).toHaveBeenCalledWith('game_on_hide', expect.any(Function));
  });
});
