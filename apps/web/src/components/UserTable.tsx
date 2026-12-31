import type { UserListResult, UserListRow } from '@gda/shared';
import { Table } from 'antd';
import { useProject } from '../lib/api.ts';
import { int } from '../lib/format.ts';

export const PAGE = 50;

export function UserTable({ data, loading, page, onPage, onOpen }: { data?: UserListResult; loading: boolean; page: number; onPage: (p: number) => void; onOpen: (uid: string) => void }) {
  const { names } = useProject();
  const props = names.props.filter((p) => p.scope === 'user' && !p.hidden).slice(0, 6);
  return (
    <Table<UserListRow>
      size="small"
      rowKey="userId"
      loading={loading}
      dataSource={data?.rows}
      scroll={{ x: 'max-content' }}
      onRow={(r) => ({ onClick: () => onOpen(r.userId), style: { cursor: 'pointer' } })}
      pagination={{ current: page, pageSize: PAGE, total: data?.total ?? 0, onChange: onPage, showSizeChanger: false, showTotal: (n) => `共 ${int(n)} 人` }}
      columns={[
        {
          title: '用户 ID',
          dataIndex: 'userId',
          fixed: 'left',
          render: (v: string) => (
            <button type="button" className="num link" onClick={(e) => (e.stopPropagation(), onOpen(v))}>
              {v}
            </button>
          ),
        },
        { title: '账号 ID', dataIndex: 'accountId', render: (v: string) => v || <span className="muted">未登录</span> },
        { title: '访客 ID', dataIndex: 'distinctId', render: (v: string) => v || '-' },
        { title: '首次上报', dataIndex: 'firstTime', render: (v: string | null) => v?.slice(0, 19) ?? '-' },
        ...props.map((p) => ({
          title: p.displayName || p.name,
          key: p.name,
          render: (_: unknown, r: UserListRow) => {
            const v = r.props[p.name];
            return v === undefined ? <span className="muted">-</span> : typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? '是' : '否') : String(v);
          },
        })),
      ]}
    />
  );
}
