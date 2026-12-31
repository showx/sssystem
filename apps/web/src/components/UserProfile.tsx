import { DownOutlined, RightOutlined } from '@ant-design/icons';
import type { AppUserDetail, AppUserEvent } from '@gda/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Alert, Button, Empty, Segmented, Select, Spin } from 'antd';
import { useState } from 'react';
import { api, useProject } from '../lib/api.ts';
import { int } from '../lib/format.ts';

const show = (v: unknown) => (typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? '是' : '否') : String(v));

function EventRow({ e }: { e: AppUserEvent }) {
  const { names } = useProject();
  const [open, setOpen] = useState(false);
  // 自定义属性更有用，排在预置属性前面
  const props = Object.entries(e.props).sort(([a], [b]) => Number(a.startsWith('#')) - Number(b.startsWith('#')));
  return (
    <li>
      <button type="button" className="seq-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <DownOutlined /> : <RightOutlined />}
        <time>{e.time.slice(11, 19)}</time>
        <b>{names.event(e.event)}</b>
        {!open && (
          <span className="seq-brief">
            {props
              .filter(([k]) => !k.startsWith('#'))
              .slice(0, 4)
              .map(([k, v]) => `${names.prop({ scope: 'event', name: k })}：${show(v)}`)
              .join('　')}
          </span>
        )}
      </button>
      {open && (
        <dl className="kv">
          <div>
            <dt>事件名</dt>
            <dd>{e.event}</dd>
          </div>
          {props.map(([k, v]) => (
            <div key={k}>
              <dt title={k}>{names.prop({ scope: 'event', name: k })}</dt>
              <dd>{show(v)}</dd>
            </div>
          ))}
          <div>
            <dt>账号 ID</dt>
            <dd>{e.accountId || '-'}</dd>
          </div>
          <div>
            <dt>访客 ID</dt>
            <dd>{e.distinctId || '-'}</dd>
          </div>
          <div>
            <dt>入库时间</dt>
            <dd>{e.serverTime}</dd>
          </div>
        </dl>
      )}
    </li>
  );
}

/** 单个用户：属性、活跃日期和行为序列。用户详情页和报表下钻共用。 */
export function UserProfile({ uid }: { uid: string }) {
  const { project, names } = useProject();
  const base = `/projects/${project.id}/app-users/${uid}`;
  const [date, setDate] = useState<string | undefined>();
  const [events, setEvents] = useState<string[]>([]);
  const [order, setOrder] = useState<'asc' | 'desc'>('desc');
  const user = useQuery({ queryKey: ['app-user', project.id, uid], queryFn: () => api<AppUserDetail>('GET', base) });
  const seq = useInfiniteQuery({
    queryKey: ['app-user-events', project.id, uid, date, events, order],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api<{ rows: AppUserEvent[]; hasMore: boolean }>('GET', `${base}/events?${new URLSearchParams({ order, limit: '100', offset: String(pageParam), ...(date ? { date } : {}), ...(events.length ? { events: events.join(',') } : {}) })}`),
    getNextPageParam: (last, all) => (last.hasMore ? all.length * 100 : undefined),
  });
  if (user.error) return <Alert type="error" showIcon title={user.error.message} />;
  if (!user.data) return <div className="center"><Spin /></div>;
  const u = user.data;
  const rows = seq.data?.pages.flatMap((p) => p.rows) ?? [];
  const byDay = Map.groupBy(rows, (r) => r.time.slice(0, 10));
  const max = Math.max(1, ...u.days.map((d) => d.count));
  return (
    <div className="profile">
      <aside>
        <h3>{u.accountId || u.distinctId}</h3>
        <dl className="kv one">
          {(
            [
              ['用户 ID', u.userId],
              ['账号 ID', u.accountId || '-'],
              ['访客 ID', u.distinctId || '-'],
              ['首次上报', u.firstTime?.slice(0, 19) ?? '-'],
              ['最近上报', u.lastTime?.slice(0, 19) ?? '-'],
              ['事件总数', int(u.eventCount)],
            ] as const
          ).map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <h4>用户属性</h4>
        {Object.keys(u.props).length ? (
          <dl className="kv one">
            {Object.entries(u.props).map(([k, v]) => (
              <div key={k}>
                <dt title={k}>{names.prop({ scope: 'user', name: k })}</dt>
                <dd>{show(v)}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="muted">还没有上报过用户属性</p>
        )}
      </aside>
      <section>
        <div className="days" aria-label="每日事件数">
          {u.days.map((d) => (
            <button type="button" key={d.date} className={date === d.date ? 'on' : ''} title={`${d.date}：${d.count} 条`} onClick={() => setDate(date === d.date ? undefined : d.date)}>
              <i style={{ height: `${Math.max(8, (d.count / max) * 100)}%` }} />
              <span>{d.date.slice(5)}</span>
            </button>
          ))}
        </div>
        <div className="toolbar">
          <Segmented
            size="small"
            value={order}
            onChange={setOrder}
            options={[
              { value: 'desc', label: '从新到旧' },
              { value: 'asc', label: '从旧到新' },
            ]}
          />
          <Select
            size="small"
            mode="multiple"
            allowClear
            aria-label="按事件过滤"
            placeholder="全部事件"
            value={events}
            onChange={setEvents}
            maxTagCount={2}
            options={names.events.map((e) => ({ value: e.name, label: e.displayName || e.name }))}
            style={{ minWidth: 180 }}
          />
          {date && (
            <Button size="small" type="link" onClick={() => setDate(undefined)}>
              只看 {date}，点此看全部
            </Button>
          )}
        </div>
        {seq.error && <Alert type="error" showIcon title={seq.error.message} />}
        {seq.isPending ? (
          <div className="center"><Spin /></div>
        ) : rows.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的事件" />
        ) : (
          [...byDay].map(([d, list]) => (
            <div key={d}>
              <h4 className="seq-day">{d}</h4>
              <ol className="seq">
                {list.map((e, i) => (
                  <EventRow key={e.uuid || e.time + i} e={e} />
                ))}
              </ol>
            </div>
          ))
        )}
        {seq.hasNextPage && (
          <Button block loading={seq.isFetchingNextPage} onClick={() => void seq.fetchNextPage()}>
            加载更多
          </Button>
        )}
      </section>
    </div>
  );
}
