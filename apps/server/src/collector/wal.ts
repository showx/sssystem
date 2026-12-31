import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * 落盘队列。接收端先把请求写进来并 fsync，再回复客户端；入库进程按顺序消费。
 * 每条记录：长度(u32) + crc32(u32) + 内容。段文件以起始逻辑偏移命名，偏移全局单调递增。
 */

const HEADER = 8;

const segName = (base: number) => String(base).padStart(16, '0') + '.wal';

export function listSegments(dir: string): { base: number; file: string; size: number }[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^\d{16}\.wal$/.test(f))
    .sort()
    .map((f) => ({ base: Number(f.slice(0, 16)), file: path.join(dir, f), size: fs.statSync(path.join(dir, f)).size }));
}

/** 从 buf 解析完整的记录。遇到不完整或校验不过的数据停下。 */
export function parseRecords(buf: Buffer): { records: { data: Buffer; end: number }[]; consumed: number; corrupt: boolean } {
  const records: { data: Buffer; end: number }[] = [];
  let pos = 0;
  let corrupt = false;
  while (pos + HEADER <= buf.length) {
    const len = buf.readUInt32LE(pos);
    const end = pos + HEADER + len;
    if (len === 0) {
      corrupt = true;
      break;
    }
    if (end > buf.length) break;
    const data = buf.subarray(pos + HEADER, end);
    if (zlib.crc32(data) !== buf.readUInt32LE(pos + 4)) {
      corrupt = true;
      break;
    }
    records.push({ data, end });
    pos = end;
  }
  return { records, consumed: pos, corrupt };
}

function fsyncDir(dir: string) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

interface Pending {
  bufs: Buffer[];
  resolve: () => void;
  reject: (e: unknown) => void;
}

export class WalWriter {
  private fh: fsp.FileHandle | null = null;
  private segSize = 0;
  private pending: Pending[] = [];
  private flushing: Promise<void> | null = null;
  private broken = false;
  /** 已经 fsync 的末尾偏移 */
  durable = 0;
  private readonly dir: string;
  private readonly segmentBytes: number;
  private readonly onDurable: (offset: number) => void;

  constructor(dir: string, segmentBytes: number, onDurable: (offset: number) => void) {
    this.dir = dir;
    this.segmentBytes = segmentBytes;
    this.onDurable = onDurable;
  }

  /** 截掉上次崩溃留下的半条记录（没有回复过客户端），从已消费位置和文件末尾的较大者继续。 */
  async open(committed: number): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true });
    const last = listSegments(this.dir).at(-1);
    let end = committed;
    if (last) {
      const buf = await fsp.readFile(last.file);
      const { consumed } = parseRecords(buf);
      if (consumed < buf.length) await fsp.truncate(last.file, consumed);
      end = Math.max(end, last.base + consumed);
    }
    this.durable = end;
    await this.roll();
    this.onDurable(this.durable);
  }

  private async roll() {
    await this.fh?.close();
    this.fh = await fsp.open(path.join(this.dir, segName(this.durable)), 'a');
    this.segSize = 0;
    fsyncDir(this.dir);
  }

  append(data: Buffer): Promise<void> {
    const head = Buffer.allocUnsafe(HEADER);
    head.writeUInt32LE(data.length, 0);
    head.writeUInt32LE(zlib.crc32(data), 4);
    return new Promise((resolve, reject) => {
      this.pending.push({ bufs: [head, data], resolve, reject });
      this.flushing ??= this.flush().finally(() => (this.flushing = null));
    });
  }

  private async flush() {
    // 同一轮事件循环里到达的请求合并成一次 fsync
    await new Promise((r) => setImmediate(r));
    while (this.pending.length) {
      const group = this.pending;
      this.pending = [];
      try {
        if (this.broken || this.segSize >= this.segmentBytes) await this.recover();
        const bufs = group.flatMap((g) => g.bufs);
        const total = bufs.reduce((n, b) => n + b.length, 0);
        const { bytesWritten } = await this.fh!.writev(bufs);
        if (bytesWritten !== total) throw new Error(`队列文件写入不完整：${bytesWritten}/${total}`);
        await this.fh!.datasync();
        this.segSize += total;
        this.durable += total;
        this.onDurable(this.durable);
        for (const g of group) g.resolve();
      } catch (e) {
        this.broken = true;
        for (const g of group) g.reject(e);
      }
    }
  }

  /** 写失败（如磁盘满）后，当前段可能留有半条记录，截断后再开新段。 */
  private async recover() {
    if (this.broken) {
      await this.fh!.truncate(this.segSize);
      await this.fh!.datasync();
      this.broken = false;
    }
    if (this.segSize > 0) await this.roll();
  }

  async close() {
    while (this.flushing) await this.flushing;
    await this.fh?.close();
    this.fh = null;
  }
}

export class WalReader {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  /** 从 offset 起读最多 maxBytes，不越过 limit。返回的 end 是下一次读取的位置。 */
  read(offset: number, limit: number, maxBytes: number): { records: { data: Buffer; end: number }[]; end: number; lost: number } {
    const segs = listSegments(this.dir);
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const next = segs[i + 1];
      const segEnd = seg.base + seg.size;
      if (offset >= segEnd && next) continue;
      if (offset < seg.base) return { records: [], end: seg.base, lost: seg.base - offset };
      const stop = Math.min(segEnd, limit);
      if (offset >= stop) return { records: [], end: offset, lost: 0 };
      const fd = fs.openSync(seg.file, 'r');
      try {
        let want = Math.min(maxBytes, stop - offset);
        for (;;) {
          const buf = Buffer.allocUnsafe(want);
          const n = fs.readSync(fd, buf, 0, want, offset - seg.base);
          const r = parseRecords(buf.subarray(0, n));
          if (r.records.length) {
            return { records: r.records.map((x) => ({ data: x.data, end: offset + x.end })), end: offset + r.consumed, lost: 0 };
          }
          if (!r.corrupt && want < stop - offset) {
            want = Math.min(want * 4, stop - offset);
            continue;
          }
          // 只有磁盘损坏才会走到这里：跳到下一段，由调用方告警
          const skipTo = next ? next.base : stop;
          return { records: [], end: skipTo, lost: skipTo - offset };
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return { records: [], end: offset, lost: 0 };
  }

  /** 删除已全部消费的段，保留正在写的最后一段。 */
  cleanup(committed: number) {
    const segs = listSegments(this.dir);
    for (let i = 0; i < segs.length - 1; i++) {
      if (segs[i]!.base + segs[i]!.size <= committed) fs.unlinkSync(segs[i]!.file);
    }
  }
}
