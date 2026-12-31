import {
  BarChartOutlined,
  CaretDownOutlined,
  CaretRightOutlined,
  EllipsisOutlined,
  FileAddOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  FundOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { type AnalysisQuery, type Dashboard, type DashboardCard, type DashboardSummary, type DateRange, type Folder, type ReportView, type Space, type Tree } from '@gda/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Dropdown, Empty, Input, Modal, Select, Spin, Table, Tooltip } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import GridLayout, { type Layout, useContainerWidth } from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { DrillDrawer, type DrillTarget } from '../components/DrillDrawer.tsx';
import { NameModal } from '../components/NameModal.tsx';
import { RangePicker } from '../components/RangePicker.tsx';
import { api, useAnalysis, useDashboard, useProject, useRefresh, useReports, useTree } from '../lib/api.ts';
import { downloadCsv, TYPE_NAME } from '../lib/format.ts';
import { useAct } from '../lib/hooks.ts';
import { GroupPicker } from '../results/FunnelView.tsx';
import { describeQuery, ResultView, toCsv } from '../results/ResultView.tsx';

const SPACE_NAME: Record<Space, string> = { project: '项目空间', personal: '个人空间' };

export default function Dashboards() {
  const { project, canEdit } = useProject();
  const did = Number(useParams().did) || null;
  const { data: tree, error } = useTree(project.id);
  const [collapsed, setCollapsed] = useState(false);
  const last = `gda:last-dashboard:${project.id}`;
  useEffect(() => {
    if (did) localStorage.setItem(last, String(did));
  }, [did, last]);

  if (error) return <div className="center page"><Alert type="error" showIcon title={error.message} /></div>;
  if (!tree) return <div className="center page"><Spin /></div>;
  if (!did && tree.dashboards.length) {
    const prev = Number(localStorage.getItem(last));
    const to = tree.dashboards.find((d) => d.id === prev) ?? tree.dashboards.find((d) => d.space === 'project') ?? tree.dashboards[0]!;
    return <Navigate to={`/p/${project.id}/dashboards/${to.id}`} replace />;
  }
  return (
    <div className="split">
      {collapsed ? (
        <button type="button" className="side-open" aria-label="展开看板列表" onClick={() => setCollapsed(false)}>
          <MenuUnfoldOutlined />
        </button>
      ) : (
        <Side tree={tree} current={did} onCollapse={() => setCollapsed(true)} />
      )}
      <main>
        {did ? (
          <Board key={did} id={did} />
        ) : (
          <div className="center page">
            <Empty description={canEdit ? '还没有看板，点左上角的加号新建一个' : '还没有看板'} />
          </div>
        )}
      </main>
    </div>
  );
}

// ---------------- 左侧看板树 ----------------

type Naming =
  | { kind: 'new-folder' | 'new-dashboard'; space: Space; folderId: number | null }
  | { kind: 'rename-folder' | 'rename-dashboard'; id: number; name: string };
const NAMING_TITLE = { 'new-folder': '新建文件夹', 'new-dashboard': '新建看板', 'rename-folder': '重命名文件夹', 'rename-dashboard': '重命名看板' };

function Side({ tree, current, onCollapse }: { tree: Tree; current: number | null; onCollapse: () => void }) {
  const { project, canEdit } = useProject();
  const { modal } = App.useApp();
  const navigate = useNavigate();
  const act = useAct();
  const refresh = useRefresh();
  const [search, setSearch] = useState('');
  const [closed, setClosed] = useState<Set<number>>(new Set());
  const [naming, setNaming] = useState<Naming | null>(null);
  const [moving, setMoving] = useState<DashboardSummary | null>(null);
  const base = `/projects/${project.id}`;

  const match = (n: string) => n.toLowerCase().includes(search.trim().toLowerCase());
  const save = async (name: string) => {
    const n = naming!;
    let created: number | null = null;
    const ok = await act(async () => {
      if (n.kind === 'new-folder') await api('POST', `${base}/folders`, { name, space: n.space });
      else if (n.kind === 'new-dashboard') created = (await api<{ id: number }>('POST', `${base}/dashboards`, { name, space: n.space, folderId: n.folderId })).id;
      else if ('id' in n) await api('PATCH', `${base}/${n.kind === 'rename-folder' ? 'folders' : 'dashboards'}/${n.id}`, { name });
      await refresh('tree', 'dashboard');
    });
    if (!ok) return;
    setNaming(null);
    if (created) navigate(`/p/${project.id}/dashboards/${created}`);
  };
  const remove = (kind: 'folders' | 'dashboards', id: number, name: string) =>
    modal.confirm({
      title: `删除「${name}」？`,
      content: kind === 'folders' ? '只删除文件夹，里面的看板会移到上一层。' : '看板会被删除，里面用到的报表仍然保留。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        const ok = await act(async () => {
          await api('DELETE', `${base}/${kind}/${id}`);
          await refresh('tree');
        }, '已删除');
        if (ok && kind === 'dashboards' && id === current) navigate(`/p/${project.id}/dashboards`);
      },
    });

  const board = (d: DashboardSummary) => (
    <div key={d.id} className={`node leaf${d.id === current ? ' on' : ''}${d.folderId ? ' in' : ''}`}>
      <button type="button" onClick={() => navigate(`/p/${project.id}/dashboards/${d.id}`)}>
        <FundOutlined />
        <span>{d.name}</span>
      </button>
      {canEdit && (
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              { key: 'rename', label: '重命名' },
              { key: 'move', label: '移动到…' },
              { key: 'delete', label: '删除', danger: true },
            ],
            onClick: ({ key }) => (key === 'rename' ? setNaming({ kind: 'rename-dashboard', id: d.id, name: d.name }) : key === 'move' ? setMoving(d) : remove('dashboards', d.id, d.name)),
          }}
        >
          <Button type="text" size="small" className="node-more" aria-label={`看板「${d.name}」的更多操作`} icon={<EllipsisOutlined />} />
        </Dropdown>
      )}
    </div>
  );

  const space = (s: Space) => {
    const boards = tree.dashboards.filter((d) => d.space === s);
    const folders = tree.folders.filter((f) => f.space === s);
    const top = boards.filter((d) => !d.folderId && match(d.name));
    const shown = folders
      .map((f) => ({ f, items: boards.filter((d) => d.folderId === f.id && (match(d.name) || match(f.name))) }))
      .filter((x) => !search.trim() || x.items.length || match(x.f.name));
    return (
      <section key={s}>
        <h3>
          {SPACE_NAME[s]}
          {canEdit && (
            <span>
              <Tooltip title="新建文件夹">
                <Button type="text" size="small" aria-label={`在${SPACE_NAME[s]}新建文件夹`} icon={<FolderAddOutlined />} onClick={() => setNaming({ kind: 'new-folder', space: s, folderId: null })} />
              </Tooltip>
              <Tooltip title="新建看板">
                <Button type="text" size="small" aria-label={`在${SPACE_NAME[s]}新建看板`} icon={<FileAddOutlined />} onClick={() => setNaming({ kind: 'new-dashboard', space: s, folderId: null })} />
              </Tooltip>
            </span>
          )}
        </h3>
        {shown.map(({ f, items }) => folder(f, items))}
        {top.map(board)}
        {!shown.length && !top.length && <p className="muted empty">{search ? '没有匹配的看板' : '空'}</p>}
      </section>
    );
  };
  const folder = (f: Folder, items: DashboardSummary[]) => {
    const open = !!search.trim() || !closed.has(f.id);
    return (
      <div key={f.id}>
        <div className="node">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => {
              const next = new Set(closed);
              if (!next.delete(f.id)) next.add(f.id);
              setClosed(next);
            }}
          >
            {open ? <CaretDownOutlined className="tiny" /> : <CaretRightOutlined className="tiny" />}
            {open ? <FolderOpenOutlined /> : <FolderOutlined />}
            <span>{f.name}</span>
          </button>
          {canEdit && (
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  { key: 'new', label: '在此新建看板' },
                  { key: 'rename', label: '重命名' },
                  { key: 'delete', label: '删除', danger: true },
                ],
                onClick: ({ key }) =>
                  key === 'new' ? setNaming({ kind: 'new-dashboard', space: f.space, folderId: f.id }) : key === 'rename' ? setNaming({ kind: 'rename-folder', id: f.id, name: f.name }) : remove('folders', f.id, f.name),
              }}
            >
              <Button type="text" size="small" className="node-more" aria-label={`文件夹「${f.name}」的更多操作`} icon={<EllipsisOutlined />} />
            </Dropdown>
          )}
        </div>
        {open && items.map(board)}
      </div>
    );
  };

  return (
    <aside className="side">
      <div className="side-search">
        <Input allowClear variant="borderless" prefix={<SearchOutlined className="muted" />} placeholder="搜索看板" aria-label="搜索看板" value={search} onChange={(e) => setSearch(e.target.value)} />
        {canEdit && (
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                { key: 'new-dashboard', icon: <FileAddOutlined />, label: '新建看板' },
                { key: 'new-folder', icon: <FolderAddOutlined />, label: '新建文件夹' },
              ],
              onClick: ({ key }) => setNaming({ kind: key as 'new-dashboard', space: 'project', folderId: null }),
            }}
          >
            <Button type="text" aria-label="新建" icon={<PlusOutlined />} />
          </Dropdown>
        )}
      </div>
      <div className="side-body">
        {space('project')}
        {space('personal')}
      </div>
      <button type="button" className="side-fold" aria-label="收起看板列表" onClick={onCollapse}>
        <MenuFoldOutlined />
      </button>
      <NameModal
        open={!!naming}
        title={naming ? NAMING_TITLE[naming.kind] : ''}
        initial={naming && 'name' in naming ? naming.name : ''}
        onOk={save}
        onClose={() => setNaming(null)}
      />
      {moving && (
        <MoveModal
          board={moving}
          folders={tree.folders.filter((f) => f.space === moving.space)}
          onClose={() => setMoving(null)}
          onOk={async (folderId) => {
            const ok = await act(async () => {
              await api('PATCH', `${base}/dashboards/${moving.id}`, { folderId });
              await refresh('tree');
            });
            if (ok) setMoving(null);
          }}
        />
      )}
    </aside>
  );
}

function MoveModal({ board, folders, onOk, onClose }: { board: DashboardSummary; folders: Folder[]; onOk: (id: number | null) => Promise<void>; onClose: () => void }) {
  const [id, setId] = useState(board.folderId ?? 0);
  return (
    <Modal open title={`移动「${board.name}」`} okText="移动" cancelText="取消" width={400} onCancel={onClose} onOk={() => onOk(id || null)}>
      <Select aria-label="目标文件夹" value={id} onChange={setId} style={{ width: '100%' }} options={[{ value: 0, label: '不放进文件夹' }, ...folders.map((f) => ({ value: f.id, label: f.name }))]} />
    </Modal>
  );
}

// ---------------- 看板 ----------------

const ROW = 32;
const GAP = 16;

function Board({ id }: { id: number }) {
  const { project } = useProject();
  const { data, error } = useDashboard(project.id, id);
  if (error) return <div className="center page"><Alert type="error" showIcon title={error.message} /></div>;
  if (!data) return <div className="center page"><Spin /></div>;
  return <BoardView data={data} />;
}

function BoardView({ data }: { data: Dashboard }) {
  const { id } = data;
  const { project, canEdit } = useProject();
  const act = useAct();
  const refresh = useRefresh();
  const qc = useQueryClient();
  const [range, setRange] = useState<DateRange | null | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  const [drill, setDrill] = useState<DrillTarget | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const { width, containerRef, mounted } = useContainerWidth({ initialWidth: 1200 });
  const base = `/projects/${project.id}/dashboards/${id}`;
  const active = range === undefined ? data.range : range;
  const dirty = JSON.stringify(active) !== JSON.stringify(data.range);
  const layout: Layout = data.cards.map((c) => ({ i: String(c.id), x: c.x, y: c.y, w: c.w, h: c.h, minW: 6, minH: 4 }));

  const saveLayout = (next: Layout) => {
    const pos = new Map(next.map((l) => [Number(l.i), l]));
    const cards = data.cards.map((c) => {
      const l = pos.get(c.id);
      return l ? { ...c, x: l.x, y: l.y, w: l.w, h: l.h } : c;
    });
    if (cards.every((c, i) => c.x === data.cards[i]!.x && c.y === data.cards[i]!.y && c.w === data.cards[i]!.w && c.h === data.cards[i]!.h)) return;
    qc.setQueryData<Dashboard>(['dashboard', project.id, id], { ...data, cards });
    void act(() => api('PUT', `${base}/layout`, cards.map(({ id, x, y, w, h }) => ({ id, x, y, w, h })))).then((ok) => {
      if (!ok) void refresh('dashboard');
    });
  };

  return (
    <div className="board">
      <div className="board-head">
        <h1>{data.name}</h1>
        <div className="toolbar">
          <RangePicker value={active} placeholder="各报表自己的时间" onChange={setRange} onClear={() => setRange(null)} />
          {canEdit && dirty && (
            <Button type="link" onClick={() => void act(async () => { await api('PATCH', base, { range: active }); await refresh('dashboard'); }, '已设为这个看板的默认时间')}>
              设为默认时间
            </Button>
          )}
          <Tooltip title="重新查询全部卡片">
            <Button
              icon={<ReloadOutlined spin={refreshing} />}
              onClick={() => {
                setRefreshing(true);
                void refresh('analysis', 'dashboard').finally(() => setRefreshing(false));
              }}
            >
              刷新
            </Button>
          </Tooltip>
          {canEdit && (
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setAdding(true)}>
              添加报表
            </Button>
          )}
        </div>
      </div>
      <div ref={containerRef}>
        {!data.cards.length ? (
          <div className="center page">
            <Empty description={canEdit ? '看板还是空的，添加一张报表' : '看板还是空的'} />
          </div>
        ) : (
          mounted && (
            <GridLayout
              width={width}
              layout={layout}
              gridConfig={{ cols: 24, rowHeight: ROW, margin: [GAP, GAP], containerPadding: [0, 0] }}
              dragConfig={{ enabled: canEdit, handle: '.card-head', cancel: 'button,.ant-btn' }}
              resizeConfig={{ enabled: canEdit, handles: ['se'] }}
              onDragStop={(l) => saveLayout(l)}
              onResizeStop={(l) => saveLayout(l)}
            >
              {data.cards.map((c) => (
                <div key={c.id} className="card">
                  <Card card={c} range={active} canEdit={canEdit} onDrill={setDrill} base={base} />
                </div>
              ))}
            </GridLayout>
          )
        )}
      </div>
      <DrillDrawer target={drill} onClose={() => setDrill(null)} />
      {adding && <AddCard base={base} existing={data.cards.map((c) => c.reportId)} onClose={() => setAdding(false)} />}
    </div>
  );
}

function Card({ card, range, canEdit, onDrill, base }: { card: DashboardCard; range: DateRange | null; canEdit: boolean; onDrill: (t: DrillTarget) => void; base: string }) {
  const { project, names } = useProject();
  const navigate = useNavigate();
  const act = useAct();
  const refresh = useRefresh();
  const { modal } = App.useApp();
  const { report } = card;
  const query = useMemo<AnalysisQuery>(() => (range ? { ...report.query, range } : report.query), [report.query, range]);
  const [view, setView] = useState<ReportView>(report.view);
  const { data, error, isFetching, isPlaceholderData, refetch } = useAnalysis(project.id, query);
  const picks = data && data.type !== 'event' && data.groups.length > 1 && (data.type === 'funnel' || view.chart === 'retention_line');

  const changeView = (v: ReportView) => {
    setView(v);
    // 有编辑权限时，展示哪些分组会随报表保存；只读账号只影响自己当前页面
    if (canEdit) void act(() => api('PUT', `/projects/${project.id}/reports/${report.id}`, { name: report.name, description: report.description, query: report.query, view: v }));
  };

  return (
    <>
      <div className={`card-head${canEdit ? ' drag' : ''}`}>
        <div>
          <h2>{report.name}</h2>
          <div className="meta">
            {picks && <GroupPicker keys={data.groups.map((g) => g.key)} total={data.groupTotal} view={view} onChange={changeView} />}
            {describeQuery(query, names).map((t) => (
              <span key={t}>{t}</span>
            ))}
          </div>
        </div>
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              { key: 'open', label: canEdit ? '编辑报表' : '打开报表' },
              { key: 'refresh', label: '刷新' },
              { key: 'csv', label: '下载 CSV', disabled: !data },
              ...(canEdit ? [{ type: 'divider' as const }, { key: 'remove', label: '从看板移除', danger: true }] : []),
            ],
            onClick: ({ key }) => {
              if (key === 'open') navigate(`/p/${project.id}/analysis/${report.query.type}?report=${report.id}`);
              else if (key === 'refresh') void refetch();
              else if (key === 'csv') downloadCsv(report.name, toCsv(query, data!, names));
              else
                modal.confirm({
                  title: `从看板移除「${report.name}」？`,
                  content: '报表本身会保留，可以再次添加。',
                  okText: '移除',
                  cancelText: '取消',
                  onOk: () => act(async () => { await api('DELETE', `${base}/cards/${card.id}`); await refresh('dashboard'); }),
                });
            },
          }}
        >
          <Button type="text" size="small" aria-label={`「${report.name}」的更多操作`} icon={<EllipsisOutlined />} />
        </Dropdown>
      </div>
      <div className="card-body">
        <ResultView query={query} view={view} data={data} error={error} loading={isFetching && (isPlaceholderData || !data)} onRetry={() => void refetch()} onDrill={(selector, title) => onDrill({ query, selector, title: `${report.name}：${title}` })} />
      </div>
    </>
  );
}

function AddCard({ base, existing, onClose }: { base: string; existing: number[]; onClose: () => void }) {
  const { project } = useProject();
  const navigate = useNavigate();
  const { data } = useReports(project.id);
  const act = useAct();
  const refresh = useRefresh();
  const [picked, setPicked] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  return (
    <Modal
      open
      title="添加报表"
      okText={picked.length ? `添加 ${picked.length} 张` : '添加'}
      cancelText="取消"
      width={640}
      okButtonProps={{ disabled: !picked.length }}
      onCancel={onClose}
      onOk={async () => {
        const ok = await act(async () => {
          for (const reportId of picked) {
            const type = data!.find((r) => r.id === reportId)!.query.type;
            await api('POST', `${base}/cards`, { reportId, w: type === 'event' ? 12 : 24, h: type === 'event' ? 8 : 9 });
          }
          await refresh('dashboard');
        }, '已添加');
        if (ok) onClose();
      }}
    >
      <div className="toolbar">
        <Input allowClear prefix={<SearchOutlined />} placeholder="搜索报表" aria-label="搜索报表" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Button icon={<BarChartOutlined />} onClick={() => navigate(`/p/${project.id}/analysis/event`)}>
          新建报表
        </Button>
      </div>
      <Table
        size="small"
        rowKey="id"
        loading={!data}
        dataSource={data?.filter((r) => r.name.toLowerCase().includes(search.toLowerCase()))}
        pagination={{ pageSize: 8, hideOnSinglePage: true }}
        rowSelection={{ selectedRowKeys: picked, onChange: (k) => setPicked(k as number[]) }}
        columns={[
          { title: '名称', dataIndex: 'name' },
          { title: '类型', render: (_, r) => TYPE_NAME[r.query.type], width: 100 },
          { title: '', width: 90, render: (_, r) => (existing.includes(r.id) ? <span className="muted">已在看板中</span> : null) },
        ]}
      />
    </Modal>
  );
}
