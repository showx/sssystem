import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Project } from '@gda/shared';
import { ClickHouse } from '../apps/server/src/common/clickhouse.ts';
import { config, type CollectorConfig } from '../apps/server/src/common/config.ts';
import { MetaDb } from '../apps/server/src/common/metadb.ts';
import { Processor } from '../apps/server/src/collector/processor.ts';
import { createCollector } from '../apps/server/src/collector/server.ts';
import { State } from '../apps/server/src/collector/state.ts';
import { WalReader, WalWriter } from '../apps/server/src/collector/wal.ts';

export const CH = {
  url: process.env.TEST_CLICKHOUSE_URL ?? 'http://127.0.0.1:18123',
  user: process.env.TEST_CLICKHOUSE_USER ?? 'default',
  password: process.env.TEST_CLICKHOUSE_PASSWORD ?? 'dev',
};

export interface Stack {
  dir: string;
  url: string;
  ch: ClickHouse;
  meta: MetaDb;
  project: Project;
  processor: Processor;
  state: State;
  /** 把队列里的数据全部入库 */
  drain(): Promise<number>;
  /** 模拟进程崩溃后重启入库端：不提交未完成的事务 */
  restartProcessor(): void;
  post(route: string, body: string | Buffer | URLSearchParams | FormData, headers?: Record<string, string>): Promise<{ status: number; json: any }>;
  send(items: Record<string, unknown>[], route?: string): Promise<void>;
  rows<T = Record<string, any>>(sql: string): Promise<T[]>;
  close(): Promise<void>;
}

/** 在当前进程里起一套真实的接收和入库链路，连真实的 ClickHouse，每次用独立的库。 */
export async function startStack(cfgOverride: Partial<CollectorConfig> = {}, timezone = 'Asia/Shanghai'): Promise<Stack> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gda-test-'));
  const cfg: CollectorConfig = { ...config.collector, ipRps: 0, appEps: 0, ...cfgOverride };
  const ch = new ClickHouse({ ...CH, database: 't_' + path.basename(dir).replace(/\W/g, '') });
  const meta = new MetaDb(path.join(dir, 'meta.db'));
  const project = meta.createProject('测试项目', timezone);
  let state = new State(path.join(dir, 'ingest.db'), cfg.dedupWindowDays);
  let durable = 0;
  const wal = new WalWriter(path.join(dir, 'wal'), cfg.walSegmentBytes, (o) => (durable = o));
  await wal.open(state.offset);
  const mk = () => new Processor(ch, meta, state, new WalReader(path.join(dir, 'wal')), dir, cfg);
  let processor = mk();
  const server = createCollector({ meta, cfg, trustProxy: false, append: (d) => wal.append(d), backlog: () => durable - state.offset });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const stack: Stack = {
    dir,
    url,
    ch,
    meta,
    project,
    get processor() {
      return processor;
    },
    get state() {
      return state;
    },
    async drain() {
      let total = 0;
      for (;;) {
        const n = await processor.step(durable);
        total += n;
        if (state.offset >= durable) return total;
      }
    },
    restartProcessor() {
      state.close();
      state = new State(path.join(dir, 'ingest.db'), cfg.dedupWindowDays);
      processor = mk();
    },
    async post(route, body, headers = {}) {
      const res = await fetch(url + route, { method: 'POST', body: body as BodyInit, headers });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    },
    async send(items, route = '/sync_xcx') {
      const r = await stack.post(route, JSON.stringify({ '#app_id': project.appId, data: items }));
      if (r.status !== 200 || r.json.code !== 0) throw new Error(JSON.stringify(r));
    },
    rows: (sql) => ch.query(sql) as Promise<any>,
    async close() {
      await new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      });
      await wal.close();
      state.close();
      meta.close();
      await ch.exec(`DROP DATABASE IF EXISTS ${ch.opts.database}`, undefined, null);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return stack;
}

let n = 0;
/** 生成一条事件。time 为项目时区的墙上时间。 */
export function track(user: string, event: string, time: string, properties: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    '#type': 'track',
    '#event_name': event,
    '#time': time,
    '#distinct_id': user,
    '#uuid': `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    properties,
    ...extra,
  };
}

export function fmtNow(offsetMs = 0): string {
  return new Date(Date.now() + 8 * 3600_000 + offsetMs).toISOString().replace('T', ' ').slice(0, 23);
}

/** 可复现的伪随机数 */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
