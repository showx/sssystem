import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { config } from '../common/config.ts';
import { errText, log } from '../common/log.ts';
import { MetaDb } from '../common/metadb.ts';
import { createCollector } from './server.ts';
import { State } from './state.ts';
import { WalWriter } from './wal.ts';

const shared = new SharedArrayBuffer(16);
const cells = new BigInt64Array(shared);

const meta = new MetaDb(path.join(config.dataDir, 'meta.db'));
const state = new State(path.join(config.dataDir, 'ingest.db'), config.collector.dedupWindowDays);
const committed = state.offset;
state.close();
Atomics.store(cells, 1, BigInt(committed));

const wal = new WalWriter(path.join(config.dataDir, 'wal'), config.collector.walSegmentBytes, (offset) => Atomics.store(cells, 0, BigInt(offset)));
await wal.open(committed);

const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
const worker = new Worker(new URL(`./worker.${ext}`, import.meta.url), { workerData: { shared } });
worker.on('error', (e) => {
  // 入库线程异常时整个进程退出，由容器重启；已接收的数据都在队列里
  log.error('入库线程异常退出', { error: errText(e), stack: e instanceof Error ? e.stack : undefined });
  process.exit(1);
});

const server = createCollector({
  meta,
  cfg: config.collector,
  trustProxy: config.trustProxy,
  append: (d) => wal.append(d),
  backlog: () => Number(Atomics.load(cells, 0) - Atomics.load(cells, 1)),
});
server.listen(config.collector.port, () => log.info('上报接口已启动', { port: config.collector.port, backlogBytes: Number(cells[0]! - cells[1]!) }));

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info('正在停止', { signal });
  server.close();
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), 3000).unref();
  await wal.close();
  worker.postMessage('stop');
  await new Promise((r) => worker.once('exit', r));
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
