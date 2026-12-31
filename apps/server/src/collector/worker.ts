import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { ClickHouse } from '../common/clickhouse.ts';
import { config } from '../common/config.ts';
import { log } from '../common/log.ts';
import { MetaDb } from '../common/metadb.ts';
import { Processor } from './processor.ts';
import { State } from './state.ts';
import { WalReader } from './wal.ts';

const { shared } = workerData as { shared: SharedArrayBuffer };
/** [0] 队列已落盘的末尾；[1] 已消费的位置 */
const cells = new BigInt64Array(shared);

const meta = new MetaDb(path.join(config.dataDir, 'meta.db'));
const state = new State(path.join(config.dataDir, 'ingest.db'), config.collector.dedupWindowDays);
const processor = new Processor(new ClickHouse(), meta, state, new WalReader(path.join(config.dataDir, 'wal')), config.dataDir, config.collector);

const publish = () => {
  const durable = Number(Atomics.load(cells, 0));
  Atomics.store(cells, 1, BigInt(processor.status.offset));
  meta.setKv(
    'collector_status',
    JSON.stringify({ ...processor.status, backlogBytes: Math.max(0, durable - processor.status.offset), at: Date.now() }),
  );
};

parentPort!.on('message', (m) => {
  if (m === 'stop') processor.stop();
});

const timer = setInterval(publish, 1000);
await processor.run(() => Number(Atomics.load(cells, 0)));
clearInterval(timer);
publish();
state.close();
meta.close();
log.info('入库线程已停止');
parentPort!.close();
