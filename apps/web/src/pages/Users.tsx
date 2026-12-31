import { ArrowLeftOutlined } from '@ant-design/icons';
import type { UserListResult } from '@gda/shared';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Input } from 'antd';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { UserProfile } from '../components/UserProfile.tsx';
import { PAGE, UserTable } from '../components/UserTable.tsx';
import { api, useProject } from '../lib/api.ts';

export function Users() {
  const { project } = useProject();
  const navigate = useNavigate();
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const { data, error, isFetching } = useQuery({
    queryKey: ['app-users', project.id, keyword, page],
    queryFn: () => api<UserListResult>('GET', `/projects/${project.id}/app-users?${new URLSearchParams({ keyword, limit: String(PAGE), offset: String((page - 1) * PAGE) })}`),
    placeholderData: (p) => p,
  });
  return (
    <div className="page-body">
      <div className="board-head">
        <h1>用户</h1>
        <Input.Search
          allowClear
          enterButton="查找"
          placeholder="输入完整的账号 ID、访客 ID 或用户 ID"
          aria-label="查找用户"
          style={{ width: 400 }}
          onSearch={(v) => {
            setKeyword(v.trim());
            setPage(1);
          }}
        />
      </div>
      <section className="panel">
        {error ? <Alert type="error" showIcon title={error.message} /> : <UserTable data={data} loading={isFetching} page={page} onPage={setPage} onOpen={(uid) => navigate(`/p/${project.id}/users/${uid}`)} />}
      </section>
    </div>
  );
}

export function UserPage() {
  const { uid } = useParams();
  const { project } = useProject();
  const navigate = useNavigate();
  return (
    <div className="page-body">
      <div className="board-head">
        <h1>
          <Button type="text" aria-label="返回用户列表" icon={<ArrowLeftOutlined />} onClick={() => navigate(`/p/${project.id}/users`)} />
          用户行为序列
        </h1>
      </div>
      <section className="panel">
        <UserProfile key={uid} uid={uid!} />
      </section>
    </div>
  );
}
