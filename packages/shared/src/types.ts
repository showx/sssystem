export type PropType = 'string' | 'number' | 'bool' | 'datetime' | 'list' | 'object' | 'object_list';

export const PROP_TYPE_LABEL: Record<PropType, string> = {
  string: '文本',
  number: '数值',
  bool: '布尔',
  datetime: '时间',
  list: '列表',
  object: '对象',
  object_list: '对象组',
};

export type Role = 'admin' | 'analyst' | 'viewer';

export const ROLE_LABEL: Record<Role, string> = { admin: '管理员', analyst: '分析师', viewer: '只读' };

export type PropScope = 'event' | 'user';

export interface PropRef {
  scope: PropScope;
  name: string;
}

export type FilterOp =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'not_contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'between'
  | 'is_true'
  | 'is_false'
  | 'has'
  | 'not_has'
  | 'is_set'
  | 'not_set';

export interface FilterItem {
  prop: PropRef;
  op: FilterOp;
  values?: (string | number)[];
}

export interface FilterGroup {
  relation: 'and' | 'or';
  items: FilterItem[];
}

/** 时间边界。rel 表示相对今天往前推的天数，0 是今天，1 是昨天。 */
export type DateBound = { type: 'abs'; date: string } | { type: 'rel'; days: number };

export interface DateRange {
  start: DateBound;
  end: DateBound;
}

export type EventAgg = 'total' | 'users' | 'per_user' | 'sum' | 'avg' | 'max' | 'min' | 'distinct' | 'sum_per_user';

export const EVENT_AGG_LABEL: Record<EventAgg, string> = {
  total: '总次数',
  users: '触发用户数',
  per_user: '人均次数',
  sum: '总和',
  avg: '均值',
  max: '最大值',
  min: '最小值',
  distinct: '去重数',
  sum_per_user: '人均值',
};

export interface EventMetric {
  /** '*' 表示任意事件 */
  event: string;
  agg: EventAgg;
  prop?: string;
  filter?: FilterGroup;
  label?: string;
}

export type Interval = 'hour' | 'day' | 'week' | 'month' | 'total';

export interface EventQuery {
  type: 'event';
  metrics: EventMetric[];
  range: DateRange;
  interval: Interval;
  filter?: FilterGroup;
  groupBy?: PropRef[];
  /** 只算首次上报当天的行为 */
  newUserOnly?: boolean;
}

export interface FunnelStep {
  event: string;
  filter?: FilterGroup;
  label?: string;
}

export interface FunnelQuery {
  type: 'funnel';
  steps: FunnelStep[];
  range: DateRange;
  window: { value: number; unit: 'minute' | 'hour' | 'day' };
  filter?: FilterGroup;
  groupBy?: PropRef;
  /** 步骤 1 必须发生在用户首次上报当天 */
  newUserOnly?: boolean;
}

export interface RetentionQuery {
  type: 'retention';
  initial: FunnelStep;
  returning: FunnelStep;
  range: DateRange;
  days: number;
  filter?: FilterGroup;
  groupBy?: PropRef;
  /** 初始事件必须发生在用户首次上报当天 */
  newUserOnly?: boolean;
}

export type AnalysisQuery = EventQuery | FunnelQuery | RetentionQuery;

/** 报表的展示设置，不影响计算。 */
export interface ReportView {
  chart?: 'line' | 'bar' | 'pie' | 'table' | 'number' | 'funnel' | 'retention_table' | 'retention_line';
  /** 漏斗展示的分组。'__all__' 是总体 */
  visibleGroups?: string[];
  retentionMode?: 'retained' | 'lost';
}

export const OVERALL = '__all__';
export const NULL_LABEL = '（空）';

export interface EventSeries {
  metric: number;
  group: string[];
  total: number;
  values: number[];
}

export interface EventResult {
  type: 'event';
  buckets: string[];
  series: EventSeries[];
  groupTotal: number;
  start: string;
  end: string;
  elapsedMs: number;
}

export interface FunnelGroupResult {
  key: string;
  counts: number[];
}

export interface FunnelResult {
  type: 'funnel';
  steps: { event: string; label?: string }[];
  /** 第一项固定为总体 */
  groups: FunnelGroupResult[];
  groupTotal: number;
  start: string;
  end: string;
  elapsedMs: number;
}

export interface RetentionRow {
  date: string;
  /** 初始事件人数 */
  init: number;
  /** 第 0..N 日的回访人数；还没到的日期为 null */
  values: (number | null)[];
}

export interface RetentionStage {
  init: number;
  /** 每一项只累计当日已结束的日期 */
  num: number[];
  den: number[];
}

export interface RetentionGroup {
  key: string;
  rows: RetentionRow[];
  stage: RetentionStage;
}

export interface RetentionResult {
  type: 'retention';
  days: number;
  today: string;
  groups: RetentionGroup[];
  groupTotal: number;
  start: string;
  end: string;
  elapsedMs: number;
}

export type AnalysisResult = EventResult | FunnelResult | RetentionResult;

export type DrillSelector =
  | { type: 'event'; metric: number; bucket?: string; group?: string[] }
  | { type: 'funnel'; step: number; kind: 'reached' | 'lost'; group?: string }
  | { type: 'retention'; date?: string; day: number | 'init'; kind?: 'retained' | 'lost'; group?: string };

export interface UserListRow {
  userId: string;
  accountId: string;
  distinctId: string;
  firstTime: string | null;
  props: Record<string, unknown>;
}

export interface UserListResult {
  total: number;
  rows: UserListRow[];
}

export interface EventMeta {
  name: string;
  displayName: string;
  description: string;
  hidden: boolean;
  createdAt: number;
}

export interface PropMeta {
  scope: PropScope;
  name: string;
  type: PropType;
  displayName: string;
  description: string;
  hidden: boolean;
  createdAt: number;
  /** 仅事件属性：出现过的事件 */
  events?: string[];
}

export interface Project {
  id: number;
  name: string;
  appId: string;
  timezone: string;
  isDemo: boolean;
  createdAt: number;
}

export interface Report {
  id: number;
  projectId: number;
  name: string;
  description: string;
  query: AnalysisQuery;
  view: ReportView;
  ownerId: number;
  ownerName?: string;
  updatedAt: number;
}

export type Space = 'project' | 'personal';

export interface Folder {
  id: number;
  name: string;
  space: Space;
  sort: number;
}

export interface DashboardSummary {
  id: number;
  name: string;
  space: Space;
  folderId: number | null;
  sort: number;
}

export interface DashboardCard {
  id: number;
  reportId: number;
  x: number;
  y: number;
  w: number;
  h: number;
  report: Report;
}

export interface Dashboard extends DashboardSummary {
  range: DateRange | null;
  cards: DashboardCard[];
}
