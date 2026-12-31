import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EventMeta, Project, PropMeta, PropScope, PropType } from '@gda/shared';
import { PRESET_PROP_NAMES } from '@gda/shared';

const MIGRATIONS = [
  `
  CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','analyst','viewer')),
    password TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    app_id TEXT NOT NULL UNIQUE,
    timezone TEXT NOT NULL,
    is_demo INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE meta_events (
    project_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, name)
  ) WITHOUT ROWID;
  CREATE TABLE meta_props (
    project_id INTEGER NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('event','user')),
    name TEXT NOT NULL COLLATE NOCASE,
    type TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, scope, name)
  ) WITHOUT ROWID;
  CREATE TABLE meta_event_props (
    project_id INTEGER NOT NULL,
    event TEXT NOT NULL,
    prop TEXT NOT NULL,
    PRIMARY KEY (project_id, event, prop)
  ) WITHOUT ROWID;
  CREATE TABLE reports (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    query TEXT NOT NULL,
    view TEXT NOT NULL,
    owner_id INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX reports_project ON reports(project_id);
  CREATE TABLE folders (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    space TEXT NOT NULL CHECK (space IN ('project','personal')),
    owner_id INTEGER NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE dashboards (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    space TEXT NOT NULL CHECK (space IN ('project','personal')),
    folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
    owner_id INTEGER NOT NULL,
    range TEXT,
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE cards (
    id INTEGER PRIMARY KEY,
    dashboard_id INTEGER NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    x INTEGER NOT NULL, y INTEGER NOT NULL, w INTEGER NOT NULL, h INTEGER NOT NULL
  );
  CREATE INDEX cards_dashboard ON cards(dashboard_id);
  `,
];

/** 元数据库：账号、项目、字典、报表、看板。接收端和管理端两个进程共用同一个文件（WAL 模式）。 */
export class MetaDb {
  readonly db: DatabaseSync;
  private stmts = new Map<string, StatementSync>();

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate() {
    this.tx(() => {
      const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
      for (let v = row.user_version; v < MIGRATIONS.length; v++) {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      }
    });
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) this.stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }

  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...args) as T[];
  }
  get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.stmt(sql).get(...args) as T | undefined;
  }
  run(sql: string, ...args: SQLInputValue[]): { changes: number; id: number } {
    const r = this.stmt(sql).run(...args);
    return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close() {
    this.stmts.clear();
    this.db.close();
  }

  getKv(k: string): string | undefined {
    return this.get<{ v: string }>('SELECT v FROM kv WHERE k = ?', k)?.v;
  }
  setKv(k: string, v: string) {
    this.run('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }

  // ---- 项目 ----

  private toProject = (r: { id: number; name: string; app_id: string; timezone: string; is_demo: number; created_at: number }): Project => ({
    id: r.id,
    name: r.name,
    appId: r.app_id,
    timezone: r.timezone,
    isDemo: !!r.is_demo,
    createdAt: r.created_at,
  });

  listProjects(): Project[] {
    return this.all<Parameters<typeof this.toProject>[0]>('SELECT * FROM projects ORDER BY id').map(this.toProject);
  }
  getProject(id: number): Project | undefined {
    const r = this.get<Parameters<typeof this.toProject>[0]>('SELECT * FROM projects WHERE id = ?', id);
    return r && this.toProject(r);
  }
  projectByAppId(appId: string): Project | undefined {
    const r = this.get<Parameters<typeof this.toProject>[0]>('SELECT * FROM projects WHERE app_id = ?', appId);
    return r && this.toProject(r);
  }
  createProject(name: string, timezone: string, opts: { isDemo?: boolean; appId?: string } = {}): Project {
    const { id } = this.run(
      'INSERT INTO projects(name, app_id, timezone, is_demo, created_at) VALUES(?,?,?,?,?)',
      name,
      opts.appId ?? randomBytes(16).toString('hex'),
      timezone,
      opts.isDemo ? 1 : 0,
      Date.now(),
    );
    return this.getProject(id)!;
  }

  // ---- 字典 ----

  listEvents(pid: number): EventMeta[] {
    return this.all<{ name: string; display_name: string; description: string; hidden: number; created_at: number }>(
      'SELECT * FROM meta_events WHERE project_id = ? ORDER BY created_at, name',
      pid,
    ).map((r) => ({ name: r.name, displayName: r.display_name, description: r.description, hidden: !!r.hidden, createdAt: r.created_at }));
  }

  listProps(pid: number, scope?: PropScope): PropMeta[] {
    const rows = this.all<{ scope: PropScope; name: string; type: PropType; display_name: string; description: string; hidden: number; created_at: number }>(
      'SELECT * FROM meta_props WHERE project_id = ? AND (? IS NULL OR scope = ?) ORDER BY scope, created_at, name',
      pid,
      scope ?? null,
      scope ?? null,
    );
    return rows.map((r) => ({
      scope: r.scope,
      name: r.name,
      type: r.type,
      displayName: r.display_name,
      description: r.description,
      hidden: !!r.hidden,
      createdAt: r.created_at,
    }));
  }

  listEventProps(pid: number): { event: string; prop: string }[] {
    return this.all('SELECT event, prop FROM meta_event_props WHERE project_id = ?', pid);
  }

  addEvent(pid: number, name: string, now: number) {
    this.run('INSERT OR IGNORE INTO meta_events(project_id, name, created_at) VALUES(?,?,?)', pid, name, now);
  }
  addProp(pid: number, scope: PropScope, name: string, type: PropType, now: number) {
    this.run(
      'INSERT OR IGNORE INTO meta_props(project_id, scope, name, type, display_name, created_at) VALUES(?,?,?,?,?,?)',
      pid,
      scope,
      name,
      type,
      Object.hasOwn(PRESET_PROP_NAMES, name) ? PRESET_PROP_NAMES[name]! : '',
      now,
    );
  }
  addEventProp(pid: number, event: string, prop: string) {
    this.run('INSERT OR IGNORE INTO meta_event_props(project_id, event, prop) VALUES(?,?,?)', pid, event, prop);
  }
}
