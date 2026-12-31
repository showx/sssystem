import { DownloadOutlined } from '@ant-design/icons';
import type { AnalysisQuery, DrillSelector, UserListResult } from '@gda/shared';
import { useQuery } from '@tanstack/react-query';
import { Alert, App, Button, Drawer } from 'antd';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, useProject } from '../lib/api.ts';
import { downloadCsv, int } from '../lib/format.ts';
import { UserProfile } from './UserProfile.tsx';
import { PAGE, UserTable } from './UserTable.tsx';

export interface DrillTarget {
  query: AnalysisQuery;
  selector: DrillSelector;
  title: string;
}

const EXPORT_MAX = 10_000;

/** 报表数字 → 用户列表 → 单个用户的行为序列 */
export function DrillDrawer({ target, onClose }: { target: DrillTarget | null; onClose: () => void }) {
  return (
    <Drawer open={!!target} onClose={onClose} size={Math.min(1040, window.innerWidth - 40)} title={target?.title} destroyOnHidden>
      {target && <DrillUsers target={target} />}
    </Drawer>
  );
}

function DrillUsers({ target }: { target: DrillTarget }) {
  const { project, names } = useProject();
  const { message } = App.useApp();
  const [page, setPage] = useState(1);
  const [uid, setUid] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const url = `/projects/${project.id}/query/users`;
  const load = (limit: number, offset: number) => api<UserListResult>('POST', url, { query: target.query, selector: target.selector, limit, offset });
  const { data, error, isFetching } = useQuery({
    queryKey: ['drill', project.id, target.query, target.selector, page],
    queryFn: () => load(PAGE, (page - 1) * PAGE),
    placeholderData: (p) => p,
  });
  const exportAll = async () => {
    setExporting(true);
    try {
      const rows: UserListResult['rows'] = [];
      for (let o = 0; o < Math.min(EXPORT_MAX, data!.total); o += 1000) rows.push(...(await load(1000, o)).rows);
      const props = names.props.filter((p) => p.scope === 'user');
      downloadCsv(target.title, [
        ['用户ID', '账号ID', '访客ID', '首次上报', ...props.map((p) => p.displayName || p.name)],
        ...rows.map((r) => [r.userId, r.accountId, r.distinctId, r.firstTime, ...props.map((p) => (r.props[p.name] === undefined ? '' : typeof r.props[p.name] === 'string' ? (r.props[p.name] as string) : JSON.stringify(r.props[p.name])))]),
      ]);
      if (data!.total > EXPORT_MAX) message.info(`只导出了前 ${int(EXPORT_MAX)} 人`);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setExporting(false);
    }
  };
  if (error) return <Alert type="error" showIcon title={error.message} />;
  return (
    <>
      <div className="toolbar">
        <span className="muted">点击一行查看该用户的行为序列</span>
        <Button size="small" icon={<DownloadOutlined />} loading={exporting} disabled={!data?.total} onClick={() => void exportAll()} style={{ marginLeft: 'auto' }}>
          导出 CSV
        </Button>
      </div>
      <UserTable data={data} loading={isFetching} page={page} onPage={setPage} onOpen={setUid} />
      <Drawer
        open={!!uid}
        onClose={() => setUid(null)}
        size={Math.min(960, window.innerWidth - 60)}
        title="用户行为序列"
        destroyOnHidden
        extra={
          uid && (
            <Link to={`/p/${project.id}/users/${uid}`} target="_blank">
              在新页面打开
            </Link>
          )
        }
      >
        {uid && <UserProfile uid={uid} />}
      </Drawer>
    </>
  );
}
