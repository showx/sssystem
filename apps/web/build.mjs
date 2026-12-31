import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

fs.rmSync('public/sdk', { recursive: true, force: true });
fs.mkdirSync('public/sdk', { recursive: true });
for (const f of ['gda-sdk.min.js', 'gda-sdk.mjs', 'gda-sdk.cjs']) fs.copyFileSync(`../../packages/sdk/dist/${f}`, `public/sdk/${f}`);
execFileSync('npx', ['vite', 'build'], { stdio: 'inherit' });

// 预先压缩，服务端直接发送
for (const e of fs.readdirSync('dist', { recursive: true, withFileTypes: true })) {
  const f = path.join(e.parentPath, e.name);
  if (e.isFile() && /\.(js|mjs|cjs|css|html|svg)$/.test(f)) fs.writeFileSync(f + '.gz', gzipSync(fs.readFileSync(f), { level: 9 }));
}
