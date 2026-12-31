import { SearchOutlined } from '@ant-design/icons';
import { type EventMeta, PROP_TYPE_LABEL, type PropMeta, SYSTEM_EVENT_PROPS } from '@gda/shared';
import { useQuery } from '@tanstack/react-query';
import { Input, Switch, Table, Tabs, Tag } from 'antd';
import { useState } from 'react';
import { api, useProject, useRefresh } from '../lib/api.ts';
import { dateTime, int } from '../lib/format.ts';
import { useAct } from '../lib/hooks.ts';

/** 失去焦点或回车时保存 */
function Editable({ value, onSave, placeholder, label, readOnly }: { value: string; onSave: (v: string) => Promise<boolean>; placeholder: string; label: string; readOnly: boolean }) {
  const [text, setText] = useState(value);
  if (readOnly) return value ? <>{value}</> : <span className="muted">-</span>;
  return (
    <Input
      size="small"
      variant="filled"
      aria-label={label}
      value={text}
      placeholder={placeholder}
      maxLength={60}
      onChange={(e) => setText(e.target.value)}
      onPressEnter={(e) => e.currentTarget.blur()}
      onBlur={() => text.trim() !== value && void onSave(text.trim()).then((ok) => !ok && setText(value))}
    />
  );
}

export default function Dict() {
  const { project, names, canEdit } = useProject();
  const act = useAct();
  const refresh = useRefresh();
  const [search, setSearch] = useState('');
  const volumes = useQuery({ queryKey: ['volumes', project.id], queryFn: () => api<Record<string, number>>('GET', `/projects/${project.id}/dict/volumes`) });
  const hit = (x: { name: string; displayName: string }) => `${x.name} ${x.displayName}`.toLowerCase().includes(search.trim().toLowerCase());
  const save = (kind: 'event' | 'prop', body: object) =>
    act(async () => {
      await api('PATCH', `/projects/${project.id}/dict/${kind}`, body);
      await refresh('dict');
    }, '已保存');

  const edits = <T extends EventMeta | PropMeta>(kind: 'event' | 'prop', id: (x: T) => object) => [
    {
      title: '显示名',
      width: 200,
      render: (_: unknown, x: T) => <Editable key={x.displayName} readOnly={!canEdit} label={`${x.name} 的显示名`} placeholder="填写中文名" value={x.displayName} onSave={(displayName) => save(kind, { ...id(x), displayName })} />,
    },
    {
      title: '说明',
      width: 260,
      render: (_: unknown, x: T) => <Editable key={x.description} readOnly={!canEdit} label={`${x.name} 的说明`} placeholder="填写说明" value={x.description} onSave={(description) => save(kind, { ...id(x), description })} />,
    },
  ];
  const visible = <T extends EventMeta | PropMeta>(kind: 'event' | 'prop', id: (x: T) => object) => ({
    title: '在选择框显示',
    width: 120,
    render: (_: unknown, x: T) => <Switch size="small" disabled={!canEdit} checked={!x.hidden} aria-label={`${x.name} 在选择框显示`} onChange={(on) => void save(kind, { ...id(x), hidden: !on })} />,
  });
  const byEvent = (e: EventMeta) => ({ name: e.name });
  const byProp = (p: PropMeta) => ({ name: p.name, scope: p.scope });
  const pagination = { pageSize: 50, hideOnSinglePage: true };

  const props = (scope: 'event' | 'user') => (
    <Table<PropMeta>
      size="small"
      rowKey="name"
      pagination={pagination}
      scroll={{ x: 'max-content' }}
      locale={{ emptyText: '还没有收到过这类属性' }}
      dataSource={names.props.filter((p) => p.scope === scope && !Object.hasOwn(SYSTEM_EVENT_PROPS, p.name) && hit(p))}
      columns={[
        { title: '属性名', dataIndex: 'name', render: (v: string) => <code>{v}</code> },
        ...edits<PropMeta>('prop', byProp),
        { title: '类型', width: 90, render: (_, p) => <Tag>{PROP_TYPE_LABEL[p.type]}</Tag> },
        ...(scope === 'event'
          ? [
              {
                title: '出现在',
                render: (_: unknown, p: PropMeta) => {
                  const e = p.events ?? [];
                  return <span className="muted">{e.length > 3 ? `${e.slice(0, 3).map(names.event).join('、')} 等 ${e.length} 个事件` : e.map(names.event).join('、')}</span>;
                },
              },
            ]
          : []),
        { title: '首次出现', width: 150, render: (_, p) => dateTime(p.createdAt, project.timezone) },
        visible<PropMeta>('prop', byProp),
      ]}
    />
  );
  const count = (scope: 'event' | 'user') => names.props.filter((p) => p.scope === scope && !Object.hasOwn(SYSTEM_EVENT_PROPS, p.name)).length;

  return (
    <div className="page-body">
      <div className="board-head">
        <h1>事件和属性</h1>
        <Input allowClear prefix={<SearchOutlined />} placeholder="搜索名称或显示名" aria-label="搜索事件和属性" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 240 }} />
      </div>
      <section className="panel">
        <p className="muted">事件和属性在第一次上报时自动登记。属性类型以第一次上报为准，之后类型对不上的值会被丢弃，并记录在「异常数据」。</p>
        <Tabs
          items={[
            {
              key: 'events',
              label: `事件 ${names.events.length}`,
              children: (
                <Table<EventMeta>
                  size="small"
                  rowKey="name"
                  pagination={pagination}
                  scroll={{ x: 'max-content' }}
                  locale={{ emptyText: '还没有收到过事件' }}
                  dataSource={names.events.filter(hit)}
                  columns={[
                    { title: '事件名', dataIndex: 'name', render: (v: string) => <code>{v}</code> },
                    ...edits<EventMeta>('event', byEvent),
                    { title: '近 30 天条数', width: 130, align: 'right', render: (_, e) => (volumes.data ? int(volumes.data[e.name] ?? 0) : '-') },
                    { title: '首次出现', width: 150, render: (_, e) => dateTime(e.createdAt, project.timezone) },
                    visible<EventMeta>('event', byEvent),
                  ]}
                />
              ),
            },
            { key: 'event-props', label: `事件属性 ${count('event')}`, children: props('event') },
            { key: 'user-props', label: `用户属性 ${count('user')}`, children: props('user') },
          ]}
        />
      </section>
    </div>
  );
}
