import { BarChartOutlined, DatabaseOutlined, DownOutlined, FundOutlined, LogoutOutlined, SettingOutlined, TeamOutlined, UserOutlined } from '@ant-design/icons';
import { type AppStatus, type Me, type Project, ROLE_LABEL } from '@gda/shared';
import { useQuery } from '@tanstack/react-query';
import { Alert, Avatar, Button, Dropdown, Empty, Form, Input, Modal, Select, Spin, Tag } from 'antd';
import { lazy, Suspense, useMemo, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { api, ProjectContext, queryClient, useDict, useStatus } from './lib/api.ts';
import { useAct } from './lib/hooks.ts';
import { confirmRule, Login, Setup } from './pages/Auth.tsx';

const Dashboards = lazy(() => import('./pages/Dashboards.tsx'));
const Analysis = lazy(() => import('./pages/Analysis.tsx'));
const Reports = lazy(() => import('./pages/Reports.tsx'));
const Users = lazy(() => import('./pages/Users.tsx').then((m) => ({ default: m.Users })));
const UserPage = lazy(() => import('./pages/Users.tsx').then((m) => ({ default: m.UserPage })));
const Ingest = lazy(() => import('./pages/Ingest.tsx'));
const Dict = lazy(() => import('./pages/Dict.tsx'));
const ProjectSettings = lazy(() => import('./pages/ProjectSettings.tsx'));
const Members = lazy(() => import('./pages/Members.tsx'));

const Loading = () => (
  <div className="center page">
    <Spin />
  </div>
);

export function Root() {
  const { data, error, refetch } = useStatus();
  if (error && !data)
    return (
      <div className="center page">
        <Alert type="error" showIcon title={error.message} action={<Button size="small" onClick={() => void refetch()}>重试</Button>} />
      </div>
    );
  if (!data) return <Loading />;
  if (document.title !== data.appName) document.title = data.appName;
  if (data.needSetup) return <Setup appName={data.appName} />;
  if (!data.user) return <Login appName={data.appName} />;
  return <Shell status={data} me={data.user} />;
}

const LAST = 'gda:last-project';

function Shell({ status, me }: { status: AppStatus; me: Me }) {
  const { data: projects, error } = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('GET', '/projects') });
  if (error) return <div className="center page"><Alert type="error" showIcon title={error.message} /></div>;
  if (!projects) return <Loading />;
  const last = Number(localStorage.getItem(LAST));
  const home = projects.find((p) => p.id === last) ?? projects[0];
  return (
    <Suspense fallback={<Loading />}>
      <Routes>
        {home ? <Route path="/p/:pid/*" element={<InProject projects={projects} status={status} me={me} />} /> : <Route path="/new" element={<NoProject status={status} me={me} />} />}
        <Route path="*" element={<Navigate to={home ? `/p/${home.id}/dashboards` : '/new'} replace />} />
      </Routes>
    </Suspense>
  );
}

function NoProject({ status, me }: { status: AppStatus; me: Me }) {
  const act = useAct();
  const navigate = useNavigate();
  return (
    <>
      <header className="top">
        <div className="brand">
          <img src="/icon.svg" alt="" />
          {status.appName}
        </div>
        <Account me={me} />
      </header>
      <div className="center page">
        {me.role === 'admin' ? (
          <div className="panel" style={{ width: 420 }}>
            <h2>创建第一个项目</h2>
            <p className="muted">一个项目对应一款游戏，创建后会得到 APPID，用于接入上报。</p>
            <Form
              layout="vertical"
              requiredMark={false}
              onFinish={(v: { name: string }) =>
                void act(async () => {
                  const p = await api<Project>('POST', '/projects', v);
                  await queryClient.invalidateQueries({ queryKey: ['projects'] });
                  navigate(`/p/${p.id}/settings`);
                })
              }
            >
              <Form.Item name="name" label="项目名称" rules={[{ required: true, whitespace: true, message: '请输入项目名称' }]}>
                <Input autoFocus maxLength={60} placeholder="例如：方块数独" />
              </Form.Item>
              <Button type="primary" htmlType="submit" block>
                创建
              </Button>
            </Form>
          </div>
        ) : (
          <Empty description="还没有项目，请联系管理员创建" />
        )}
      </div>
    </>
  );
}

function InProject({ projects, status, me }: { projects: Project[]; status: AppStatus; me: Me }) {
  const pid = Number(useParams().pid);
  const project = projects.find((p) => p.id === pid);
  const { names, loading } = useDict(pid);
  const ctx = useMemo(() => project && { project, projects, role: me.role, canEdit: me.role !== 'viewer', names }, [project, projects, me, names]);
  if (!project || !ctx) return <Navigate to="/" replace />;
  if (Number(localStorage.getItem(LAST)) !== pid) localStorage.setItem(LAST, String(pid));
  return (
    <ProjectContext value={ctx}>
      <Header status={status} me={me} project={project} projects={projects} />
      {loading ? (
        <Loading />
      ) : (
        <Suspense fallback={<Loading />}>
          {/* 切换项目时整体重建，避免沿用上一个项目的页面状态 */}
          <Routes key={pid}>
            <Route path="dashboards/:did?" element={<Dashboards />} />
            <Route path="analysis/:type" element={<Analysis />} />
            <Route path="reports" element={<Reports />} />
            <Route path="users" element={<Users />} />
            <Route path="users/:uid" element={<UserPage />} />
            <Route path="data/ingest" element={<Ingest />} />
            <Route path="data/errors" element={<Ingest errorsOnly />} />
            <Route path="data/dict" element={<Dict />} />
            <Route path="settings" element={<ProjectSettings status={status} />} />
            <Route path="members" element={me.role === 'admin' ? <Members me={me} /> : <Navigate to="../dashboards" replace />} />
            <Route path="*" element={<Navigate to="dashboards" replace />} />
          </Routes>
        </Suspense>
      )}
    </ProjectContext>
  );
}

function Header({ status, me, project, projects }: { status: AppStatus; me: Me; project: Project; projects: Project[] }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const base = `/p/${project.id}`;
  const menu = (text: string, icon: React.ReactNode, prefix: string[], items: [string, string][]) => (
    <Dropdown menu={{ items: items.map(([path, label]) => ({ key: path, label })), selectedKeys: [pathname.slice(base.length + 1)], onClick: (e) => navigate(`${base}/${e.key}`) }}>
      <button type="button" className={`nav${prefix.some((p) => pathname.startsWith(`${base}/${p}`)) ? ' active' : ''}`}>
        {icon}
        {text}
        <DownOutlined className="caret" />
      </button>
    </Dropdown>
  );
  const link = (to: string, text: string, icon: React.ReactNode) => (
    <NavLink to={`${base}/${to}`} className={({ isActive }) => `nav${isActive ? ' active' : ''}`}>
      {icon}
      {text}
    </NavLink>
  );
  return (
    <header className="top">
      <div className="brand">
        <img src="/icon.svg" alt="" />
        <span>{status.appName}</span>
      </div>
      <nav aria-label="主导航">
        {link('dashboards', '看板', <FundOutlined />)}
        {menu('分析', <BarChartOutlined />, ['analysis', 'reports'], [
          ['analysis/event', '事件分析'],
          ['analysis/funnel', '漏斗分析'],
          ['analysis/retention', '留存分析'],
          ['reports', '已存报表'],
        ])}
        {link('users', '用户', <UserOutlined />)}
        {menu('数据', <DatabaseOutlined />, ['data'], [
          ['data/ingest', '实时入库'],
          ['data/errors', '异常数据'],
          ['data/dict', '事件和属性'],
        ])}
        {link('settings', '项目设置', <SettingOutlined />)}
        {me.role === 'admin' && link('members', '成员', <TeamOutlined />)}
      </nav>
      <div className="top-right">
        {project.isDemo && <Tag color="orange">演示数据</Tag>}
        <Select
          aria-label="切换项目"
          value={project.id}
          onChange={(id) => navigate(`/p/${id}/dashboards`)}
          options={projects.map((p) => ({ value: p.id, label: p.name }))}
          variant="filled"
          popupMatchSelectWidth={false}
          style={{ minWidth: 150, maxWidth: 240 }}
        />
        <Account me={me} />
      </div>
    </header>
  );
}

function Account({ me }: { me: Me }) {
  const act = useAct();
  const [changing, setChanging] = useState(false);
  const [form] = Form.useForm();
  return (
    <>
      <Dropdown
        menu={{
          items: [
            { key: 'who', disabled: true, label: `${me.username} · ${ROLE_LABEL[me.role]}` },
            { type: 'divider' },
            { key: 'password', icon: <SettingOutlined />, label: '修改密码' },
            { key: 'logout', icon: <LogoutOutlined />, label: '退出登录' },
          ],
          onClick: ({ key }) => {
            if (key === 'password') setChanging(true);
            else if (key === 'logout') void act(() => api('POST', '/logout')).then(() => queryClient.resetQueries());
          },
        }}
      >
        <button type="button" className="account">
          <Avatar size={26} style={{ background: '#7c6cf2' }}>
            {me.name.slice(0, 1)}
          </Avatar>
          <span>{me.name}</span>
        </button>
      </Dropdown>
      <Modal
        open={changing}
        title="修改密码"
        onCancel={() => setChanging(false)}
        onOk={() => form.submit()}
        okText="保存"
        cancelText="取消"
        destroyOnHidden
        width={400}
      >
        <Form
          form={form}
          layout="vertical"
          preserve={false}
          requiredMark={false}
          onFinish={(v: { current: string; password: string }) =>
            void act(() => api('POST', '/me/password', { current: v.current, password: v.password }), '密码已修改，其他设备需要重新登录').then((ok) => ok && setChanging(false))
          }
        >
          <Form.Item name="current" label="当前密码" rules={[{ required: true, message: '请输入当前密码' }]}>
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          <Form.Item name="password" label="新密码" rules={[{ required: true, message: '请输入新密码' }, { min: 8, message: '密码至少 8 位' }]}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="confirm" label="确认新密码" {...confirmRule('password')}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
