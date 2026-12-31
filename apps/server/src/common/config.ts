import path from 'node:path';

function int(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`环境变量 ${name} 必须是非负数字，当前为 "${v}"`);
  return n;
}

function bool(name: string): boolean {
  return ['1', 'true', 'yes'].includes((process.env[name] ?? '').toLowerCase());
}

export const config = {
  dataDir: path.resolve(process.env.DATA_DIR ?? './data'),
  clickhouse: {
    url: process.env.CLICKHOUSE_URL ?? 'http://127.0.0.1:8123',
    user: process.env.CLICKHOUSE_USER ?? 'default',
    password: process.env.CLICKHOUSE_PASSWORD ?? '',
    database: process.env.CLICKHOUSE_DATABASE ?? 'gda',
  },
  appName: process.env.APP_NAME || '游戏数据分析',
  trustProxy: bool('TRUST_PROXY'),
  collector: {
    port: int('COLLECTOR_PORT', 8991),
    /** 对外展示的上报地址；留空时前端用当前域名加端口拼 */
    publicUrl: process.env.PUBLIC_COLLECTOR_URL ?? '',
    maxBodyBytes: int('MAX_BODY_MB', 10) * 1024 * 1024,
    maxInflatedBytes: int('MAX_INFLATED_MB', 50) * 1024 * 1024,
    /** 每 IP 每秒请求数，0 表示不限制 */
    ipRps: int('RATE_LIMIT_IP_RPS', 200),
    /** 每 APPID 每秒事件数，0 表示不限制 */
    appEps: int('RATE_LIMIT_APP_EPS', 50000),
    walMaxBytes: int('WAL_MAX_GB', 20) * 1024 ** 3,
    walSegmentBytes: int('WAL_SEGMENT_MB', 64) * 1024 * 1024,
    batchEvents: int('BATCH_MAX_EVENTS', 50000),
    batchLingerMs: int('BATCH_LINGER_MS', 1000),
    dedupWindowDays: int('DEDUP_WINDOW_DAYS', 3),
    maxPastDays: int('EVENT_MAX_PAST_DAYS', 1095),
    maxFutureDays: int('EVENT_MAX_FUTURE_DAYS', 3),
  },
  api: {
    port: int('WEB_PORT', 8080),
    /** 反向代理走 HTTPS 时设为 1，会话 Cookie 只在 HTTPS 下发送 */
    secureCookie: bool('SECURE_COOKIE'),
    webRoot: process.env.WEB_ROOT ?? '',
  },
};

export type CollectorConfig = typeof config.collector;
