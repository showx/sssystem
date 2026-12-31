import { CloseOutlined, FilterOutlined, PlusOutlined } from '@ant-design/icons';
import { type FilterGroup, type FilterItem, type FilterOp, PROP_TYPE_LABEL, type PropMeta, type PropRef } from '@gda/shared';
import { useQuery } from '@tanstack/react-query';
import { Button, DatePicker, Input, InputNumber, Segmented, Select } from 'antd';
import dayjs from 'dayjs';
import { useMemo, useState } from 'react';
import { api, useProject } from '../lib/api.ts';
import { NO_VALUE, OP_NAME, OPS } from '../lib/format.ts';

const searchBy = { optionFilterProp: 'search' } as const;

export function EventSelect({ value, onChange, any = false, style }: { value: string; onChange: (v: string) => void; any?: boolean; style?: React.CSSProperties }) {
  const { names } = useProject();
  const options = useMemo(() => {
    const list = names.events
      .filter((e) => !e.hidden || e.name === value)
      .map((e) => ({
        value: e.name,
        search: `${e.name} ${e.displayName}`,
        title: e.name,
        label: e.displayName || e.name,
      }));
    return any || value === '*' ? [{ value: '*', search: '任意事件 *', title: '任意事件', label: '任意事件' }, ...list] : list;
  }, [names, any, value]);
  return (
    <Select
      showSearch={searchBy}
      aria-label="事件"
      value={value || undefined}
      placeholder="选择事件"
      onChange={onChange}
      options={options}
      popupMatchSelectWidth={260}
      style={{ minWidth: 150, ...style }}
      optionRender={(o) => (
        <div className="opt">
          <span>{o.label}</span>
          {o.label !== o.value && o.value !== '*' && <em>{o.value}</em>}
        </div>
      )}
    />
  );
}

const key = (r: PropRef) => r.scope + ':' + r.name;

/** 选属性。events 限定事件属性只显示这些事件出现过的。 */
export function PropSelect({
  value,
  onChange,
  events,
  scopes = ['event', 'user'],
  accept,
  allowClear,
  placeholder = '选择属性',
}: {
  value?: PropRef;
  onChange: (r: PropRef | undefined) => void;
  events?: string[];
  scopes?: ('event' | 'user')[];
  accept?: (p: PropMeta) => boolean;
  allowClear?: boolean;
  placeholder?: string;
}) {
  const { names } = useProject();
  const options = useMemo(() => {
    const limit = events && !events.includes('*') && events.some(Boolean) ? new Set(events) : null;
    const pick = (scope: 'event' | 'user') =>
      names.props
        .filter((p) => p.scope === scope && !p.hidden && (!accept || accept(p)) && (!limit || !p.events || p.events.some((e) => limit.has(e)) || (value && key(value) === key(p))))
        .map((p) => ({ value: key(p), label: p.displayName || p.name, search: `${p.name} ${p.displayName}`, title: p.name, type: PROP_TYPE_LABEL[p.type] }));
    return [
      { label: '事件属性', title: 'event', options: scopes.includes('event') ? pick('event') : [] },
      { label: '用户属性', title: 'user', options: scopes.includes('user') ? pick('user') : [] },
    ].filter((g) => g.options.length);
  }, [names, events, scopes, accept, value]);
  return (
    <Select
      showSearch={searchBy}
      allowClear={allowClear}
      aria-label="属性"
      placeholder={placeholder}
      value={value?.name ? key(value) : undefined}
      onChange={(v?: string) => onChange(v ? { scope: v.slice(0, v.indexOf(':')) as PropRef['scope'], name: v.slice(v.indexOf(':') + 1) } : undefined)}
      options={options}
      popupMatchSelectWidth={260}
      style={{ minWidth: 130 }}
      optionRender={(o) => (
        <div className="opt">
          <span>{o.label}</span>
          <em>{(o.data as { type?: string }).type}</em>
        </div>
      )}
    />
  );
}

function ValueSelect({ prop, value, onChange, numeric, event }: { prop: PropRef; value: (string | number)[]; onChange: (v: (string | number)[]) => void; numeric: boolean; event?: string }) {
  const { project } = useProject();
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const { data, isFetching } = useQuery({
    queryKey: ['values', project.id, prop, search, event],
    queryFn: () => api<string[]>('GET', `/projects/${project.id}/prop-values?${new URLSearchParams({ scope: prop.scope, name: prop.name, search, ...(event ? { event } : {}) })}`),
    enabled: open,
  });
  return (
    <Select
      mode="tags"
      aria-label="筛选值"
      placeholder="选择或输入"
      loading={isFetching}
      value={value.map(String)}
      onOpenChange={setOpen}
      showSearch={{ filterOption: false, onSearch: setSearch }}
      onChange={(vs: string[]) => onChange(numeric ? vs.map(Number).filter(Number.isFinite) : vs)}
      options={(data ?? []).map((v) => ({ value: v, label: v }))}
      tokenSeparators={[',', '，', '\n']}
      maxTagCount={3}
      style={{ minWidth: 140, maxWidth: 320 }}
    />
  );
}

function FilterRow({ item, onChange, onRemove, events }: { item: FilterItem; onChange: (f: FilterItem) => void; onRemove: () => void; events?: string[] }) {
  const { names } = useProject();
  const type = names.find(item.prop)?.type ?? 'string';
  const v = item.values ?? [];
  let input: React.ReactNode = null;
  if (item.prop.name && !NO_VALUE.includes(item.op)) {
    if (type === 'datetime') {
      const pick = (i: number) => (
        <DatePicker
          key={i}
          aria-label="筛选日期"
          value={v[i] ? dayjs(v[i]) : null}
          onChange={(d) => {
            const next = [...v];
            next[i] = d ? d.format('YYYY-MM-DD') : '';
            onChange({ ...item, values: next });
          }}
        />
      );
      input = item.op === 'between' ? [pick(0), pick(1)] : pick(0);
    } else if (type === 'number' && !['eq', 'neq'].includes(item.op)) {
      const box = (i: number) => (
        <InputNumber
          key={i}
          aria-label="筛选数值"
          value={v[i] === '' ? null : (v[i] as number)}
          onChange={(n) => {
            const next = [...v];
            next[i] = n ?? '';
            onChange({ ...item, values: next });
          }}
          style={{ width: 100 }}
        />
      );
      input = item.op === 'between' ? [box(0), box(1)] : box(0);
    } else if (item.op === 'contains' || item.op === 'not_contains') {
      input = <Input aria-label="筛选文本" value={v[0] ?? ''} onChange={(e) => onChange({ ...item, values: [e.target.value] })} style={{ width: 160 }} />;
    } else {
      input = <ValueSelect prop={item.prop} value={v} numeric={type === 'number'} event={events?.length === 1 ? events[0] : undefined} onChange={(values) => onChange({ ...item, values })} />;
    }
  }
  return (
    <div className="filter-row">
      <PropSelect
        value={item.prop}
        events={events}
        onChange={(p) => p && onChange({ prop: p, op: OPS[names.find(p)?.type ?? 'string'][0]!, values: [] })}
      />
      <Select<FilterOp>
        aria-label="比较方式"
        value={item.op}
        onChange={(op) => onChange({ ...item, op, values: NO_VALUE.includes(op) || (op === 'between') !== (item.op === 'between') ? [] : v })}
        options={OPS[type].map((o) => ({ value: o, label: OP_NAME[o] }))}
        popupMatchSelectWidth={false}
        style={{ minWidth: 86 }}
      />
      {input}
      <Button type="text" size="small" aria-label="删除筛选条件" icon={<CloseOutlined />} onClick={onRemove} />
    </div>
  );
}

export function FilterEditor({ value, onChange, events, label = '添加筛选' }: { value?: FilterGroup; onChange: (g: FilterGroup | undefined) => void; events?: string[]; label?: string }) {
  const items = value?.items ?? [];
  const relation = value?.relation ?? 'and';
  const set = (next: FilterItem[]) => onChange(next.length ? { relation, items: next } : undefined);
  return (
    <div className="filters">
      {items.length > 1 && (
        <Segmented<FilterGroup['relation']>
          size="small"
          value={relation}
          onChange={(r) => onChange({ relation: r, items })}
          options={[
            { value: 'and', label: '满足全部' },
            { value: 'or', label: '满足任一' },
          ]}
        />
      )}
      {items.map((f, i) => (
        <FilterRow key={i} item={f} events={events} onChange={(n) => set(items.map((x, j) => (j === i ? n : x)))} onRemove={() => set(items.filter((_, j) => j !== i))} />
      ))}
      <Button
        type="text"
        size="small"
        icon={items.length ? <PlusOutlined /> : <FilterOutlined />}
        onClick={() => set([...items, { prop: { scope: 'event', name: '' }, op: 'eq', values: [] }])}
      >
        {label}
      </Button>
    </div>
  );
}
