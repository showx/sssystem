import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Me, Role } from '@gda/shared';
import type { MetaDb } from '../common/metadb.ts';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const PARAMS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_MS = 14 * 86400_000;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scrypt(pw, salt, 32, PARAMS)).toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [, salt, hash] = stored.split('$');
  const want = Buffer.from(hash ?? '', 'base64');
  const got = await scrypt(pw, Buffer.from(salt ?? '', 'base64'), 32, PARAMS);
  return want.length === got.length && timingSafeEqual(want, got);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function createSession(meta: MetaDb, userId: number, now = Date.now()): { token: string; maxAge: number } {
  const token = randomBytes(32).toString('base64url');
  meta.run('DELETE FROM sessions WHERE expires_at < ?', now);
  meta.run('INSERT INTO sessions(token_hash, user_id, expires_at) VALUES(?,?,?)', sha(token), userId, now + SESSION_MS);
  return { token, maxAge: SESSION_MS / 1000 };
}

export function sessionUser(meta: MetaDb, token: string | undefined, now = Date.now()): Me | null {
  if (!token) return null;
  const r = meta.get<{ id: number; username: string; name: string; role: Role }>(
    'SELECT u.id, u.username, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0',
    sha(token),
    now,
  );
  return r ? { ...r } : null;
}

export const destroySession = (meta: MetaDb, token: string) => meta.run('DELETE FROM sessions WHERE token_hash = ?', sha(token));

/** 改密码、停用账号后让其他会话失效。 */
export const destroyUserSessions = (meta: MetaDb, userId: number, exceptToken?: string) =>
  meta.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', userId, exceptToken ? sha(exceptToken) : '');

/** 首次启动时生成的初始化码，写在服务日志里，拿到它的人才能创建初始管理员。 */
export function setupCode(meta: MetaDb): string | null {
  if (meta.get('SELECT 1 FROM users LIMIT 1')) return null;
  const code = meta.getKv('setup_code') ?? randomBytes(6).toString('hex');
  meta.setKv('setup_code', code);
  return code;
}

export function sameText(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** 连续失败达到次数后，逐步拉长等待时间。 */
export class LoginGuard {
  private readonly fails = new Map<string, { n: number; until: number; at: number }>();
  private readonly threshold: number;

  constructor(threshold: number) {
    this.threshold = threshold;
  }

  /** 返回还要等多少秒，0 表示可以尝试。 */
  wait(key: string, now = Date.now()): number {
    return Math.max(0, Math.ceil(((this.fails.get(key)?.until ?? 0) - now) / 1000));
  }
  fail(key: string, now = Date.now()) {
    if (this.fails.size > 10_000) for (const [k, v] of this.fails) if (now - v.at > 3600_000) this.fails.delete(k);
    const prev = this.fails.get(key);
    const n = prev && now - prev.at < 3600_000 ? prev.n + 1 : 1;
    this.fails.set(key, { n, at: now, until: n < this.threshold ? 0 : now + Math.min(30_000 * 2 ** (n - this.threshold), 900_000) });
  }
  clear(key: string) {
    this.fails.delete(key);
  }
}
