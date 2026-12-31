import { PlusOutlined } from '@ant-design/icons';
import { type Me, type Role, ROLE_LABEL, type UserAccount } from '@gda/shared';
import { useQuery } from '@tanstack/react-query';
import { Button, Form, Input, Modal, Select, Table, Tag } from 'antd';
import { useState } from 'react';
import { api, useRefresh } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { useAct } from '../lib/hooks.ts';

const ROLE_DESC: Record<Role, string> = {
  admin: '全部权限，可以管理成员和项目',
  analyst: '可以创建和修改报表、看板、显示名',
  viewer: '只能查看看板和报表、运行查询',
};
const roleOptions = (Object.keys(ROLE_LABEL) as Role[]).map((r) => ({ value: r, label: `${ROLE_LABEL[r]}：${ROLE_DESC[r]}` }));

export default function Members({ me }: { me: Me }) {
  const { data, isPending } = useQuery({ queryKey: ['members'], queryFn: () => api<UserAccount[]>('GET', '/users') });
  const act = useAct();
  const refresh = useRefresh();
  const [editing, setEditing] = useState<UserAccount | 'new' | null>(null);
  const isNew = editing === 'new';
  return (
    <div className="page-body narrow">
      <div className="board-head">
        <h1>成员</h1>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setEditing('new')}>
          添加成员
        </Button>
      </div>
      <section className="panel">
        <Table<UserAccount>
          rowKey="id"
          loading={isPending}
          dataSource={data}
          pagination={false}
          columns={[
            { title: '用户名', dataIndex: 'username' },
            { title: '名称', dataIndex: 'name' },
            { title: '角色', render: (_, u) => ROLE_LABEL[u.role] },
            { title: '状态', render: (_, u) => (u.disabled ? <Tag>已停用</Tag> : <Tag color="success">正常</Tag>) },
            { title: '创建时间', render: (_, u) => dateTime(u.createdAt) },
            {
              title: '',
              align: 'right',
              render: (_, u) => (
                <>
                  <Button type="link" size="small" onClick={() => setEditing(u)}>
                    编辑
                  </Button>
                  {u.id !== me.id && (
                    <Button type="link" size="small" danger={!u.disabled} onClick={() => void act(async () => { await api('PATCH', `/users/${u.id}`, { disabled: !u.disabled }); await refresh('members'); }, u.disabled ? '已启用' : '已停用，该账号已被退出登录')}>
                      {u.disabled ? '启用' : '停用'}
                    </Button>
                  )}
                </>
              ),
            },
          ]}
        />
      </section>
      {editing && (
        <Modal open title={isNew ? '添加成员' : `编辑 ${editing.username}`} footer={null} onCancel={() => setEditing(null)} width={460}>
          <Form
            layout="vertical"
            requiredMark={false}
            initialValues={isNew ? { role: 'analyst' } : { name: editing.name, role: editing.role }}
            onFinish={async (v: { username?: string; name: string; role: Role; password?: string }) => {
              const ok = await act(async () => {
                if (isNew) await api('POST', '/users', v);
                else await api('PATCH', `/users/${editing.id}`, { name: v.name, role: v.role, ...(v.password ? { password: v.password } : {}) });
                await refresh('members', 'status');
              }, '已保存');
              if (ok) setEditing(null);
            }}
          >
            {isNew && (
              <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }, { pattern: /^[\w.@-]{2,64}$/, message: '2–64 位字母、数字或 . _ @ -' }]}>
                <Input autoFocus autoComplete="off" />
              </Form.Item>
            )}
            <Form.Item name="name" label="名称" rules={[{ required: true, whitespace: true, message: '请输入名称' }]}>
              <Input maxLength={60} />
            </Form.Item>
            <Form.Item name="role" label="角色">
              <Select options={roleOptions} />
            </Form.Item>
            <Form.Item name="password" label={isNew ? '初始密码' : '重置密码（不改就留空）'} rules={[...(isNew ? [{ required: true, message: '请输入初始密码' }] : []), { min: 8, message: '密码至少 8 位' }]}>
              <Input.Password autoComplete="new-password" />
            </Form.Item>
            <Button type="primary" htmlType="submit" block>
              保存
            </Button>
          </Form>
        </Modal>
      )}
    </div>
  );
}
