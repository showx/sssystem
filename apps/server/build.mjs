import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

fs.rmSync('dist', { recursive: true, force: true });
const root = path.resolve('../..');
await build({
  entryPoints: ['src/api/main.ts', 'src/collector/main.ts', 'src/collector/worker.ts', 'src/cli/main.ts'],
  outbase: 'src',
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  alias: { '@gda/shared': `${root}/packages/shared/src/index.ts`, '@gda/sdk': `${root}/packages/sdk/src/index.ts` },
  // 依赖里的 CommonJS 代码需要 require
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
