import { DeleteOutlined, PlusOutlined, SearchOutlined } from '@ant-design/icons';
import type { Report } from '@gda/shared';
import { App, Button, Dropdown, Input, Select, Table } from 'antd';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, useProject, useRefresh, useReports } from '../lib/api.ts';
import { dateTime, TYPE_NAME } from '../lib/format.ts';
import { useAct } from '../lib/hooks.ts';

export default function Reports() {
  const { project, canEdit } = useProject();
  const { data, isPending } = useReports(project.id);
  const { modal } = App.useApp();
  const act = useAct();
  const refresh = useRefresh();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [type, setType] = useState<Report['query']['type'] | undefined>();

  const remove = async (r: Report) => {
    const base = `/projects/${project.id}/reports/${r.id}`;
    let used: { name: string }[] = [];
    if (!(await act(async () => (used = (await api<{ usedBy: { name: string }[] }>('GET', base)).usedBy)))) return;
    modal.confirm({
      title: `删除报表「${r.name}」？`,
      content: used.length ? `它正用在看板「${used.map((d) => d.name).join('」「')}」里，删除后这些看板上的卡片也会消失。` : '删除后无法恢复。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => act(async () => { await api('DELETE', base); await refresh('reports', 'dashboard'); }, '已删除'),
    });
  };

  return (
    <div className="page-body">
      <div className="board-head">
        <h1>已存报表</h1>
        <div className="toolbar">
          <Input allowClear prefix={<SearchOutlined />} placeholder="搜索名称" aria-label="搜索报表" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 200 }} />
          <Select allowClear placeholder="全部类型" aria-label="报表类型" value={type} onChange={setType} options={Object.entries(TYPE_NAME).map(([value, label]) => ({ value: value as Report['query']['type'], label }))} style={{ width: 120 }} />
          <Dropdown menu={{ items: Object.entries(TYPE_NAME).map(([key, label]) => ({ key, label })), onClick: ({ key }) => navigate(`/p/${project.id}/analysis/${key}`) }}>
            <Button type="primary" icon={<PlusOutlined />}>新建分析</Button>
          </Dropdown>
        </div>
      </div>
      <section className="panel">
        <Table<Report>
          rowKey="id"
          size="middle"
          loading={isPending}
          dataSource={data?.filter((r) => r.name.toLowerCase().includes(search.toLowerCase()) && (!type || r.query.type === type))}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          locale={{ emptyText: '还没有保存过报表' }}
          columns={[
            { title: '名称', render: (_, r) => <Link to={`/p/${project.id}/analysis/${r.query.type}?report=${r.id}`}>{r.name}</Link> },
            { title: '类型', width: 110, render: (_, r) => TYPE_NAME[r.query.type] },
            { title: '说明', dataIndex: 'description', render: (v: string) => v || <span className="muted">-</span> },
            { title: '创建人', width: 120, dataIndex: 'ownerName', render: (v: string) => v || '系统' },
            { title: '更新时间', width: 160, render: (_, r) => dateTime(r.updatedAt, project.timezone) },
            ...(canEdit ? [{ title: '', width: 60, render: (_: unknown, r: Report) => <Button type="text" danger aria-label={`删除报表「${r.name}」`} icon={<DeleteOutlined />} onClick={() => void remove(r)} /> }] : []),
          ]}
        />
      </section>
    </div>
  );
}
