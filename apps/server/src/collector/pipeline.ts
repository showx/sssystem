import type { Project } from '@gda/shared';
import { formatUtc } from '@gda/shared';
import type { CollectorConfig } from '../common/config.ts';
import type { ColumnSpec } from '../common/schema.ts';
import type { Dict } from './dict.ts';
import type { State, UserState } from './state.ts';
import { TRACK_TYPES, type PropValue, validateEvent, type ValidEvent } from './validate.ts';

/** 队列记录的头部，后面跟换行和请求体原文。 */
export interface RecordMeta {
  /** 收到时间 */
  t: number;
  /** 项目 ID */
  p: number;
  ip: string;
  /** 来源接口 */
  s: string;
  /** 客户端上报：数据里没有 #ip 时用请求 IP 补上；'force' 表示总是覆盖 */
  c?: 'fill' | 'force';
  /** 接收阶段已经判定为错误的数据，只进日志不入库 */
  bad?: string;
}

export function encodeRecord(meta: RecordMeta, body: string): Buffer {
  return Buffer.from(JSON.stringify(meta) + '\n' + body);
}

export function decodeRecord(data: Buffer): { meta: RecordMeta; body: string } {
  const nl = data.indexOf(10);
  return { meta: JSON.parse(data.toString('utf8', 0, nl)) as RecordMeta, body: data.toString('utf8', nl + 1) };
}

type LogStatus = 'ok' | 'warning' | 'error' | 'duplicate';

export interface BatchOutput {
  events: Map<number, { rows: string[]; deletes: string[] }>;
  users: Map<number, string[]>;
  logs: string[];
  stats: string[];
  columns: ColumnSpec[];
  /** 本批开始前的序号，用来区分旧版本的可更新事件 */
  baseSeq: number;
  count: number;
}

const MAX_OK_LOGS = 500;
const MAX_ISSUE_LOGS = 5000;
const MAX_RAW = 16_384;

interface UpdatableRow {
  time: number;
  props: Record<string, PropValue>;
}

/** 把原始记录变成 ClickHouse 的行。同样的状态和输入总是得到同样的输出，崩溃后可以整批重放。 */
export class Pipeline {
  private readonly state: State;
  private readonly dict: Dict;
  private readonly cfg: Pick<CollectorConfig, 'maxPastDays' | 'maxFutureDays'>;
  private readonly projectById: (id: number) => Project | undefined;
  private readonly projectByAppId: (appId: string) => Project | undefined;

  constructor(
    state: State,
    dict: Dict,
    cfg: Pick<CollectorConfig, 'maxPastDays' | 'maxFutureDays'>,
    projectById: (id: number) => Project | undefined,
    projectByAppId: (appId: string) => Project | undefined,
  ) {
    this.state = state;
    this.dict = dict;
    this.cfg = cfg;
    this.projectById = projectById;
    this.projectByAppId = projectByAppId;
  }

  process(records: Buffer[]): BatchOutput {
    const { state, dict } = this;
    const out: BatchOutput = { events: new Map(), users: new Map(), logs: [], stats: [], columns: [], baseSeq: state.seq, count: 0 };
    const touched = new Map<string, { pid: number; user: UserState }>();
    const updatable = new Map<string, { pid: number; row: Record<string, unknown> }>();
    const stats = new Map<string, number>();
    const logged = new Map<string, number>();

    const eventsOf = (pid: number) => {
      let e = out.events.get(pid);
      if (!e) out.events.set(pid, (e = { rows: [], deletes: [] }));
      return e;
    };

    const record = (status: LogStatus, m: RecordMeta, pid: number, raw: unknown, ev: ValidEvent | null, uid: number, reason: string) => {
      const minute = Math.floor(m.t / 60_000) * 60;
      const sk = `${pid}|${minute}|${status}`;
      stats.set(sk, (stats.get(sk) ?? 0) + 1);
      const quiet = status === 'ok' || status === 'duplicate';
      const lk = `${pid}|${quiet ? 'ok' : 'issue'}`;
      const n = logged.get(lk) ?? 0;
      if (n >= (quiet ? MAX_OK_LOGS : MAX_ISSUE_LOGS)) return;
      logged.set(lk, n + 1);
      const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
      const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 128) : '');
      out.logs.push(
        JSON.stringify({
          project_id: pid,
          server_time: formatUtc(m.t),
          seq: state.seq,
          status,
          data_type: ev?.type ?? text(r['#type']),
          event_name: ev?.event ?? text(r['#event_name']),
          user_id: uid,
          account_id: ev?.accountId ?? text(r['#account_id']),
          distinct_id: ev?.distinctId ?? text(r['#distinct_id']),
          source: m.s,
          ip: ev?.ip || m.ip,
          reason,
          raw: (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, MAX_RAW),
        }),
      );
    };

    const handle = (m: RecordMeta, raw: unknown) => {
      state.seq++;
      out.count++;
      let project = this.projectById(m.p)!;
      const v = validateEvent(raw, {
        recv: m.t,
        timezone: project.timezone,
        maxPastDays: this.cfg.maxPastDays,
        maxFutureDays: this.cfg.maxFutureDays,
      });
      if (!v.ok) return record('error', m, project.id, raw, null, 0, v.reason);
      const ev = v.ev;
      // 服务端 SDK 可以在单条数据里指定另一个 APPID
      if (ev.appId && ev.appId !== project.appId) {
        const other = this.projectByAppId(ev.appId);
        if (!other) return record('error', m, project.id, raw, ev, 0, `数据中的 #app_id 不存在：${ev.appId.slice(0, 64)}`);
        project = other;
      }
      const pid = project.id;
      if (m.c === 'force' || (m.c === 'fill' && !ev.ip)) ev.ip = m.ip;
      if (ev.uuid && state.seenUuid(pid, ev.uuid, m.t)) return record('duplicate', m, pid, raw, ev, 0, '#uuid 重复，已丢弃');

      const isTrack = TRACK_TYPES.has(ev.type);
      if (isTrack) {
        const limit = dict.registerEvent(pid, ev.event, m.t);
        if (limit) return record('error', m, pid, raw, ev, 0, limit);
      }
      if (isTrack && ev.firstCheckId && !state.firstSeen(pid, ev.event, ev.firstCheckId)) {
        return record('duplicate', m, pid, raw, ev, 0, '首次事件已存在（#first_check_id 相同），已丢弃');
      }

      const { user, changed } = state.resolveUser(pid, ev.accountId, ev.distinctId);
      let userChanged = changed;
      if (isTrack) {
        if (user.ft === null || ev.time < user.ft) {
          user.ft = ev.time;
          userChanged = true;
        }
        this.track(pid, ev, user, m, eventsOf, updatable);
      } else if (this.applyUserOp(pid, ev, user, m.t)) {
        userChanged = true;
      }
      if (userChanged) {
        state.markDirty(pid, user);
        touched.set(`${pid}:${user.uid}`, { pid, user });
      }
      const issues = ev.issues.map((i) => `${i.name}：${i.reason}`).join('；');
      record(issues ? 'warning' : 'ok', m, pid, raw, ev, user.uid, issues);
    };

    for (const data of records) {
      const { meta, body } = decodeRecord(data);
      if (!this.projectById(meta.p)) continue;
      if (meta.bad) {
        state.seq++;
        out.count++;
        let raw: unknown = body;
        try {
          raw = JSON.parse(body);
        } catch {
          // 原文不是 JSON，按文本记录
        }
        record('error', meta, meta.p, raw, null, 0, meta.bad);
        continue;
      }
      const parsed = JSON.parse(body) as unknown;
      for (const raw of itemsOf(parsed)) handle(meta, raw);
    }

    for (const { pid, row } of updatable.values()) eventsOf(pid).rows.push(JSON.stringify(row));
    for (const { pid, user } of touched.values()) {
      let list = out.users.get(pid);
      if (!list) out.users.set(pid, (list = []));
      list.push(
        JSON.stringify({
          ...user.p,
          _user_id: user.uid,
          _account_id: user.a,
          _distinct_id: user.d,
          _first_time: user.ft === null ? null : formatUtc(user.ft),
          _deleted: user.del ? 1 : 0,
          _version: state.seq,
        }),
      );
    }
    for (const [k, cnt] of stats) {
      const [pid, minute, status] = k.split('|');
      out.stats.push(JSON.stringify({ project_id: Number(pid), minute: Number(minute), status, cnt }));
    }
    out.columns = dict.pendingColumns;
    dict.pendingColumns = [];
    return out;
  }

  private track(
    pid: number,
    ev: ValidEvent,
    user: UserState,
    m: RecordMeta,
    eventsOf: (pid: number) => { rows: string[]; deletes: string[] },
    updatable: Map<string, { pid: number; row: Record<string, unknown> }>,
  ) {
    const props: Record<string, PropValue> = {};
    for (const p of ev.props) {
      const r = this.dict.resolve(pid, 'event', p, m.t);
      if (r === null) continue;
      if (typeof r === 'string') {
        ev.issues.push({ name: p.name, reason: r });
        continue;
      }
      props[r.name] = r.value;
      this.dict.link(pid, ev.event, r.name);
    }
    const system = {
      _event: ev.event,
      _time: formatUtc(ev.time),
      _server_time: formatUtc(m.t),
      _user_id: user.uid,
      _account_id: ev.accountId,
      _distinct_id: ev.distinctId,
      _uuid: ev.uuid,
      _event_id: ev.eventId,
      _ip: ev.ip,
      _seq: this.state.seq,
    };
    if (ev.type === 'track') {
      eventsOf(pid).rows.push(JSON.stringify({ ...props, ...system }));
      return;
    }
    // 可更新事件：合并出最新内容，旧行由入库进程删除
    const key = `${pid}|${ev.event}|${ev.eventId}`;
    const prev = this.state.getUpdatable(key);
    let merged = props;
    if (prev !== undefined) {
      if (ev.type === 'track_update') merged = { ...(JSON.parse(prev) as UpdatableRow).props, ...props };
      if (!updatable.has(key)) eventsOf(pid).deletes.push(ev.event + '\0' + ev.eventId);
    }
    this.state.setUpdatable(key, JSON.stringify({ time: ev.time, props: merged } satisfies UpdatableRow));
    updatable.set(key, { pid, row: { ...merged, ...system } });
  }

  /** 用户属性按服务端收到的先后顺序执行，不看 #time。返回是否有变化。 */
  private applyUserOp(pid: number, ev: ValidEvent, user: UserState, now: number): boolean {
    if (ev.type === 'user_del') {
      user.p = {};
      user.del = 1;
      return true;
    }
    let changed = false;
    if (user.del) {
      delete user.del;
      changed = true;
    }
    for (const p of ev.props) {
      if (ev.type === 'user_unset') {
        const k = this.dict.known(pid, 'user', p.name);
        if (k && Object.hasOwn(user.p, k.name)) {
          delete user.p[k.name];
          changed = true;
        }
        continue;
      }
      const r = this.dict.resolve(pid, 'user', p, now);
      if (r === null) continue;
      if (typeof r === 'string') {
        ev.issues.push({ name: p.name, reason: r });
        continue;
      }
      const has = Object.hasOwn(user.p, r.name);
      const cur = has ? user.p[r.name] : undefined;
      switch (ev.type) {
        case 'user_setOnce':
          if (has) continue;
          user.p[r.name] = r.value;
          break;
        case 'user_add':
          user.p[r.name] = ((cur as number | undefined) ?? 0) + (r.value as number);
          break;
        case 'user_append':
          user.p[r.name] = [...((cur as string[] | undefined) ?? []), ...(r.value as string[])].slice(-500);
          break;
        case 'user_uniq_append':
          user.p[r.name] = [...new Set([...((cur as string[] | undefined) ?? []), ...(r.value as string[])])].slice(-500);
          break;
        default:
          if (has && cur === r.value) continue;
          user.p[r.name] = r.value;
      }
      changed = true;
    }
    return changed;
  }
}

/** 请求体可能是事件数组、单条事件，或 {data: [...], #app_id, #flush_time}。 */
export function itemsOf(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === 'object' && parsed !== null && 'data' in parsed && !('#type' in parsed)) {
    const d = (parsed as { data: unknown }).data;
    return Array.isArray(d) ? d : [d];
  }
  return [parsed];
}
