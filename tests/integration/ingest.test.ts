import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fmtNow, type Stack, startStack, track } from '../helpers.ts';

const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('上报与入库', () => {
  let s: Stack;
  beforeAll(async () => void (s = await startStack()));
  afterAll(() => s.close());
  const events = () => `events_${s.project.id}`;
  const users = () => `users_${s.project.id}`;

  it('各端的请求格式都能接收', async () => {
    const appId = s.project.appId;
    const ev = (name: string) => track('fmt', name, fmtNow(), { 等级: 1, level: 3, ok: true, tags: ['a', 1], at: '2026-01-02 03:04:05' });
    const wrap = (name: string) => JSON.stringify({ data: [ev(name)], '#app_id': appId, '#flush_time': Date.now() });

    // Web：表单 + base64
    const form = new URLSearchParams({ data: b64(wrap('web_post')), ext: 'crc=1', version: '2.7.3' });
    expect((await s.post('/sync_js', '&' + form.toString(), { 'content-type': 'application/x-www-form-urlencoded' })).json.code).toBe(0);
    // Web：图片 GET
    const img = await fetch(`${s.url}/sync_js?${new URLSearchParams({ data: b64(wrap('web_image')) })}`);
    expect(img.headers.get('content-type')).toBe('image/gif');
    // Web：sendBeacon 的 FormData
    const fd = new FormData();
    fd.append('data', b64(wrap('web_beacon')));
    expect((await s.post('/sync_js', fd)).json.code).toBe(0);
    // 小程序：明文 JSON
    expect((await s.post('/sync_xcx', wrap('mini'), { 'content-type': 'application/json' })).json.code).toBe(0);
    // Android / iOS / Unity：base64(gzip(JSON))，text/plain
    expect((await s.post('/sync', zlib.gzipSync(wrap('native')).toString('base64'), { 'content-type': 'text/plain' })).json.code).toBe(0);
    // 服务端：gzip 字节流或明文数组，APPID 在请求头
    const arr = JSON.stringify([ev('server_gzip')]);
    expect((await s.post('/sync_server', zlib.gzipSync(arr), { appid: appId, compress: 'gzip' })).json.code).toBe(0);
    expect((await s.post('/sync_server', JSON.stringify([ev('server_none')]), { appid: appId, compress: 'none' })).json.code).toBe(0);
    // RESTful
    expect((await s.post('/sync_data', new URLSearchParams({ appid: appId, data: JSON.stringify(ev('rest_one')) }))).json.code).toBe(0);
    expect((await s.post('/sync_data', new URLSearchParams({ appid: appId, data_list: JSON.stringify([ev('rest_list')]) }))).json.code).toBe(0);
    expect((await s.post('/sync_json', JSON.stringify([{ appid: appId, data: ev('rest_json') }]))).json.code).toBe(0);
    // 调试
    expect((await s.post('/data_debug', new URLSearchParams({ appid: appId, source: 'client', dryRun: '0', deviceId: 'x', data: JSON.stringify(ev('debug')) }))).json.errorLevel).toBe(0 + 1); // 含中文属性名，严格模式拒绝
    const clean = { ...track('fmt', 'debug_get', fmtNow()), '#account_id': '' };
    const viaGet = await fetch(`${s.url}/data_debug?${new URLSearchParams({ appid: appId, source: 'client', data: JSON.stringify(clean) })}`);
    expect((await viaGet.json()).errorLevel).toBe(0);
    await s.drain();

    const got = await s.rows(`SELECT _event, level, ok, tags, toString(at) at FROM ${events()} WHERE _distinct_id = 'fmt' ORDER BY _event`);
    expect(got.map((r) => r._event)).toEqual(['debug_get', 'mini', 'native', 'rest_json', 'rest_list', 'rest_one', 'server_gzip', 'server_none', 'web_beacon', 'web_image', 'web_post']);
    expect(got[1]).toMatchObject({ level: 3, ok: true, tags: ['a', '1'], at: '2026-01-02 03:04:05.000' });
  });

  it('APPID 不存在、JSON 损坏、压缩方式不支持时返回官方约定的错误码', async () => {
    expect((await s.post('/sync_xcx', JSON.stringify({ '#app_id': 'nope', data: [track('u', 'e', fmtNow())] }))).json.code).toBe(-2);
    expect((await s.post('/sync_xcx', '{"#app_id":')).json.code).toBe(-1);
    expect((await s.post('/sync_server', Buffer.from('xx'), { appid: s.project.appId, compress: 'snappy' })).json.code).toBe(-1);
  });

  it('时区：带 #zone_offset 按它换算，不带按项目时区', async () => {
    await s.send([
      track('tz', 'tz_a', '2026-12-01 10:00:00.000', { '#zone_offset': 0 }),
      track('tz', 'tz_b', '2026-12-01 10:00:00.000'),
    ]);
    await s.drain();
    const got = await s.rows(`SELECT _event, toString(_time) t FROM ${events()} WHERE _distinct_id = 'tz' ORDER BY _event`);
    expect(got).toEqual([
      { _event: 'tz_a', t: '2026-12-01 10:00:00.000' },
      { _event: 'tz_b', t: '2026-12-01 02:00:00.000' },
    ]);
  });

  it('校验失败的数据保留原因，同批的合格数据照常入库', async () => {
    const good = track('bad', 'mixed_ok', fmtNow());
    await s.send([
      good,
      { ...track('bad', '进入关卡', fmtNow()) },
      { ...track('bad', 'e1', '2026/12/01 10:00') },
      { ...track('', 'e2', fmtNow()) },
      track('bad', 'e3', '2019-01-01 00:00:00'),
      { '#type': 'nope', '#distinct_id': 'bad', '#time': fmtNow() },
      { pkv: 1, ekey: 'a', payload: 'b' },
    ]);
    await s.drain();
    const errs = await s.rows(`SELECT reason FROM ingest_log WHERE status = 'error' ORDER BY seq DESC LIMIT 6`);
    const text = errs.map((e) => e.reason).join('\n');
    for (const part of ['事件名不合法', '#time 字段格式不对', '至少要传一个', '超出接收时限', '#type 取值不支持', '加密']) expect(text).toContain(part);
    expect((await s.rows(`SELECT count() c FROM ${events()} WHERE _event = 'mixed_ok'`))[0]!.c).toBe(1);
  });

  it('属性类型以首次上报为准，不一致的属性丢弃并记录原因，其余保留', async () => {
    await s.send([track('type', 'typed', fmtNow(), { score: 1, other: 'x' })]);
    await s.send([track('type', 'typed', fmtNow(), { Score: '12', other: 'y' })]);
    await s.drain();
    const got = await s.rows(`SELECT score, other FROM ${events()} WHERE _event = 'typed' ORDER BY _seq`);
    expect(got).toEqual([
      { score: 1, other: 'x' },
      { score: null, other: 'y' },
    ]);
    const w = await s.rows(`SELECT reason FROM ingest_log WHERE status = 'warning' AND event_name = 'typed'`);
    expect(w[0]!.reason).toContain('类型不一致');
  });

  it('#uuid 重复的数据只入库一次：同批、跨批、重启后', async () => {
    const e = track('dup', 'dup_event', fmtNow());
    await s.send([e, e]);
    await s.drain();
    await s.send([e]);
    await s.drain();
    s.restartProcessor();
    await s.send([e, track('dup', 'dup_event', fmtNow())]);
    await s.drain();
    expect((await s.rows(`SELECT count() c FROM ${events()} WHERE _event = 'dup_event'`))[0]!.c).toBe(2);
    expect((await s.rows(`SELECT count() c FROM ingest_log WHERE status = 'duplicate' AND event_name = 'dup_event'`))[0]!.c).toBe(3);
  });

  it('用户属性操作', async () => {
    const op = (type: string, properties: Record<string, unknown>) => ({ '#type': type, '#time': fmtNow(), '#distinct_id': 'props', properties });
    await s.send([
      op('user_set', { nick: 'a', coins: 5, bag: ['x'], tmp: 1 }),
      op('user_setOnce', { nick: 'b', channel: 'tt' }),
      op('user_add', { coins: 3, pay: 6 }),
      op('user_add', { coins: -1 }),
      op('user_append', { bag: ['x', 'y'] }),
      op('user_uniq_append', { bag: ['y', 'z'] }),
      op('user_unset', { tmp: 0 }),
      op('user_set', { nick: 'c' }),
    ]);
    await s.drain();
    const [u] = await s.rows(`SELECT nick, coins, pay, channel, bag, tmp FROM ${users()} FINAL WHERE _distinct_id = 'props'`);
    expect(u).toEqual({ nick: 'c', coins: 7, pay: 6, channel: 'tt', bag: ['x', 'y', 'z'], tmp: null });
    await s.send([op('user_del', {})]);
    await s.drain();
    const [d] = await s.rows(`SELECT nick, _deleted FROM ${users()} FINAL WHERE _distinct_id = 'props'`);
    expect(d).toEqual({ nick: null, _deleted: 1 });
  });

  it('首次事件和可更新事件', async () => {
    await s.send([
      track('up', 'first_open', fmtNow(), {}, { '#first_check_id': 'dev1' }),
      track('up', 'first_open', fmtNow(), {}, { '#first_check_id': 'dev1' }),
      track('up', 'first_open', fmtNow(), {}, { '#first_check_id': 'dev2' }),
      track('up', 'order_state', fmtNow(), { state: 1, price: 9 }, { '#type': 'track_update', '#event_id': 'o1' }),
    ]);
    await s.drain();
    await s.send([track('up', 'order_state', fmtNow(), { state: 2 }, { '#type': 'track_update', '#event_id': 'o1' })]);
    await s.drain();
    expect((await s.rows(`SELECT count() c FROM ${events()} WHERE _event = 'first_open'`))[0]!.c).toBe(2);
    expect(await s.rows(`SELECT state, price FROM ${events()} WHERE _event = 'order_state'`)).toEqual([{ state: 2, price: 9 }]);
    await s.send([track('up', 'order_state', fmtNow(), { state: 3 }, { '#type': 'track_overwrite', '#event_id': 'o1' })]);
    await s.drain();
    expect(await s.rows(`SELECT state, price FROM ${events()} WHERE _event = 'order_state'`)).toEqual([{ state: 3, price: null }]);
  });
});

describe('游客和账号归并', () => {
  // 数数公开文档《用户识别规则》第四、五节的案例，逐行照搬。null 表示没传该 ID
  const cases: [string, [string | null, string | null, number][]][] = [
    ['4.1 只有访客 ID', [[null, 'A', 1], [null, 'B', 2], [null, 'C', 3], [null, 'A', 1]]],
    ['4.2 访客未绑定账号时登录', [[null, 'A', 1], ['甲', 'A', 1]]],
    ['4.3 访客已绑定其他账号', [['甲', 'A', 1], ['乙', 'A', 2], ['乙', 'B', 2], [null, 'B', 2], [null, 'A', 1], ['丙', 'B', 3]]],
    [
      '五 复杂场景',
      [[null, 'A', 1], ['甲', 'A', 1], ['乙', 'A', 2], [null, 'B', 3], ['乙', 'B', 2], ['丙', 'B', 3], ['丙', 'C', 3], ['乙', 'C', 2], ['丁', 'D', 4], [null, 'C', 3]],
    ],
  ];
  it.each(cases)('%s', async (_name, steps) => {
    const s = await startStack();
    try {
      for (const [i, [acc, dist]] of steps.entries()) {
        const e: Record<string, unknown> = track('', 'step', fmtNow(), { i });
        delete e['#distinct_id'];
        if (acc) e['#account_id'] = acc;
        if (dist) e['#distinct_id'] = dist;
        await s.send([e]);
        // 分成多批并穿插重启，确认映射关系已持久化
        if (i % 2) {
          await s.drain();
          s.restartProcessor();
        }
      }
      await s.drain();
      const got = await s.rows<{ u: number }>(`SELECT _user_id u FROM events_${s.project.id} ORDER BY _seq`);
      // 文档里的编号是相对编号，按首次出现的顺序重新编号后比较
      const seen = new Map<number, number>();
      const norm = got.map(({ u }) => seen.get(u) ?? (seen.set(u, seen.size + 1), seen.size));
      expect(norm).toEqual(steps.map((x) => x[2]));
    } finally {
      await s.close();
    }
  });
});

describe('故障恢复', () => {
  it('写入 ClickHouse 后、提交前崩溃，重放不丢也不重', async () => {
    const s = await startStack();
    try {
      await s.send(Array.from({ length: 50 }, (_, i) => track('c' + (i % 7), 'crash', fmtNow(), { i })));
      s.processor.crashAt = 'before_commit';
      await expect(s.drain()).rejects.toThrow('模拟崩溃');
      expect((await s.rows(`SELECT count() c FROM events_${s.project.id}`))[0]!.c).toBe(50);
      // 崩溃后又来了新数据：重放的批次边界必须和崩溃前一致，否则去重标识对不上
      await s.send([track('c1', 'crash', fmtNow(), { i: 99 })]);
      s.restartProcessor();
      await s.drain();
      const [r] = await s.rows(`SELECT count() c, uniqExact(_seq) q, uniqExact(_user_id) u FROM events_${s.project.id}`);
      expect(r).toEqual({ c: 51, q: 51, u: 7 });
      expect((await s.rows(`SELECT sum(cnt) c FROM ingest_stats`))[0]!.c).toBe(51);
    } finally {
      await s.close();
    }
  });

  it('可更新事件在崩溃重放后仍保留最新一行', async () => {
    const s = await startStack();
    try {
      const up = (state: number) => track('u', 'order', fmtNow(), { state }, { '#type': 'track_update', '#event_id': 'o' });
      await s.send([up(1)]);
      await s.drain();
      await s.send([up(2)]);
      s.processor.crashAt = 'before_commit';
      await expect(s.drain()).rejects.toThrow('模拟崩溃');
      s.restartProcessor();
      await s.drain();
      expect(await s.rows(`SELECT state FROM events_${s.project.id}`)).toEqual([{ state: 2 }]);
    } finally {
      await s.close();
    }
  });
});

describe('接收限制', () => {
  it('超过包大小返回 413，解压炸弹被拒绝，超过频率返回 429', async () => {
    const s = await startStack({ maxBodyBytes: 100_000, maxInflatedBytes: 1_000_000, ipRps: 5, appEps: 20 });
    try {
      expect((await s.post('/sync_xcx', 'x'.repeat(100_001))).status).toBe(413);
      const bomb = zlib.gzipSync(Buffer.alloc(5_000_000, 32));
      expect(bomb.length).toBeLessThan(100_000);
      expect((await s.post('/sync_server', bomb, { appid: s.project.appId, compress: 'gzip' })).json).toMatchObject({ code: -1 });
      const codes: number[] = [];
      for (let i = 0; i < 15; i++) codes.push((await s.post('/sync_xcx', JSON.stringify({ '#app_id': s.project.appId, data: [track('r', 'r', fmtNow())] }))).status);
      expect(codes.slice(0, 5).every((c) => c === 200)).toBe(true);
      expect(codes.at(-1)).toBe(429);
    } finally {
      await s.close();
    }
  });
});
