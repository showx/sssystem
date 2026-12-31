import type { Folder, DashboardSummary, Role } from './types.ts';

export interface Me {
  id: number;
  username: string;
  name: string;
  role: Role;
}

export interface AppStatus {
  appName: string;
  needSetup: boolean;
  /** 上报地址；空串表示由前端用当前域名加端口拼 */
  collectorUrl: string;
  collectorPort: number;
  user: Me | null;
}

export interface UserAccount extends Me {
  disabled: boolean;
  createdAt: number;
}

export interface Tree {
  folders: Folder[];
  dashboards: DashboardSummary[];
}

export type IngestStatus = 'ok' | 'warning' | 'error' | 'duplicate';

export const INGEST_STATUS_LABEL: Record<IngestStatus, string> = {
  ok: '已入库',
  warning: '部分属性丢弃',
  error: '校验失败',
  duplicate: '重复丢弃',
};

export interface IngestLogRow {
  seq: number;
  serverTime: string;
  status: IngestStatus;
  dataType: string;
  eventName: string;
  userId: string;
  accountId: string;
  distinctId: string;
  source: string;
  ip: string;
  reason: string;
  raw: string;
}

export interface IngestSummary {
  /** 最近 60 分钟，每分钟各状态的条数 */
  minutes: { minute: string; status: IngestStatus; count: number }[];
  today: Record<IngestStatus, number>;
  /** 今天校验失败和属性丢弃的原因，按条数倒序 */
  reasons: { status: IngestStatus; reason: string; count: number }[];
  collector: { ok: boolean; clickhouseOk: boolean; backlogBytes: number; lastError: string; at: number } | null;
}

export interface AppUserDetail {
  userId: string;
  accountId: string;
  distinctId: string;
  firstTime: string | null;
  lastTime: string | null;
  eventCount: number;
  props: Record<string, unknown>;
  days: { date: string; count: number }[];
}

export interface AppUserEvent {
  event: string;
  time: string;
  serverTime: string;
  accountId: string;
  distinctId: string;
  ip: string;
  uuid: string;
  props: Record<string, unknown>;
}
