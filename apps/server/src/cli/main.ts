import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { destroyUserSessions, hashPassword, setupCode } from '../api/auth.ts';
import { config } from '../common/config.ts';
import { MetaDb } from '../common/metadb.ts';
import { createDemo } from './demo.ts';

const HELP = `用法：
  demo [--new] [--days=21] [--scale=1]   生成「方块数独」演示项目。--new 表示已有演示项目时再建一个
  setup-code                             查看初始化码（创建管理员之前有效）
  reset-password <用户名>                重置某个账号的密码
`;

const print = (s: string) => process.stdout.write(s + '\n');
const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const meta = new MetaDb(path.join(config.dataDir, 'meta.db'));

switch (cmd) {
  case 'demo': {
    const existing = meta.listProjects().find((p) => p.isDemo);
    if (existing && !args.includes('--new')) {
      print(`已有演示项目「${existing.name}」。需要再建一个时加上 --new。`);
      break;
    }
    const url = process.env.COLLECTOR_INTERNAL_URL ?? `http://127.0.0.1:${config.collector.port}`;
    const t0 = Date.now();
    print(`正在模拟玩家行为，经 SDK 上报到 ${url}`);
    const r = await createDemo(meta, { collectorUrl: url, days: Number(flag('days') ?? 21), scale: Number(flag('scale') ?? 1), progress: print }).catch((e: Error) => {
      print('生成失败：' + e.message);
      return null;
    });
    if (!r) {
      process.exitCode = 1;
      break;
    }
    print(`完成：${r.users} 个用户，${r.events} 条数据，用时 ${Math.round((Date.now() - t0) / 1000)} 秒。`);
    print(`打开管理端，进入「方块数独（演示数据）」项目查看。`);
    break;
  }
  case 'setup-code':
    print(setupCode(meta) ?? '管理员已经创建过了');
    break;
  case 'reset-password': {
    const u = meta.get<{ id: number }>('SELECT id FROM users WHERE username = ?', args[0] ?? '');
    if (!u) {
      print('用户名不存在');
      process.exitCode = 1;
      break;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const pw = await rl.question('输入新密码（至少 8 位）：');
    rl.close();
    if (pw.length < 8) {
      print('密码至少 8 位');
      process.exitCode = 1;
      break;
    }
    meta.run('UPDATE users SET password = ?, disabled = 0 WHERE id = ?', await hashPassword(pw), u.id);
    destroyUserSessions(meta, u.id);
    print('已重置，该账号需要重新登录');
    break;
  }
  default:
    print(HELP);
    process.exitCode = cmd ? 1 : 0;
}
meta.close();
// SDK 的定时器还在，直接退出
process.exit();
