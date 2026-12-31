import { Alert, Button, Form, Input } from 'antd';
import { useState } from 'react';
import { api, queryClient } from '../lib/api.ts';

const passwordRules = [{ required: true, message: '请输入密码' }, { min: 8, message: '密码至少 8 位' }];
export const confirmRule = (field: string) => ({
  dependencies: [field],
  rules: [
    { required: true, message: '请再输入一次密码' },
    ({ getFieldValue }: { getFieldValue: (n: string) => unknown }) => ({
      validator: (_: unknown, v: unknown) => (!v || v === getFieldValue(field) ? Promise.resolve() : Promise.reject(new Error('两次输入的密码不一致'))),
    }),
  ],
});

function Shell({ appName, title, sub, children }: { appName: string; title: string; sub?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="auth">
      <div className="auth-card">
        <div className="brand big">
          <img src="/icon.svg" alt="" />
          {appName}
        </div>
        <h1>{title}</h1>
        {sub && <p className="muted">{sub}</p>}
        {children}
      </div>
    </div>
  );
}

function useSubmit(url: string) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (v: object) => {
    setBusy(true);
    setError('');
    try {
      await api('POST', url, v);
      await queryClient.resetQueries();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, submit };
}

export function Login({ appName }: { appName: string }) {
  const { error, busy, submit } = useSubmit('/login');
  return (
    <Shell appName={appName} title="登录">
      <Form layout="vertical" onFinish={(v) => void submit(v)} requiredMark={false}>
        <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }]}>
          <Input autoFocus autoComplete="username" size="large" />
        </Form.Item>
        <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
          <Input.Password autoComplete="current-password" size="large" />
        </Form.Item>
        {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
        <Button type="primary" htmlType="submit" size="large" block loading={busy}>
          登录
        </Button>
      </Form>
    </Shell>
  );
}

export function Setup({ appName }: { appName: string }) {
  const { error, busy, submit } = useSubmit('/setup');
  return (
    <Shell
      appName={appName}
      title="创建管理员"
      sub={
        <>
          第一次使用需要先创建管理员。初始化码在管理端的启动日志里，运行 <code>docker compose logs web</code> 可以看到。
        </>
      }
    >
      <Form layout="vertical" onFinish={({ confirm: _, ...v }) => void submit(v)} requiredMark={false} initialValues={{ username: 'admin', name: '管理员' }}>
        <Form.Item name="code" label="初始化码" rules={[{ required: true, message: '请输入初始化码' }]}>
          <Input autoFocus autoComplete="off" size="large" />
        </Form.Item>
        <div className="two">
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }]}>
            <Input autoComplete="username" size="large" />
          </Form.Item>
          <Form.Item name="name" label="显示名称" rules={[{ required: true, message: '请输入显示名称' }]}>
            <Input size="large" />
          </Form.Item>
        </div>
        <Form.Item name="password" label="密码" rules={passwordRules}>
          <Input.Password autoComplete="new-password" size="large" />
        </Form.Item>
        <Form.Item name="confirm" label="确认密码" {...confirmRule('password')}>
          <Input.Password autoComplete="new-password" size="large" />
        </Form.Item>
        {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
        <Button type="primary" htmlType="submit" size="large" block loading={busy}>
          创建并登录
        </Button>
      </Form>
    </Shell>
  );
}
