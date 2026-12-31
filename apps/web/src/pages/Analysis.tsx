import { ArrowDownOutlined, ArrowUpOutlined, CopyOutlined, DeleteOutlined, DownloadOutlined, PlusOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { type AnalysisQuery, EVENT_AGG_LABEL, type EventAgg, type EventQuery, type FunnelQuery, type FunnelStep, type PropMeta, type PropRef, type Report, type ReportView, type RetentionQuery } from '@gda/shared';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Dropdown, Form, Input, InputNumber, Modal, Segmented, Select, Spin } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { DrillDrawer, type DrillTarget } from '../components/DrillDrawer.tsx';
import { EventSelect, FilterEditor, PropSelect } from '../components/pickers.tsx';
import { RangePicker } from '../components/RangePicker.tsx';
import { api, useAnalysis, useProject, useRefresh, useTree } from '../lib/api.ts';
import { downloadCsv, queryProblem, TYPE_NAME, UNIT_NAME } from '../lib/format.ts';
import { useAct } from '../lib/hooks.ts';
import { GroupPicker } from '../results/FunnelView.tsx';
import { ResultView, toCsv } from '../results/ResultView.tsx';

type Type = AnalysisQuery['type'];
const isNumber = (p: PropMeta) => p.type === 'number';
const EVENT_SCOPE: ['event'] = ['event'];

function blank(type: Type, first: string): { query: AnalysisQuery; view: ReportView } {
  const range = { start: { type: 'rel' as const, days: 6 }, end: { type: 'rel' as const, days: 0 } };
  if (type === 'funnel') return { query: { type, steps: [{ event: first }, { event: first }], range, window: { value: 1, unit: 'day' } }, view: { chart: 'funnel' } };
  if (type === 'retention')
    return { query: { type, initial: { event: first }, returning: { event: '*' }, range: { start: { type: 'rel', days: 13 }, end: { type: 'rel', days: 1 } }, days: 7, newUserOnly: true }, view: { chart: 'retention_table' } };
  return { query: { type, metrics: [{ event: first, agg: 'total' }], range, interval: 'day' }, view: { chart: 'line' } };
}

export default function Analysis() {
  const { project, names } = useProject();
  const type = useParams().type as Type;
  const [sp] = useSearchParams();
  const rid = Number(sp.get('report')) || null;
  const { data, error } = useQuery({ queryKey: ['report', project.id, rid], queryFn: () => api<Report>('GET', `/projects/${project.id}/reports/${rid}`), enabled: !!rid, staleTime: 0, gcTime: 0 });
  if (!(type in TYPE_NAME)) return <Navigate to={`/p/${project.id}/analysis/event`} replace />;
  if (error) return <div className="center page"><Alert type="error" showIcon title={error.message} /></div>;
  if (rid && !data) return <div className="center page"><Spin /></div>;
  if (data && data.query.type !== type) return <Navigate to={`/p/${project.id}/analysis/${data.query.type}?report=${data.id}`} replace />;
  const first = names.events.find((e) => !e.hidden)?.name ?? '';
  return <Editor key={`${type}:${rid ?? 'new'}`} type={type} report={data ?? null} start={data ?? blank(type, first)} />;
}

function Editor({ type, report, start }: { type: Type; report: Report | null; start: { query: AnalysisQuery; view: ReportView } }) {
  const { project, names, canEdit } = useProject();
  const navigate = useNavigate();
  const act = useAct();
  const refresh = useRefresh();
  const [query, setQuery] = useState(start.query);
  const [view, setView] = useState(start.view);
  const [saved, setSaved] = useState(JSON.stringify(start.query) + JSON.stringify(start.view));
  const [saving, setSaving] = useState<'new' | 'copy' | null>(null);
  const [drill, setDrill] = useState<DrillTarget | null>(null);
  const problem = queryProblem(query, names);

  // 条件稳定下来再查，避免每改一个字就发一次请求
  const [ready, setReady] = useState<AnalysisQuery | null>(problem ? null : query);
  useEffect(() => {
    if (problem) return;
    const t = setTimeout(() => setReady(query), 400);
    return () => clearTimeout(t);
  }, [query, problem]);
  const { data, error, isFetching, isPlaceholderData, refetch } = useAnalysis(project.id, ready);
  const settled = ready === query;
  const dirty = saved !== JSON.stringify(query) + JSON.stringify(view);

  const events = query.type === 'event' ? query.metrics.map((m) => m.event) : query.type === 'funnel' ? query.steps.map((s) => s.event) : [query.initial.event, query.returning.event];
  const title = report?.name ?? TYPE_NAME[type];

  const update = () =>
    void act(async () => {
      await api('PUT', `/projects/${project.id}/reports/${report!.id}`, { name: report!.name, description: report!.description, query, view });
      await refresh('reports', 'dashboard');
      setSaved(JSON.stringify(query) + JSON.stringify(view));
    }, '已保存');

  return (
    <div className="analysis">
      <aside className="config">
        <div className="config-body">
          {query.type === 'event' && <EventConfig q={query} set={setQuery} />}
          {query.type === 'funnel' && <FunnelConfig q={query} set={setQuery} />}
          {query.type === 'retention' && <RetentionConfig q={query} set={setQuery} />}
          <h3>全局筛选</h3>
          <FilterEditor value={query.filter} events={events} onChange={(filter) => setQuery({ ...query, filter })} />
          <Checkbox checked={!!query.newUserOnly} onChange={(e) => setQuery({ ...query, newUserOnly: e.target.checked || undefined })}>
            只看新用户
          </Checkbox>
          <p className="muted hint">
            新用户指首次上报日期等于当天的用户，按项目时区计算。
            {query.type === 'funnel' && '漏斗里要求步骤 1 发生在首次上报当天。'}
            {query.type === 'retention' && '留存里要求初始事件发生在首次上报当天。'}
          </p>
          <h3>分组</h3>
          <GroupConfig query={query} set={setQuery} events={events} />
        </div>
      </aside>
      <main className="output">
        <div className="board-head">
          <h1>
            {title}
            {report && <small>{TYPE_NAME[type]}</small>}
          </h1>
          <div className="toolbar">
            <Button icon={<ReloadOutlined />} onClick={() => void refetch()} disabled={!ready} aria-label="刷新" />
            <Button icon={<DownloadOutlined />} disabled={!data || !ready} onClick={() => downloadCsv(title, toCsv(ready!, data!, names))}>
              下载
            </Button>
            {canEdit &&
              (report ? (
                <Dropdown.Button type="primary" disabled={!dirty || !!problem} onClick={update} menu={{ items: [{ key: 'copy', icon: <CopyOutlined />, label: '另存为新报表' }], onClick: () => setSaving('copy') }}>
                  <SaveOutlined /> 保存
                </Dropdown.Button>
              ) : (
                <Button type="primary" icon={<SaveOutlined />} disabled={!!problem} onClick={() => setSaving('new')}>
                  保存报表
                </Button>
              ))}
          </div>
        </div>
        <section className="panel out-panel">
          <div className="toolbar">
            <RangePicker value={query.range} onChange={(range) => setQuery({ ...query, range })} />
            {query.type === 'event' && (
              <>
                <Select
                  aria-label="时间粒度"
                  value={query.interval}
                  onChange={(interval) => setQuery({ ...query, interval })}
                  options={[
                    { value: 'hour', label: '按小时' },
                    { value: 'day', label: '按天' },
                    { value: 'week', label: '按周' },
                    { value: 'month', label: '按月' },
                    { value: 'total', label: '合计' },
                  ]}
                />
                <Segmented<NonNullable<ReportView['chart']>>
                  value={view.chart ?? 'line'}
                  onChange={(chart) => setView({ ...view, chart })}
                  options={[
                    { value: 'line', label: '折线' },
                    { value: 'bar', label: '柱状' },
                    { value: 'pie', label: '环形' },
                    { value: 'number', label: '数字' },
                    { value: 'table', label: '表格' },
                  ]}
                />
              </>
            )}
            {query.type === 'retention' && (
              <>
                <Segmented<NonNullable<ReportView['retentionMode']>>
                  value={view.retentionMode ?? 'retained'}
                  onChange={(retentionMode) => setView({ ...view, retentionMode })}
                  options={[
                    { value: 'retained', label: '留存' },
                    { value: 'lost', label: '流失' },
                  ]}
                />
                <Segmented<NonNullable<ReportView['chart']>>
                  value={view.chart ?? 'retention_table'}
                  onChange={(chart) => setView({ ...view, chart })}
                  options={[
                    { value: 'retention_table', label: '表格' },
                    { value: 'retention_line', label: '曲线' },
                  ]}
                />
              </>
            )}
            {data && data.type !== 'event' && data.groups.length > 1 && (data.type === 'funnel' || view.chart === 'retention_line') && (
              <GroupPicker keys={data.groups.map((g) => g.key)} total={data.groupTotal} view={view} onChange={setView} />
            )}
            {data && settled && !isFetching && <span className="muted elapsed">查询用时 {data.elapsedMs} 毫秒</span>}
          </div>
          {problem ? (
            <div className="center">
              <Alert type="info" showIcon title={problem} />
            </div>
          ) : (
            ready && (
              <ResultView
                query={ready}
                view={view}
                data={data}
                error={error}
                loading={!settled || (isFetching && (isPlaceholderData || !data))}
                onRetry={() => void refetch()}
                onDrill={(selector, t) => setDrill({ query: ready, selector, title: t })}
                table
              />
            )
          )}
          {data && data.type === 'event' && data.groupTotal > 20 && <p className="muted">共 {data.groupTotal} 个分组，图上只画前 20 个，表格最多列 100 个。</p>}
        </section>
      </main>
      <DrillDrawer target={drill} onClose={() => setDrill(null)} />
      {saving && (
        <SaveModal
          copy={saving === 'copy'}
          initial={saving === 'copy' ? `${report!.name} 副本` : ''}
          query={query}
          view={view}
          onClose={() => setSaving(null)}
          onSaved={(id) => {
            setSaving(null);
            navigate(`/p/${project.id}/analysis/${type}?report=${id}`);
          }}
        />
      )}
    </div>
  );
}

function SaveModal({ copy, initial, query, view, onClose, onSaved }: { copy: boolean; initial: string; query: AnalysisQuery; view: ReportView; onClose: () => void; onSaved: (id: number) => void }) {
  const { project } = useProject();
  const { data: tree } = useTree(project.id);
  const act = useAct();
  const refresh = useRefresh();
  const [form] = Form.useForm<{ name: string; description?: string; dashboardId?: number }>();
  const [busy, setBusy] = useState(false);
  return (
    <Modal open title={copy ? '另存为新报表' : '保存报表'} okText="保存" cancelText="取消" confirmLoading={busy} onCancel={onClose} onOk={() => form.submit()} width={440}>
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        initialValues={{ name: initial }}
        onFinish={async (v) => {
          setBusy(true);
          let id = 0;
          const ok = await act(async () => {
            id = (await api<{ id: number }>('POST', `/projects/${project.id}/reports`, { name: v.name, description: v.description ?? '', query, view })).id;
            const wide = query.type !== 'event';
            if (v.dashboardId) await api('POST', `/projects/${project.id}/dashboards/${v.dashboardId}/cards`, { reportId: id, w: wide ? 24 : 12, h: wide ? 9 : 8 });
            await refresh('reports', 'dashboard');
          }, v.dashboardId ? '已保存并加入看板' : '已保存');
          setBusy(false);
          if (ok) onSaved(id);
        }}
      >
        <Form.Item name="name" label="报表名称" rules={[{ required: true, whitespace: true, message: '请输入报表名称' }]}>
          <Input autoFocus maxLength={60} />
        </Form.Item>
        <Form.Item name="description" label="说明（可选）">
          <Input.TextArea maxLength={500} autoSize={{ minRows: 2 }} />
        </Form.Item>
        <Form.Item name="dashboardId" label="同时加入看板（可选）">
          <Select allowClear placeholder="不加入" options={(tree?.dashboards ?? []).map((d) => ({ value: d.id, label: d.name }))} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function GroupConfig({ query, set, events }: { query: AnalysisQuery; set: (q: AnalysisQuery) => void; events: string[] }) {
  if (query.type !== 'event') return <PropSelect allowClear placeholder="不分组" value={query.groupBy} events={[events[0]!]} onChange={(groupBy) => set({ ...query, groupBy })} />;
  const groups = query.groupBy ?? [];
  const setGroups = (g: PropRef[]) => set({ ...query, groupBy: g.length ? g : undefined });
  return (
    <div className="stack">
      {groups.map((g, i) => (
        <PropSelect key={i} allowClear value={g} events={events} onChange={(p) => setGroups(p ? groups.map((x, j) => (j === i ? p : x)) : groups.filter((_, j) => j !== i))} />
      ))}
      {groups.length < 3 && <PropSelect key={'new' + groups.length} placeholder={groups.length ? '再加一个分组' : '不分组'} events={events} onChange={(p) => p && setGroups([...groups, p])} />}
    </div>
  );
}

function EventConfig({ q, set }: { q: EventQuery; set: (q: EventQuery) => void }) {
  const { names } = useProject();
  const update = (i: number, m: Partial<EventQuery['metrics'][number]>) => set({ ...q, metrics: q.metrics.map((x, j) => (j === i ? { ...x, ...m } : x)) });
  return (
    <>
      <h3>指标</h3>
      {q.metrics.map((m, i) => {
        const needProp = !['total', 'users', 'per_user'].includes(m.agg);
        return (
          <div key={i} className="step">
            <div className="step-head">
              <i>{String.fromCharCode(65 + i)}</i>
              <EventSelect any value={m.event} onChange={(event) => update(i, { event, prop: undefined })} style={{ flex: 1 }} />
              {q.metrics.length > 1 && <Button type="text" size="small" aria-label="删除指标" icon={<DeleteOutlined />} onClick={() => set({ ...q, metrics: q.metrics.filter((_, j) => j !== i) })} />}
            </div>
            <div className="step-row">
              <Select<EventAgg>
                aria-label="计算方式"
                value={m.agg}
                popupMatchSelectWidth={false}
                onChange={(agg) => {
                  const simple = ['total', 'users', 'per_user'].includes(agg);
                  const keep = m.prop && (agg === 'distinct' || names.find({ scope: 'event', name: m.prop })?.type === 'number');
                  update(i, { agg, prop: simple || !keep ? undefined : m.prop });
                }}
                options={[
                  { label: '事件', options: (['total', 'users', 'per_user'] as const).map((a) => ({ value: a, label: EVENT_AGG_LABEL[a] })) },
                  { label: '按属性', options: (['sum', 'avg', 'sum_per_user', 'max', 'min', 'distinct'] as const).map((a) => ({ value: a, label: EVENT_AGG_LABEL[a] })) },
                ]}
              />
              {needProp && (
                <PropSelect
                  scopes={EVENT_SCOPE}
                  accept={m.agg === 'distinct' ? undefined : isNumber}
                  events={[m.event]}
                  value={m.prop ? { scope: 'event', name: m.prop } : undefined}
                  onChange={(p) => update(i, { prop: p?.name })}
                />
              )}
            </div>
            <FilterEditor value={m.filter} events={[m.event]} onChange={(filter) => update(i, { filter })} />
          </div>
        );
      })}
      {q.metrics.length < 10 && (
        <Button size="small" type="dashed" block icon={<PlusOutlined />} onClick={() => set({ ...q, metrics: [...q.metrics, { event: q.metrics.at(-1)!.event, agg: 'users' }] })}>
          添加指标
        </Button>
      )}
    </>
  );
}

/** 复制上一步。上一步是「属性 = 数字」时自动加一，方便连续搭关卡漏斗。 */
function nextStep(prev: FunnelStep): FunnelStep {
  const s = structuredClone(prev);
  const f = s.filter?.items;
  if (f?.length === 1 && f[0]!.op === 'eq' && f[0]!.values?.length === 1 && typeof f[0]!.values[0] === 'number') f[0]!.values = [f[0]!.values[0] + 1];
  return s;
}

function FunnelConfig({ q, set }: { q: FunnelQuery; set: (q: FunnelQuery) => void }) {
  const steps = q.steps;
  const setSteps = (s: FunnelStep[]) => set({ ...q, steps: s });
  const move = (i: number, d: number) => {
    const s = [...steps];
    [s[i], s[i + d]] = [s[i + d]!, s[i]!];
    setSteps(s);
  };
  return (
    <>
      <h3>漏斗步骤</h3>
      {steps.map((s, i) => (
        <div key={i} className="step">
          <div className="step-head">
            <i>{i + 1}</i>
            <EventSelect any value={s.event} onChange={(event) => setSteps(steps.map((x, j) => (j === i ? { event } : x)))} style={{ flex: 1 }} />
            <Button type="text" size="small" aria-label="上移" disabled={i === 0} icon={<ArrowUpOutlined />} onClick={() => move(i, -1)} />
            <Button type="text" size="small" aria-label="下移" disabled={i === steps.length - 1} icon={<ArrowDownOutlined />} onClick={() => move(i, 1)} />
            <Button type="text" size="small" aria-label="删除步骤" disabled={steps.length <= 2} icon={<DeleteOutlined />} onClick={() => setSteps(steps.filter((_, j) => j !== i))} />
          </div>
          <FilterEditor value={s.filter} events={[s.event]} onChange={(filter) => setSteps(steps.map((x, j) => (j === i ? { ...x, filter } : x)))} />
        </div>
      ))}
      {steps.length < 30 && (
        <Button size="small" type="dashed" block icon={<PlusOutlined />} onClick={() => setSteps([...steps, nextStep(steps.at(-1)!)])}>
          添加步骤
        </Button>
      )}
      <h3>窗口期</h3>
      <div className="step-row">
        <InputNumber aria-label="窗口期" min={1} max={q.window.unit === 'day' ? 180 : q.window.unit === 'hour' ? 4320 : 259200} precision={0} value={q.window.value} onChange={(v) => v && set({ ...q, window: { ...q.window, value: v } })} style={{ width: 100 }} />
        <Select
          aria-label="窗口期单位"
          value={q.window.unit}
          onChange={(unit) => set({ ...q, window: { unit, value: Math.min(q.window.value, unit === 'day' ? 180 : unit === 'hour' ? 4320 : 259200) } })}
          options={(['minute', 'hour', 'day'] as const).map((u) => ({ value: u, label: UNIT_NAME[u] }))}
          style={{ width: 80 }}
        />
      </div>
      <p className="muted hint">从步骤 1 开始计时，在窗口期内依次完成后面的步骤才算转化。</p>
    </>
  );
}

function RetentionConfig({ q, set }: { q: RetentionQuery; set: (q: RetentionQuery) => void }) {
  const one = (key: 'initial' | 'returning', label: string) => (
    <>
      <h3>{label}</h3>
      <div className="step">
        <div className="step-head">
          <EventSelect any value={q[key].event} onChange={(event) => set({ ...q, [key]: { event } })} style={{ flex: 1 }} />
        </div>
        <FilterEditor value={q[key].filter} events={[q[key].event]} onChange={(filter) => set({ ...q, [key]: { ...q[key], filter } })} />
      </div>
    </>
  );
  const presets = useMemo(() => [...new Set([1, 3, 7, 14, 30, 60, 90, q.days])].sort((a, b) => a - b), [q.days]);
  return (
    <>
      {one('initial', '初始事件')}
      {one('returning', '回访事件')}
      <h3>观察天数</h3>
      <Select aria-label="观察天数" value={q.days} onChange={(days) => set({ ...q, days })} options={presets.map((d) => ({ value: d, label: `${d} 日` }))} style={{ width: 100 }} />
    </>
  );
}
