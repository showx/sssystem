import { INGEST_STATUS_LABEL, type IngestLogRow, type IngestStatus, type IngestSummary } from '@gda/shared';
import { useQuery } from '@tanstack/react-query';
import { Alert, Empty, Input, Select, Switch, Table, Tag } from 'antd';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AXIS, Chart, LEGEND, TOOLTIP } from '../components/Chart.tsx';
import { api, useProject } from '../lib/api.ts';
import { bytes, int } from '../lib/format.ts';

const STATUS: IngestStatus[] = ['ok', 'warning', 'error', 'duplicate'];
const COLOR: Record<IngestStatus, string> = { ok: '#2ec4a6', warning: '#f7b500', error: '#f0506e', duplicate: '#9aa3b5' };
const TAG: Record<IngestStatus, string> = { ok: 'success', warning: 'warning', error: 'error', duplicate: 'default' };
const TYPE: Record<string, string> = {
  track: '事件',
  track_update: '更新事件',
  track_overwrite: '覆盖事件',
  user_set: '设置用户属性',
  user_setOnce: '首次设置用户属性',
  user_add: '累加用户属性',
  user_unset: '清空用户属性',
  user_append: '追加用户属性',
  user_uniq_append: '去重追加用户属性',
  user_del: '删除用户',
};

export default function Ingest({ errorsOnly = false }: { errorsOnly?: boolean }) {
  // 两个入口共用一个组件，用 key 隔离筛选状态
  return <IngestView key={String(errorsOnly)} errorsOnly={errorsOnly} />;
}

function IngestView({ errorsOnly }: { errorsOnly: boolean }) {
  const { project, names } = useProject();
  const [auto, setAuto] = useState(!errorsOnly);
  const [status, setStatus] = useState<IngestStatus[]>(errorsOnly ? ['error', 'warning'] : []);
  const [keyword, setKeyword] = useState('');
  const refetchInterval = auto ? 3000 : false;
  const summary = useQuery({ queryKey: ['ingest-summary', project.id], queryFn: () => api<IngestSummary>('GET', `/projects/${project.id}/ingest/summary`), refetchInterval });
  const latest = useQuery({
    queryKey: ['ingest-latest', project.id, status, keyword],
    queryFn: () => api<IngestLogRow[]>('GET', `/projects/${project.id}/ingest/latest?${new URLSearchParams({ status: status.join(','), keyword, limit: '100' })}`),
    refetchInterval,
    placeholderData: (p) => p,
  });
  const s = summary.data;

  const option = useMemo(() => {
    const byKey = new Map(s?.minutes.map((m) => [m.minute + m.status, m.count]));
    const minutes = [...new Set(s?.minutes.map((m) => m.minute))].sort();
    return {
      grid: { left: 8, right: 8, top: 12, bottom: 30, containLabel: true },
      legend: LEGEND,
      tooltip: { ...TOOLTIP, trigger: 'axis' },
      xAxis: { type: 'category', data: minutes.map((m) => m.slice(11)), ...AXIS },
      yAxis: { type: 'value', minInterval: 1, ...AXIS, axisLine: { show: false } },
      series: STATUS.map((x) => ({ name: INGEST_STATUS_LABEL[x], type: 'bar', stack: 'a', barMaxWidth: 18, itemStyle: { color: COLOR[x] }, data: minutes.map((m) => byKey.get(m + x) ?? 0) })),
    };
  }, [s]);

  const c = s?.collector;
  return (
    <div className="page-body">
      <div className="board-head">
        <h1>{errorsOnly ? '异常数据' : '实时入库'}</h1>
        <label className="muted">
          自动刷新 <Switch size="small" checked={auto} onChange={setAuto} aria-label="自动刷新" />
        </label>
      </div>
      {summary.error && <Alert type="error" showIcon title={summary.error.message} style={{ marginBottom: 16 }} />}
      {s && (!c || !c.ok) && <Alert type="warning" showIcon style={{ marginBottom: 16 }} title="上报接收服务没有在运行，或者还没启动完成" />}
      {c?.ok && !c.clickhouseOk && <Alert type="warning" showIcon style={{ marginBottom: 16 }} title="ClickHouse 暂时不可用。上报仍在正常接收，数据保存在本地队列，恢复后自动入库。" description={c.lastError || undefined} />}
      <div className="stats">
        {STATUS.map((x) => (
          <div key={x} className="panel stat">
            <span>今日{INGEST_STATUS_LABEL[x]}</span>
            <b style={{ color: x === 'error' && s?.today.error ? COLOR.error : undefined }}>{s ? int(s.today[x]) : '-'}</b>
          </div>
        ))}
        <div className="panel stat">
          <span>等待入库</span>
          <b>{c ? (c.backlogBytes ? bytes(c.backlogBytes) : '无积压') : '-'}</b>
        </div>
      </div>
      {errorsOnly ? (
        <section className="panel">
          <h2>今日原因分布</h2>
          {s?.reasons.length ? (
            <ul className="reasons">
              {s.reasons.map((r) => (
                <li key={r.status + r.reason}>
                  <Tag color={TAG[r.status]}>{INGEST_STATUS_LABEL[r.status]}</Tag>
                  <span>{r.reason}</span>
                  <b>{int(r.count)}</b>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">今天没有异常数据</p>
          )}
        </section>
      ) : (
        <section className="panel">
          <h2>最近 60 分钟</h2>
          <div style={{ height: 200 }}>{s?.minutes.length ? <Chart option={option} label="最近 60 分钟入库条数" /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="最近 60 分钟没有收到数据" />}</div>
        </section>
      )}
      <section className="panel">
        <div className="toolbar">
          <h2>{errorsOnly ? '异常明细' : '最新数据'}</h2>
          <Select
            mode="multiple"
            allowClear
            aria-label="入库状态"
            placeholder="全部状态"
            value={status}
            onChange={setStatus}
            options={(errorsOnly ? (['error', 'warning'] as const) : STATUS).map((x) => ({ value: x, label: INGEST_STATUS_LABEL[x] }))}
            style={{ minWidth: 200 }}
          />
          <Input.Search allowClear placeholder="事件名、账号 ID、访客 ID 或原因" aria-label="搜索入库数据" onSearch={(v) => setKeyword(v.trim())} style={{ width: 280 }} />
          <span className="muted" style={{ marginLeft: 'auto' }}>
            时间为 {project.timezone}，点击一行看原始数据
          </span>
        </div>
        {latest.error && <Alert type="error" showIcon title={latest.error.message} />}
        <Table<IngestLogRow>
          size="small"
          rowKey="seq"
          loading={latest.isPending}
          dataSource={latest.data}
          pagination={false}
          scroll={{ x: 'max-content' }}
          expandable={{
            expandRowByClick: true,
            expandedRowRender: (r) => {
              let text = r.raw;
              try {
                text = JSON.stringify(JSON.parse(r.raw), null, 2);
              } catch {
                // 超长原文会被截断，不是完整 JSON，原样显示
              }
              return <pre className="raw">{text}</pre>;
            },
          }}
          columns={[
            { title: '接收时间', dataIndex: 'serverTime' },
            { title: '状态', render: (_, r) => <Tag color={TAG[r.status]}>{INGEST_STATUS_LABEL[r.status]}</Tag> },
            { title: '类型', render: (_, r) => TYPE[r.dataType] ?? (r.dataType || '-') },
            { title: '事件', render: (_, r) => (r.eventName ? names.event(r.eventName) : '-') },
            { title: '用户', render: (_, r) => (r.userId !== '0' ? <Link to={`/p/${project.id}/users/${r.userId}`} onClick={(e) => e.stopPropagation()}>{r.accountId || r.distinctId}</Link> : r.accountId || r.distinctId || '-') },
            { title: '来源接口', render: (_, r) => <code>/{r.source}</code> },
            { title: 'IP', dataIndex: 'ip' },
            { title: '原因', dataIndex: 'reason', render: (v: string) => <span className="reason">{v || '-'}</span> },
          ]}
        />
        <p className="muted">这里显示最近 100 条。正常数据的明细抽样保留 3 天，异常数据保留 30 天；上面的条数统计是全量的。</p>
      </section>
    </div>
  );
}
