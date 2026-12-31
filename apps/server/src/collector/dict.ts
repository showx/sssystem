import { PROP_TYPE_LABEL, SYSTEM_EVENT_PROPS, type PropScope, type PropType } from '@gda/shared';
import type { MetaDb } from '../common/metadb.ts';
import type { ColumnSpec } from '../common/schema.ts';
import type { PropValue, TypedProp } from './validate.ts';

export const LIMITS = { events: 500, eventProps: 1000, userProps: 500 };

interface ProjectDict {
  events: Set<string>;
  /** 小写属性名 → 首次出现时的写法和类型。官方规则：属性名不区分大小写 */
  props: Record<PropScope, Map<string, { name: string; type: PropType }>>;
  links: Set<string>;
}

/** 事件和属性字典的内存缓存，首次见到时登记到元数据库。 */
export class Dict {
  private cache = new Map<number, ProjectDict>();
  /** 新登记、还没在 ClickHouse 建列的属性 */
  pendingColumns: ColumnSpec[] = [];
  private readonly meta: MetaDb;

  constructor(meta: MetaDb) {
    this.meta = meta;
  }

  forget() {
    this.cache.clear();
  }

  private project(pid: number): ProjectDict {
    let d = this.cache.get(pid);
    if (!d) {
      d = { events: new Set(), props: { event: new Map(), user: new Map() }, links: new Set() };
      for (const e of this.meta.listEvents(pid)) d.events.add(e.name);
      for (const p of this.meta.listProps(pid)) d.props[p.scope].set(p.name.toLowerCase(), { name: p.name, type: p.type });
      for (const l of this.meta.listEventProps(pid)) d.links.add(l.event + '|' + l.prop.toLowerCase());
      this.cache.set(pid, d);
    }
    return d;
  }

  /** 返回不可用的原因；登记成功返回 null。 */
  registerEvent(pid: number, name: string, now: number): string | null {
    const d = this.project(pid);
    if (d.events.has(name)) return null;
    if (d.events.size >= LIMITS.events) return `项目的事件种类已达上限 ${LIMITS.events} 个，新事件 ${name} 未入库`;
    this.meta.addEvent(pid, name, now);
    d.events.add(name);
    return null;
  }

  /**
   * 按字典里固定的类型解析一个属性。write=false 时只检查不登记（调试模式用）。
   * 返回字符串表示该属性要丢弃的原因。
   */
  resolve(pid: number, scope: PropScope, p: TypedProp, now: number, write = true): { name: string; type: PropType; value: PropValue } | string | null {
    if (scope === 'event' && Object.hasOwn(SYSTEM_EVENT_PROPS, p.name)) return null;
    const map = this.project(pid).props[scope];
    const key = p.name.toLowerCase();
    const known = map.get(key);
    if (!known) {
      const limit = scope === 'event' ? LIMITS.eventProps : LIMITS.userProps;
      if (map.size >= limit) return `${scope === 'event' ? '事件' : '用户'}属性已达上限 ${limit} 个，新属性未入库`;
      if (write) {
        this.meta.addProp(pid, scope, p.name, p.type, now);
        map.set(key, { name: p.name, type: p.type });
        this.pendingColumns.push({ pid, scope, name: p.name, type: p.type });
      }
      return p;
    }
    if (known.type === p.type) return { name: known.name, type: p.type, value: p.value };
    // 文本属性偶尔收到形如时间的字符串，仍按文本存
    if (known.type === 'string' && p.type === 'datetime') return { name: known.name, type: 'string', value: p.value };
    // 空数组无法区分列表和对象组
    if (known.type === 'object_list' && p.type === 'list' && (p.value as string[]).length === 0) return { name: known.name, type: 'object_list', value: '[]' };
    return `类型不一致：字典中为${PROP_TYPE_LABEL[known.type]}，收到${PROP_TYPE_LABEL[p.type]}，该属性未入库`;
  }

  known(pid: number, scope: PropScope, name: string): { name: string; type: PropType } | undefined {
    return this.project(pid).props[scope].get(name.toLowerCase());
  }

  link(pid: number, event: string, prop: string) {
    const d = this.project(pid);
    const key = event + '|' + prop.toLowerCase();
    if (d.links.has(key)) return;
    this.meta.addEventProp(pid, event, prop);
    d.links.add(key);
  }
}
