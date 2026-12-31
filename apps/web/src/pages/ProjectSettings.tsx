import { PlusOutlined } from '@ant-design/icons';
import { type AppStatus, isValidTimezone, type Project } from '@gda/shared';
import { Alert, Button, Form, Input, Modal, Select, Tabs, Typography } from 'antd';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, useProject, useRefresh } from '../lib/api.ts';
import { useAct } from '../lib/hooks.ts';

const ZONES = (Intl.supportedValuesOf?.('timeZone') ?? ['Asia/Shanghai']).concat('UTC').filter((z, i, a) => a.indexOf(z) === i && isValidTimezone(z));
const zoneOptions = ['Asia/Shanghai', ...ZONES.filter((z) => z !== 'Asia/Shanghai')].map((z) => ({ value: z, label: z === 'Asia/Shanghai' ? '北京时间（Asia/Shanghai）' : z }));

const Code = ({ children }: { children: string }) => (
  <Typography.Paragraph copyable={{ text: children, tooltips: ['复制', '已复制'] }} className="code">
    <pre>{children}</pre>
  </Typography.Paragraph>
);

export default function ProjectSettings({ status }: { status: AppStatus }) {
  const { project, role } = useProject();
  const admin = role === 'admin';
  const act = useAct();
  const refresh = useRefresh();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const url = status.collectorUrl || `${location.protocol}//${location.hostname}:${status.collectorPort}`;

  return (
    <div className="page-body narrow">
      <div className="board-head">
        <h1>项目设置</h1>
        {admin && (
          <Button icon={<PlusOutlined />} onClick={() => setCreating(true)}>
            新建项目
          </Button>
        )}
      </div>
      {project.isDemo && <Alert type="warning" showIcon style={{ marginBottom: 16 }} title="这是演示项目，里面的数据全部由程序模拟生成，不代表真实玩家。" />}
      <section className="panel">
        <h2>基本信息</h2>
        <Form
          key={project.id + project.name + project.timezone}
          layout="vertical"
          requiredMark={false}
          disabled={!admin}
          initialValues={project}
          onFinish={(v: { name: string; timezone: string }) => void act(async () => { await api('PATCH', `/projects/${project.id}`, v); await refresh('projects', 'analysis'); }, '已保存')}
        >
          <div className="two">
            <Form.Item name="name" label="项目名称" rules={[{ required: true, whitespace: true, message: '请输入项目名称' }]}>
              <Input maxLength={60} />
            </Form.Item>
            <Form.Item name="timezone" label="时区" extra="决定按天统计时每天的起止。修改后历史数据的日期会一起重新划分。">
              <Select showSearch options={zoneOptions} />
            </Form.Item>
          </div>
          {admin && <Button type="primary" htmlType="submit">保存</Button>}
        </Form>
      </section>
      <section className="panel">
        <h2>接入上报</h2>
        <dl className="kv one access">
          <div>
            <dt>APPID</dt>
            <dd>
              <Typography.Text copyable code>{project.appId}</Typography.Text>
            </dd>
          </div>
          <div>
            <dt>上报地址</dt>
            <dd>
              <Typography.Text copyable code>{url}</Typography.Text>
            </dd>
          </div>
        </dl>
        {location.protocol === 'https:' && url.startsWith('http:') && <Alert type="warning" showIcon title="当前页面是 HTTPS，网页游戏无法向 HTTP 地址上报。请给上报接口配置 HTTPS 域名，并设置 PUBLIC_COLLECTOR_URL。" />}
        <Tabs
          items={[
            {
              key: 'compat',
              label: '已接入兼容 SDK 的游戏',
              children: (
                <>
                  <p>
                    上报接口兼容 <code>/sync_js</code>、<code>/sync_xcx</code>、<code>/sync</code>、<code>/sync_server</code>、<code>/sync_data</code>、<code>/sync_json</code> 这几种公开格式。已经接好 SDK 的游戏不用改埋点代码，只要改两处：
                  </p>
                  <ol>
                    <li>把 SDK 初始化里的 APPID 换成上面的 APPID；</li>
                    <li>
                      把上报地址（<code>serverUrl</code> 或 <code>server_url</code>）的域名换成上面的地址，原来带路径的保留路径，例如网页端用 <code>{url}/sync_js</code>。
                    </li>
                  </ol>
                </>
              ),
            },
            {
              key: 'web',
              label: '网页',
              children: (
                <>
                  <p>
                    下载 <a href="/sdk/gda-sdk.min.js" download>gda-sdk.min.js</a> 放到自己的站点，在页面里引入：
                  </p>
                  <Code>{`<script src="gda-sdk.min.js"></script>
<script>
  var analytics = GDA.createAnalytics({
    appId: '${project.appId}',
    serverUrl: '${url}',
    autoTrack: true
  });
  analytics.track('enter_level', { level: 1 });
</script>`}</Code>
                </>
              ),
            },
            {
              key: 'mini',
              label: '小游戏和 Cocos Creator',
              children: (
                <>
                  <p>
                    下载 <a href="/sdk/gda-sdk.mjs" download>gda-sdk.mjs</a>（Cocos Creator 3.x、TypeScript 项目）或 <a href="/sdk/gda-sdk.cjs" download="gda-sdk.js">gda-sdk.js</a>（用 require 的小游戏项目），放进工程。运行环境会自动识别。
                  </p>
                  <Code>{`import { createAnalytics } from './gda-sdk.mjs';

export const analytics = createAnalytics({
  appId: '${project.appId}',
  serverUrl: '${url}',
  autoTrack: true,
});

analytics.login('玩家账号 ID');                 // 登录后调用，之前的游客行为会归到这个账号
analytics.userSetOnce({ first_channel: 'ad' });
analytics.track('enter_level', { level: 1 });
analytics.track('level_complete', { level: 1, duration: 35.2 });`}</Code>
                  <p className="muted">微信、抖音小游戏要求 HTTPS 域名，并且要在小游戏后台把上报域名加入 request 合法域名。</p>
                </>
              ),
            },
            {
              key: 'server',
              label: '服务端或直接调用',
              children: (
                <Code>{`curl -X POST '${url}/sync_server' \\
  -H 'appid: ${project.appId}' -H 'compress: none' \\
  -d '[{
    "#type": "track",
    "#event_name": "pay_success",
    "#time": "2026-01-01 12:00:00.000",
    "#account_id": "player_1",
    "#uuid": "每条数据唯一，重试时保持不变",
    "properties": { "amount": 6 }
  }]'`}</Code>
              ),
            },
          ]}
        />
      </section>
      <Modal open={creating} title="新建项目" footer={null} onCancel={() => setCreating(false)} destroyOnHidden width={420}>
        <Form
          layout="vertical"
          requiredMark={false}
          initialValues={{ timezone: 'Asia/Shanghai' }}
          onFinish={(v: { name: string; timezone: string }) =>
            void act(async () => {
              const p = await api<Project>('POST', '/projects', v);
              await refresh('projects');
              setCreating(false);
              navigate(`/p/${p.id}/settings`);
            }, '项目已创建')
          }
        >
          <Form.Item name="name" label="项目名称" rules={[{ required: true, whitespace: true, message: '请输入项目名称' }]}>
            <Input autoFocus maxLength={60} />
          </Form.Item>
          <Form.Item name="timezone" label="时区">
            <Select showSearch options={zoneOptions} />
          </Form.Item>
          <Button type="primary" htmlType="submit" block>
            创建
          </Button>
        </Form>
      </Modal>
    </div>
  );
}
