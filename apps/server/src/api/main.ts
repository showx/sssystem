import path from 'node:path';
import { ClickHouse } from '../common/clickhouse.ts';
import { config } from '../common/config.ts';
import { log } from '../common/log.ts';
import { MetaDb } from '../common/metadb.ts';
import { createApi } from './app.ts';
import { setupCode } from './auth.ts';

const meta = new MetaDb(path.join(config.dataDir, 'meta.db'));
const app = createApi({
  meta,
  ch: new ClickHouse(),
  appName: config.appName,
  collectorUrl: config.collector.publicUrl,
  collectorPort: config.collector.port,
  secureCookie: config.api.secureCookie,
  trustProxy: config.trustProxy,
  webRoot: config.api.webRoot || undefined,
});
await app.listen({ port: config.api.port, host: '0.0.0.0' });
log.info('管理端已启动', { port: config.api.port });

const code = setupCode(meta);
if (code) process.stdout.write(`\n==== 首次启动：打开管理端页面，用下面的初始化码创建管理员 ====\n初始化码：${code}\n\n`);

const stop = () =>
  void app.close().then(() => {
    meta.close();
    process.exit(0);
  });
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
