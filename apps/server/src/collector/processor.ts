import fs from 'node:fs';
import path from 'node:path';
import type { Project } from '@gda/shared';
import { type ClickHouse, ClickHouseError, quote } from '../common/clickhouse.ts';
import type { CollectorConfig } from '../common/config.ts';
import { errText, log, sleep } from '../common/log.ts';
import type { MetaDb } from '../common/metadb.ts';
import { ensureColumns, ensureDatabase, ensureProjectTables, eventsTable, usersTable } from '../common/schema.ts';
import { Dict } from './dict.ts';
import { type BatchOutput, Pipeline } from './pipeline.ts';
import type { State } from './state.ts';
import type { WalReader } from './wal.ts';

const READ_BYTES = 8 * 1024 * 1024;

export interface ProcessorStatus {
  offset: number;
  clickhouseOk: boolean;
  lastError: string;
  lastCommitAt: number;
  processed: number;
}

/**
 * 从落盘队列取数据，处理后写入 ClickHouse。
 *
 * 恰好一次的做法：
 * 1. 先把本批的起止偏移写进 inflight 文件；
 * 2. 在 SQLite 事务里计算结果，写 ClickHouse 时带上由偏移组成的去重标识；
 * 3. 全部写成功后提交事务（含新的消费偏移）。
 * 在 2、3 之间崩溃时，重启后按 inflight 里的边界重放同一批，ClickHouse 会按标识忽略已写入的部分。
 */
export class Processor {
  readonly status: ProcessorStatus;
  private readonly dict: Dict;
  private readonly pipeline: Pipeline;
  private readonly inflightFile: string;
  private projects = new Map<number, Project>();
  private readyTables = new Set<number>();
  private dbReady = false;
  private stopping = false;
  private readonly ch: ClickHouse;
  private readonly meta: MetaDb;
  private readonly state: State;
  private readonly wal: WalReader;
  private readonly cfg: CollectorConfig;
  /** 测试用：在指定阶段模拟崩溃 */
  crashAt: 'before_commit' | null = null;

  constructor(ch: ClickHouse, meta: MetaDb, state: State, wal: WalReader, dataDir: string, cfg: CollectorConfig) {
    this.ch = ch;
    this.meta = meta;
    this.state = state;
    this.wal = wal;
    this.cfg = cfg;
    this.dict = new Dict(meta);
    this.inflightFile = path.join(dataDir, 'inflight.json');
    this.pipeline = new Pipeline(state, this.dict, cfg, (id) => this.project(id), (a) => this.meta.projectByAppId(a));
    this.status = { offset: state.offset, clickhouseOk: false, lastError: '', lastCommitAt: 0, processed: 0 };
  }

  private project(id: number): Project | undefined {
    let p = this.projects.get(id);
    if (!p) {
      p = this.meta.getProject(id);
      if (p) this.projects.set(id, p);
    }
    return p;
  }

  stop() {
    this.stopping = true;
  }

  /** ClickHouse 不可用时一直重试，数据留在队列里。 */
  private async retry<T>(what: string, fn: () => Promise<T>): Promise<T> {
    for (let delay = 200; ; delay = Math.min(delay * 2, 5000)) {
      try {
        const r = await fn();
        if (!this.status.clickhouseOk && this.status.lastError) log.info('ClickHouse 已恢复', { what });
        this.status.clickhouseOk = true;
        this.status.lastError = '';
        return r;
      } catch (e) {
        const text = errText(e);
        if (this.status.lastError !== text) log.error(`${what}失败，将重试`, { error: text.slice(0, 500) });
        this.status.clickhouseOk = false;
        this.status.lastError = text;
        // 表可能被人为删除或 ClickHouse 数据被重置，下次重试前重新建表
        if (e instanceof ClickHouseError && [60, 81, 16, 47].includes(e.code)) {
          this.dbReady = false;
          this.readyTables.clear();
        }
        if (this.stopping) throw new StoppedError();
        await sleep(delay);
      }
    }
  }

  private async prepareTables(out: BatchOutput) {
    if (!this.dbReady) {
      await ensureDatabase(this.ch);
      this.dbReady = true;
    }
    for (const pid of new Set([...out.events.keys(), ...out.users.keys()])) {
      if (this.readyTables.has(pid)) continue;
      await ensureProjectTables(this.ch, pid);
      await ensureColumns(this.ch, this.meta.listProps(pid).map((p) => ({ pid, scope: p.scope, name: p.name, type: p.type })));
      this.readyTables.add(pid);
    }
    if (out.columns.length) await ensureColumns(this.ch, out.columns);
  }

  private async write(out: BatchOutput, token: string) {
    await this.retry('写入 ClickHouse', async () => {
      await this.prepareTables(out);
      for (const [pid, { rows, deletes }] of out.events) {
        const t = eventsTable(pid);
        if (deletes.length) {
          const keys = deletes.map((d) => {
            const [event, id] = d.split('\0') as [string, string];
            return `(${quote(event)}, ${quote(id)})`;
          });
          await this.ch.exec(`DELETE FROM ${t} WHERE (_event, _event_id) IN (${keys.join(',')}) AND _seq <= ${out.baseSeq}`, {
            lightweight_deletes_sync: 1,
          });
        }
        if (rows.length) await this.ch.insert(t, rows.join('\n'), `${token}:e`);
      }
      for (const [pid, rows] of out.users) await this.ch.insert(usersTable(pid), rows.join('\n'), `${token}:u`);
      if (out.logs.length) await this.ch.insert('ingest_log', out.logs.join('\n'), `${token}:l`);
      if (out.stats.length) await this.ch.insert('ingest_stats', out.stats.join('\n'), `${token}:s`);
    });
  }

  private readInflight(): { start: number; end: number } | null {
    try {
      const v = JSON.parse(fs.readFileSync(this.inflightFile, 'utf8')) as { start: number; end: number };
      return v.start === this.state.offset && v.end > v.start ? v : null;
    } catch {
      return null;
    }
  }

  private writeInflight(start: number, end: number) {
    const tmp = this.inflightFile + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, JSON.stringify({ start, end }));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, this.inflightFile);
  }

  /** 处理一批，返回处理的事件数；没有数据时返回 0。limit 是队列里已落盘的末尾。 */
  async step(limit: number): Promise<number> {
    const start = this.state.offset;
    const inflight = this.readInflight();
    const cap = inflight ? inflight.end : limit;
    if (start >= cap) return 0;

    const records: Buffer[] = [];
    let end = start;
    let events = 0;
    while (end < cap) {
      const r = this.wal.read(end, cap, READ_BYTES);
      if (r.lost > 0) log.error('队列文件有损坏或缺失，已跳过', { offset: end, bytes: r.lost });
      if (r.end === end) break;
      if (!r.records.length) end = r.end;
      for (const rec of r.records) {
        records.push(rec.data);
        end = rec.end;
        events += countEvents(rec.data);
        if (!inflight && events >= this.cfg.batchEvents) break;
      }
      if (!inflight && events >= this.cfg.batchEvents) break;
    }
    if (end === start) return 0;

    this.writeInflight(start, end);
    // 项目名称、时区可能在管理端改过，每批重新读取
    this.projects.clear();
    this.state.begin();
    const out = this.pipeline.process(records);
    await this.write(out, `${start}-${end}`);
    if (this.crashAt === 'before_commit') throw new Error('模拟崩溃');
    this.state.commit(end);
    this.wal.cleanup(end);
    this.status.offset = end;
    this.status.lastCommitAt = Date.now();
    this.status.processed += out.count;
    return out.count;
  }

  async run(durable: () => number): Promise<void> {
    await this.retry('初始化 ClickHouse', async () => {
      await ensureDatabase(this.ch);
      this.dbReady = true;
    }).catch((e) => {
      if (!(e instanceof StoppedError)) throw e;
    });
    while (!this.stopping) {
      let n = 0;
      try {
        n = await this.step(durable());
      } catch (e) {
        if (e instanceof StoppedError) return;
        throw e;
      }
      // 积压时连续处理；空闲时攒一会儿，避免产生大量小分片
      if (n < this.cfg.batchEvents / 2 && !this.stopping) await sleep(n ? this.cfg.batchLingerMs : 200);
    }
  }
}

export class StoppedError extends Error {}

/** 粗略统计记录里的事件数，只用于控制批大小，不需要解析 JSON。 */
function countEvents(data: Buffer): number {
  let n = 0;
  for (let i = data.indexOf('"#type"'); i >= 0; i = data.indexOf('"#type"', i + 7)) n++;
  return Math.max(1, n);
}

