import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { SqliteWorldRepository } from './sqlite-repository.mjs';
import { createWorldApiHandler } from './world-api.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wgsl': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.cvol': 'application/octet-stream',
};

const rootDir = process.cwd();
const distDir = path.resolve(process.env.CAIRN_DIST_DIR || path.join(rootDir, 'dist'));
const dataDir = path.resolve(process.env.CAIRN_DATA_DIR || path.join(rootDir, 'data'));
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4173);
const writeToken = process.env.CAIRN_WRITE_TOKEN || null;

const repo = new SqliteWorldRepository({
  dbPath: path.join(dataDir, 'cairn-world.sqlite'),
});
const worldHandler = createWorldApiHandler(repo, {
  writeToken,
  allowLoopbackWithoutToken: !writeToken && (host === '127.0.0.1' || host === 'localhost'),
});

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${host}:${port}`);

  if (reqUrl.pathname.startsWith('/api/world')) {
    const subPath = reqUrl.pathname.slice('/api/world'.length) || '/';
    req.url = subPath + reqUrl.search;
    await worldHandler(req, res);
    return;
  }

  let relPath = decodeURIComponent(reqUrl.pathname);
  if (relPath === '/') relPath = '/index.html';
  const candidate = path.resolve(distDir, `.${relPath}`);
  if (!candidate.startsWith(distDir)) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(candidate);
    const filePath = stat.isDirectory() ? path.join(candidate, 'index.html') : candidate;
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
    res.end(data);
  } catch {
    res.statusCode = 404;
    res.end('Not found');
  }
});

server.listen(port, host, () => {
  console.log(`[cairn] serving ${distDir} + SQLite world store (${dataDir}) on http://${host}:${port}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => {
      repo.close();
      process.exit(0);
    });
  });
}
