import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** 前端静态文件。启动时列出全部文件，只响应清单里有的路径，不存在目录穿越问题。 */
export function serveStatic(app: FastifyInstance, root: string) {
  const files = new Map<string, string>();
  for (const e of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const full = path.join(e.parentPath, e.name);
    files.set('/' + path.relative(root, full).split(path.sep).join('/'), full);
  }
  const index = files.get('/index.html');
  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0]!;
    if (req.method !== 'GET' || url.startsWith('/api/')) return reply.code(404).send({ error: '接口不存在' });
    const file = files.get(url);
    if (!file && (!index || path.extname(url))) return reply.code(404).type('text/plain; charset=utf-8').send('页面不存在');
    const target = file ?? index!;
    const gz = target + '.gz';
    const immutable = url.startsWith('/assets/');
    reply.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    reply.type(TYPES[path.extname(target)] ?? 'application/octet-stream');
    if (fs.existsSync(gz) && String(req.headers['accept-encoding'] ?? '').includes('gzip')) {
      return reply.header('Content-Encoding', 'gzip').header('Vary', 'Accept-Encoding').send(fs.createReadStream(gz));
    }
    return reply.send(fs.createReadStream(target));
  });
}
