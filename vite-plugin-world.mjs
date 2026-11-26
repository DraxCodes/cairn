import path from 'node:path';
import { SqliteWorldRepository } from './server/sqlite-repository.mjs';
import { createWorldApiHandler } from './server/world-api.mjs';

export function worldDevPlugin() {
  let repo = null;
  return {
    name: 'cairn-world-dev-bridge',
    apply: 'serve',
    configureServer(server) {
      const rootDir = server.config.root || process.cwd();
      const dataDir = process.env.CAIRN_DATA_DIR || path.join(rootDir, 'data');
      repo = new SqliteWorldRepository({
        dbPath: path.join(dataDir, 'cairn-world.sqlite'),
      });
      const handler = createWorldApiHandler(repo, {
        writeToken: process.env.CAIRN_WRITE_TOKEN ?? null,
        allowLoopbackWithoutToken: true,
      });

      server.middlewares.use('/api/world', handler);
      server.httpServer?.once('close', () => {
        repo?.close();
        repo = null;
      });
    },
  };
}
