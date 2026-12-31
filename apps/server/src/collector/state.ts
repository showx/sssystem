import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PropValue } from './validate.ts';

export interface UserState {
  uid: number;
  a: string;
  d: string;
  /** 最早一条事件的时间（UTC 毫秒） */
  ft: number | null;
  p: Record<string, PropValue>;
  del?: 1;
}

const IDENT_CACHE = 500_000;
const USER_CACHE = 200_000;

/** 淘汰最早放入的一半，避免逐条维护 LRU 的开销。 */
function trim<V>(m: Map<string, V>, max: number) {
  if (m.size <= max) return;
  let n = m.size >> 1;
  for (const k of m.keys()) {
    if (n-- <= 0) break;
    m.delete(k);
  }
}

/**
 * 入库处理的持久状态：ID 映射、用户属性、去重记录、消费位置。
 * 每批数据的状态变更和消费位置在同一个事务里提交，所以崩溃后要么整批重来，要么整批已完成。
 */
export class State {
  readonly db: DatabaseSync;
  private stmts = new Map<string, StatementSync>();
  private idents = new Map<string, { uid: number; acc: string }>();
  private users = new Map<string, UserState>();
  private dirtyUsers = new Set<string>();
  private dedupDay = '';
  private dedupCheck: StatementSync | null = null;
  private dedupInsert: StatementSync | null = null;
  private readonly dedupWindowDays: number;
  offset: number;
  seq: number;
  nextUid: number;

  constructor(file: string, dedupWindowDays: number) {
    this.dedupWindowDays = Math.max(1, dedupWindowDays);
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA cache_size = -262144; PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ident (k TEXT PRIMARY KEY, uid INTEGER NOT NULL, acc TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS users (pid INTEGER, uid INTEGER, j TEXT NOT NULL, PRIMARY KEY (pid, uid)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS first_checks (k TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS updatable (k TEXT PRIMARY KEY, j TEXT NOT NULL) WITHOUT ROWID;
    `);
    const kv = (k: string, def: number) => (this.stmt('SELECT v FROM kv WHERE k = ?').get(k) as { v: number } | undefined)?.v ?? def;
    this.offset = kv('offset', 0);
    this.seq = kv('seq', 0);
    this.nextUid = kv('next_uid', 1);
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) this.stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }

  begin() {
    this.db.exec('BEGIN IMMEDIATE');
  }

  commit(offset: number) {
    const up = this.stmt('INSERT INTO users(pid, uid, j) VALUES(?,?,?) ON CONFLICT(pid, uid) DO UPDATE SET j = excluded.j');
    for (const k of this.dirtyUsers) {
      const u = this.users.get(k)!;
      up.run(Number(k.slice(0, k.indexOf(':'))), u.uid, JSON.stringify(u));
    }
    this.dirtyUsers.clear();
    const kv = this.stmt('INSERT INTO kv(k, v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
    this.offset = offset;
    kv.run('offset', offset);
    kv.run('seq', this.seq);
    kv.run('next_uid', this.nextUid);
    this.db.exec('COMMIT');
    trim(this.idents, IDENT_CACHE);
    trim(this.users, USER_CACHE);
  }

  // ---- 去重 ----

  private prepareDedup(recv: number) {
    const day = new Date(recv).toISOString().slice(0, 10).replaceAll('-', '');
    if (day === this.dedupDay) return;
    this.dedupDay = day;
    this.db.exec(`CREATE TABLE IF NOT EXISTS uuid_${day} (k BLOB PRIMARY KEY) WITHOUT ROWID`);
    const oldest = new Date(recv - this.dedupWindowDays * 86400_000).toISOString().slice(0, 10).replaceAll('-', '');
    const tables = (this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'uuid_[0-9]*'").all() as { name: string }[]).map((r) => r.name);
    const older: string[] = [];
    for (const t of tables) {
      const d = t.slice(5);
      if (d < oldest) this.db.exec(`DROP TABLE ${t}`);
      else if (d !== day) older.push(t);
    }
    this.dedupCheck = older.length ? this.db.prepare(older.map((t) => `SELECT 1 FROM ${t} WHERE k = ?1`).join(' UNION ALL ')) : null;
    this.dedupInsert = this.db.prepare(`INSERT OR IGNORE INTO uuid_${day}(k) VALUES(?)`);
  }

  /** 去重窗口内见过同一个 uuid 时返回 true，否则记下它。 */
  seenUuid(pid: number, uuid: string, recv: number): boolean {
    this.prepareDedup(recv);
    const hex = uuid.length === 36 ? uuid.replaceAll('-', '') : '';
    const key = Buffer.allocUnsafe(20);
    key.writeUInt32BE(pid, 0);
    // 非标准格式的 uuid 用哈希代替；Buffer.write 遇到非十六进制字符会提前停止，据此判断
    if (hex.length !== 32 || key.write(hex, 4, 16, 'hex') !== 16) createHash('md5').update(uuid).digest().copy(key, 4);
    if (this.dedupCheck?.get(key)) return true;
    return Number(this.dedupInsert!.run(key).changes) === 0;
  }

  /** 首次事件：同一事件名下 #first_check_id 第一次出现时返回 true。 */
  firstSeen(pid: number, event: string, id: string): boolean {
    return Number(this.stmt('INSERT OR IGNORE INTO first_checks(k) VALUES(?)').run(`${pid}|${event}|${id}`).changes) === 1;
  }

  getUpdatable(k: string): string | undefined {
    return (this.stmt('SELECT j FROM updatable WHERE k = ?').get(k) as { j: string } | undefined)?.j;
  }
  setUpdatable(k: string, j: string) {
    this.stmt('INSERT INTO updatable(k, j) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET j = excluded.j').run(k, j);
  }

  // ---- 用户识别 ----

  private getIdent(k: string) {
    let v = this.idents.get(k);
    if (!v) {
      v = this.stmt('SELECT uid, acc FROM ident WHERE k = ?').get(k) as { uid: number; acc: string } | undefined;
      if (v) this.idents.set(k, v);
    }
    return v;
  }
  private setIdent(k: string, uid: number, acc: string) {
    this.stmt('INSERT INTO ident(k, uid, acc) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET acc = excluded.acc').run(k, uid, acc);
    this.idents.set(k, { uid, acc });
  }

  /**
   * 账号 ID 优先；访客 ID 只能绑定一个账号，绑定后不再变化。
   * 规则见 https://docs.thinkingdata.cn/ta-manual/latest/installation/pre_installation/user_identify.html
   * 登录时账号沿用访客原有的用户，所以登录前的事件不需要改写。
   */
  resolveUser(pid: number, acc: string, dist: string): { user: UserState; changed: boolean } {
    const ak = `${pid}|a|${acc}`;
    const dk = `${pid}|d|${dist}`;
    const d = dist ? this.getIdent(dk) : undefined;
    if (!acc) {
      if (d) return { user: this.getUser(pid, d.uid), changed: false };
      const user = this.newUser(pid, '', dist);
      this.setIdent(dk, user.uid, '');
      return { user, changed: true };
    }
    const a = this.getIdent(ak);
    if (a) {
      const user = this.getUser(pid, a.uid);
      if (!dist || d) return { user, changed: false };
      this.setIdent(dk, a.uid, acc);
      if (user.d) return { user, changed: false };
      user.d = dist;
      this.markDirty(pid, user);
      return { user, changed: true };
    }
    if (d && !d.acc) {
      this.setIdent(dk, d.uid, acc);
      this.setIdent(ak, d.uid, acc);
      const user = this.getUser(pid, d.uid);
      user.a = acc;
      this.markDirty(pid, user);
      return { user, changed: true };
    }
    const user = this.newUser(pid, acc, d ? '' : dist);
    this.setIdent(ak, user.uid, acc);
    if (dist && !d) this.setIdent(dk, user.uid, acc);
    return { user, changed: true };
  }

  private newUser(pid: number, a: string, d: string): UserState {
    const user: UserState = { uid: this.nextUid++, a, d, ft: null, p: {} };
    this.users.set(`${pid}:${user.uid}`, user);
    this.markDirty(pid, user);
    return user;
  }

  private getUser(pid: number, uid: number): UserState {
    const k = `${pid}:${uid}`;
    let u = this.users.get(k);
    if (!u) {
      const r = this.stmt('SELECT j FROM users WHERE pid = ? AND uid = ?').get(pid, uid) as { j: string } | undefined;
      if (!r) throw new Error(`状态库缺少用户 ${k}`);
      u = JSON.parse(r.j) as UserState;
      this.users.set(k, u);
    }
    return u;
  }

  markDirty(pid: number, user: UserState) {
    this.dirtyUsers.add(`${pid}:${user.uid}`);
  }

  close() {
    this.stmts.clear();
    this.dedupCheck = this.dedupInsert = null;
    this.db.close();
  }
}
