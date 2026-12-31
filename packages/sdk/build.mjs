import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import fs from 'node:fs';

fs.rmSync('dist', { recursive: true, force: true });
const common = { entryPoints: ['src/index.ts'], bundle: true, target: 'es2015', legalComments: 'none' };
await build({ ...common, format: 'esm', outfile: 'dist/gda-sdk.mjs' });
await build({ ...common, format: 'cjs', outfile: 'dist/gda-sdk.cjs' });
await build({ ...common, format: 'iife', globalName: 'GDA', minify: true, outfile: 'dist/gda-sdk.min.js' });
execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
// 声明文件里的 .ts 后缀在使用方项目里无法解析
for (const f of fs.readdirSync('dist').filter((f) => f.endsWith('.d.ts'))) {
  fs.writeFileSync(`dist/${f}`, fs.readFileSync(`dist/${f}`, 'utf8').replaceAll(".ts'", "'"));
}
const min = fs.readFileSync('dist/gda-sdk.min.js');
console.log(`gda-sdk.min.js ${(min.length / 1024).toFixed(1)} KB，gzip 后 ${(gzipSync(min).length / 1024).toFixed(1)} KB`);
