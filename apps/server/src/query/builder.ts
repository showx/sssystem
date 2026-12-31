import {
  addDays,
  type FilterGroup,
  type FilterItem,
  NULL_LABEL,
  type PropRef,
  type PropType,
  type PropMeta,
  SYSTEM_EVENT_PROPS,
} from '@gda/shared';
import { ident, quote } from '../common/clickhouse.ts';
import { eventsTable, usersTable } from '../common/schema.ts';

/** 查询本身有问题，直接把原因告诉用户。 */
export class QueryError extends Error {}

/** 单次查询的上下文：负责把属性、筛选、时间换成 SQL，并记录是否需要关联用户表。 */
export class Builder {
  readonly pid: number;
  readonly tz: string;
  private readonly props = new Map<string, PropMeta>();
  private readonly userCols = new Set<string>();
  private needUsers = false;

  constructor(pid: number, timezone: string, props: PropMeta[]) {
    this.pid = pid;
    this.tz = quote(timezone);
    for (const p of props) this.props.set(p.scope + ':' + p.name.toLowerCase(), p);
  }

  column(ref: PropRef): { sql: string; type: PropType } {
    if (ref.scope === 'event' && Object.hasOwn(SYSTEM_EVENT_PROPS, ref.name)) {
      const s = SYSTEM_EVENT_PROPS[ref.name]!;
      return { sql: `nullIf(e.${s.column}, '')`, type: s.type };
    }
    const p = this.props.get(ref.scope + ':' + ref.name.toLowerCase());
    if (!p) throw new QueryError(`${ref.scope === 'event' ? '事件' : '用户'}属性不存在：${ref.name}`);
    if (ref.scope === 'event') return { sql: `e.${ident(p.name)}`, type: p.type };
    this.needUsers = true;
    this.userCols.add(p.name);
    return { sql: `u.${ident(p.name)}`, type: p.type };
  }

  /** 分组值统一转成文本。时间按天分组。 */
  groupExpr(ref: PropRef): string {
    const { sql, type } = this.column(ref);
    const text = type === 'datetime' ? `toString(toDate(${sql}))` : type === 'list' ? `arrayStringConcat(${sql}, ', ')` : `toString(${sql})`;
    return `ifNull(${text}, ${quote(NULL_LABEL)})`;
  }

  filter(g: FilterGroup | undefined): string {
    if (!g || !g.items.length) return '1';
    return '(' + g.items.map((i) => this.condition(i)).join(g.relation === 'or' ? ' OR ' : ' AND ') + ')';
  }

  private condition(f: FilterItem): string {
    const { sql, type } = this.column(f.prop);
    const values = f.values ?? [];
    const need = (n: number) => {
      if (values.length < n || values.slice(0, n).some((v) => v === '')) throw new QueryError(`属性「${f.prop.name}」的筛选条件没有填完整`);
    };
    const num = (v: string | number) => {
      const n = Number(v);
      if (!Number.isFinite(n)) throw new QueryError(`属性「${f.prop.name}」需要填数字，当前为「${v}」`);
      return String(n);
    };
    const time = (v: string | number, endOfDay = false) => {
      const s = String(v);
      if (!/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/.test(s)) throw new QueryError(`属性「${f.prop.name}」需要填日期`);
      return `toDateTime64(${quote(s.length === 10 ? s + (endOfDay ? ' 23:59:59.999' : ' 00:00:00') : s)}, 3, 'UTC')`;
    };
    if (f.op === 'is_set') return type === 'list' ? `notEmpty(${sql})` : `isNotNull(${sql})`;
    if (f.op === 'not_set') return type === 'list' ? `empty(${sql})` : `isNull(${sql})`;

    const bad = () => new QueryError(`属性「${f.prop.name}」不支持这种筛选方式`);
    switch (type) {
      case 'string':
      case 'object':
      case 'object_list': {
        need(1);
        const list = values.map((v) => quote(String(v))).join(', ');
        const any = (fn: (v: string) => string) => '(' + values.map((v) => fn(quote(String(v)))).join(' OR ') + ')';
        // 「不等于」「不包含」把空值也算进去，否则没有该属性的数据会悄悄消失
        if (f.op === 'eq') return `ifNull(${sql} IN (${list}), 0)`;
        if (f.op === 'neq') return `ifNull(${sql} NOT IN (${list}), 1)`;
        if (f.op === 'contains') return `ifNull(${any((v) => `position(${sql}, ${v}) > 0`)}, 0)`;
        if (f.op === 'not_contains') return `NOT ifNull(${any((v) => `position(${sql}, ${v}) > 0`)}, 0)`;
        throw bad();
      }
      case 'number': {
        need(1);
        if (f.op === 'eq') return `ifNull(${sql} IN (${values.map(num).join(', ')}), 0)`;
        if (f.op === 'neq') return `ifNull(${sql} NOT IN (${values.map(num).join(', ')}), 1)`;
        if (f.op === 'between') {
          need(2);
          return `ifNull(${sql} BETWEEN ${num(values[0]!)} AND ${num(values[1]!)}, 0)`;
        }
        const op = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[f.op as 'gt'];
        if (!op) throw bad();
        return `ifNull(${sql} ${op} ${num(values[0]!)}, 0)`;
      }
      case 'bool':
        if (f.op === 'is_true') return `ifNull(${sql}, 0)`;
        if (f.op === 'is_false') return `ifNull(NOT ${sql}, 0)`;
        throw bad();
      case 'datetime': {
        need(1);
        if (f.op === 'between') {
          need(2);
          return `ifNull(${sql} BETWEEN ${time(values[0]!)} AND ${time(values[1]!, true)}, 0)`;
        }
        if (f.op === 'lt') return `ifNull(${sql} < ${time(values[0]!)}, 0)`;
        if (f.op === 'lte') return `ifNull(${sql} <= ${time(values[0]!, true)}, 0)`;
        if (f.op === 'gt') return `ifNull(${sql} > ${time(values[0]!, true)}, 0)`;
        if (f.op === 'gte') return `ifNull(${sql} >= ${time(values[0]!)}, 0)`;
        throw bad();
      }
      case 'list': {
        need(1);
        const arr = `[${values.map((v) => quote(String(v))).join(', ')}]`;
        if (f.op === 'has') return `hasAny(${sql}, ${arr})`;
        if (f.op === 'not_has') return `NOT hasAny(${sql}, ${arr})`;
        throw bad();
      }
    }
  }

  event(name: string): string {
    return name === '*' ? '1' : `e._event = ${quote(name)}`;
  }

  /** 项目时区里的日期区间，含首尾。 */
  timeRange(start: string, end: string): string {
    return `e._time >= toDateTime64('${start} 00:00:00', 3, ${this.tz}) AND e._time < toDateTime64('${addDays(end, 1)} 00:00:00', 3, ${this.tz})`;
  }

  get localDate(): string {
    return `toDate(e._time, ${this.tz})`;
  }

  /** 事件发生在用户首次上报的当天 */
  isNewUser(): string {
    this.needUsers = true;
    return `ifNull(${this.localDate} = toDate(u._first_time, ${this.tz}), 0)`;
  }

  /** 要在所有列都引用过之后调用，才知道要不要关联用户表、取哪些列。 */
  from(): string {
    const base = `${eventsTable(this.pid)} AS e`;
    if (!this.needUsers) return base;
    const cols = ['_user_id', '_first_time', ...[...this.userCols].map(ident)].join(', ');
    return `${base} LEFT ANY JOIN (SELECT ${cols} FROM ${usersTable(this.pid)} FINAL) AS u ON e._user_id = u._user_id`;
  }
}
