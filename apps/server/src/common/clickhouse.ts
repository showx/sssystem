import { config } from './config.ts';

export class ClickHouseError extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

/** 库或表还不存在：新部署、新项目还没有收到过数据 */
export const isMissing = (e: unknown) => e instanceof ClickHouseError && (e.code === 60 || e.code === 81);

export interface ClickHouseOptions {
  url: string;
  user: string;
  password: string;
  database: string;
}

type Settings = Record<string, string | number>;

/** ClickHouse HTTP 接口的薄封装。 */
export class ClickHouse {
  readonly opts: ClickHouseOptions;
  constructor(opts: ClickHouseOptions = config.clickhouse) {
    this.opts = opts;
  }

  private async send(body: string, params: Record<string, string>, timeoutMs: number): Promise<Response> {
    const url = new URL(this.opts.url);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method: 'POST',
      body,
      headers: { 'X-ClickHouse-User': this.opts.user, 'X-ClickHouse-Key': this.opts.password },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text();
      const code = Number(res.headers.get('x-clickhouse-exception-code') ?? /Code: (\d+)/.exec(text)?.[1] ?? 0);
      throw new ClickHouseError(text.slice(0, 2000), code);
    }
    return res;
  }

  private params(settings?: Settings, database: string | null = this.opts.database): Record<string, string> {
    const p: Record<string, string> = {};
    if (database) p.database = database;
    for (const [k, v] of Object.entries(settings ?? {})) p[k] = String(v);
    return p;
  }

  async exec(sql: string, settings?: Settings, database?: string | null): Promise<void> {
    const res = await this.send(sql, this.params(settings, database), 120_000);
    await res.text();
  }

  /** 只读查询。readonly=2 禁止任何写操作，但允许随查询带设置。 */
  async query<T = Record<string, unknown>>(sql: string, settings?: Settings): Promise<T[]> {
    const res = await this.send(
      sql + '\nFORMAT JSON',
      this.params({
        readonly: 2,
        max_execution_time: 60,
        output_format_json_quote_64bit_integers: 0,
        output_format_json_quote_denormals: 0,
        wait_end_of_query: 1,
        ...settings,
      }),
      90_000,
    );
    return ((await res.json()) as { data: T[] }).data;
  }

  async insert(table: string, lines: string, token: string): Promise<void> {
    const res = await this.send(
      lines,
      this.params({
        query: `INSERT INTO ${table} FORMAT JSONEachRow`,
        insert_deduplicate: 1,
        insert_deduplication_token: token,
        async_insert: 0,
        date_time_input_format: 'basic',
        input_format_skip_unknown_fields: 0,
        input_format_parallel_parsing: 0,
      }),
      300_000,
    );
    await res.text();
  }

  async ping(): Promise<boolean> {
    try {
      await this.send('SELECT 1', {}, 3000).then((r) => r.text());
      return true;
    } catch {
      return false;
    }
  }
}

export function quote(s: string): string {
  return "'" + s.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
}

export function ident(name: string): string {
  return '`' + name.replaceAll('\\', '\\\\').replaceAll('`', '\\`') + '`';
}
