import type { PropScope, PropType } from '@gda/shared';
import { type ClickHouse, ident } from './clickhouse.ts';

/**
 * 每个项目一张事件表、一张用户表，每个属性一个强类型列。
 * 属性类型在首次上报时固定，新属性用 ALTER TABLE ADD COLUMN 加列（只改元数据，与数据量无关）。
 * 系统列以下划线开头：自定义属性必须以字母开头，预置属性以 # 开头，不会重名。
 */

export const eventsTable = (pid: number) => `events_${pid}`;
export const usersTable = (pid: number) => `users_${pid}`;

// 去重窗口配合 insert_deduplication_token，让重放同一批数据不会重复入库；
// fsync 保证 ClickHouse 确认写入后，本地队列文件可以安全删除。
const SAFE_WRITE = 'non_replicated_deduplication_window = 1000, fsync_after_insert = 1, fsync_part_directory = 1';

export const COLUMN_TYPE: Record<PropType, string> = {
  string: 'Nullable(String)',
  number: 'Nullable(Float64)',
  bool: 'Nullable(Bool)',
  datetime: "Nullable(DateTime64(3, 'UTC'))",
  list: 'Array(String)',
  object: 'Nullable(String)',
  object_list: 'Nullable(String)',
};

export async function ensureDatabase(ch: ClickHouse): Promise<void> {
  await ch.exec(`CREATE DATABASE IF NOT EXISTS ${ident(ch.opts.database)}`, undefined, null);
  await ch.exec(`
    CREATE TABLE IF NOT EXISTS ingest_log (
      project_id UInt32,
      server_time DateTime64(3, 'UTC'),
      seq UInt64,
      status LowCardinality(String),
      data_type LowCardinality(String),
      event_name LowCardinality(String),
      user_id UInt64,
      account_id String,
      distinct_id String,
      source LowCardinality(String),
      ip String,
      reason String CODEC(ZSTD(3)),
      raw String CODEC(ZSTD(3))
    ) ENGINE = MergeTree
    PARTITION BY toYYYYMMDD(server_time)
    ORDER BY (project_id, server_time, seq)
    TTL toDateTime(server_time) + INTERVAL 3 DAY DELETE WHERE status IN ('ok', 'duplicate'),
        toDateTime(server_time) + INTERVAL 30 DAY DELETE
    SETTINGS ${SAFE_WRITE}`);
  await ch.exec(`
    CREATE TABLE IF NOT EXISTS ingest_stats (
      project_id UInt32,
      minute DateTime('UTC'),
      status LowCardinality(String),
      cnt UInt64
    ) ENGINE = SummingMergeTree(cnt)
    PARTITION BY toYYYYMM(minute)
    ORDER BY (project_id, minute, status)
    TTL minute + INTERVAL 90 DAY
    SETTINGS ${SAFE_WRITE}`);
}

export async function ensureProjectTables(ch: ClickHouse, pid: number): Promise<void> {
  await ch.exec(`
    CREATE TABLE IF NOT EXISTS ${eventsTable(pid)} (
      _event LowCardinality(String),
      _time DateTime64(3, 'UTC') CODEC(Delta, ZSTD(1)),
      _server_time DateTime64(3, 'UTC') CODEC(Delta, ZSTD(1)),
      _user_id UInt64,
      _account_id String,
      _distinct_id String,
      _uuid String,
      _event_id String,
      _ip String,
      _seq UInt64 CODEC(Delta, ZSTD(1)),
      INDEX idx_user _user_id TYPE minmax GRANULARITY 1
    ) ENGINE = MergeTree
    PARTITION BY toYYYYMM(_time)
    ORDER BY (_event, toDate(_time), _user_id, _time)
    SETTINGS ${SAFE_WRITE}`);
  await ch.exec(`
    CREATE TABLE IF NOT EXISTS ${usersTable(pid)} (
      _user_id UInt64,
      _account_id String,
      _distinct_id String,
      _first_time Nullable(DateTime64(3, 'UTC')),
      _deleted UInt8,
      _version UInt64
    ) ENGINE = ReplacingMergeTree(_version)
    ORDER BY _user_id
    SETTINGS ${SAFE_WRITE}`);
}

export interface ColumnSpec {
  pid: number;
  scope: PropScope;
  name: string;
  type: PropType;
}

export async function ensureColumns(ch: ClickHouse, cols: ColumnSpec[]): Promise<void> {
  const byTable = new Map<string, string[]>();
  for (const c of cols) {
    const table = c.scope === 'event' ? eventsTable(c.pid) : usersTable(c.pid);
    const list = byTable.get(table) ?? [];
    list.push(`ADD COLUMN IF NOT EXISTS ${ident(c.name)} ${COLUMN_TYPE[c.type]}`);
    byTable.set(table, list);
  }
  for (const [table, adds] of byTable) await ch.exec(`ALTER TABLE ${table} ${adds.join(', ')}`);
}
