import crypto from 'node:crypto';
import { validateLocalRequest } from '../vite-plugin-diagnostics.mjs';

const MAX_BODY_BYTES = 10 * 1024 * 1024;

function sendJson(res, statusCode, data) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

async function readBodyText(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request payload exceeds 10 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const text = await readBodyText(req);
  return text ? JSON.parse(text) : {};
}

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isWriteAuthorized(headers, options = {}) {
  const token = typeof options.writeToken === 'string' && options.writeToken.length > 0
    ? options.writeToken
    : null;
  if (token) {
    const auth = typeof headers?.authorization === 'string' ? headers.authorization.trim() : '';
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1]) {
      return { ok: false, status: 401, reason: 'missing bearer write token' };
    }
    if (!constantTimeEquals(match[1], token)) {
      return { ok: false, status: 403, reason: 'invalid write token' };
    }
    return { ok: true };
  }
  if (options.allowLoopbackWithoutToken) {
    const localCheck = validateLocalRequest(headers);
    if (!localCheck.ok) {
      return { ok: false, status: 403, reason: localCheck.reason };
    }
    return { ok: true };
  }
  return { ok: false, status: 403, reason: 'world writes are disabled (CAIRN_WRITE_TOKEN not configured)' };
}

/**
 * Shared HTTP handler for `/api/world/...` mounted in both Vite dev middleware and
 * the standalone self-hosted Node server (`server/serve.mjs`).
 */
export function createWorldApiHandler(repo, options = {}) {
  const writeTokenConfigured = Boolean(
    typeof options.writeToken === 'string' && options.writeToken.length > 0,
  );
  const writable = writeTokenConfigured || Boolean(options.allowLoopbackWithoutToken);

  return async function handleWorldApi(req, res, next) {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const reqPath = parsedUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      if (method === 'GET' && reqPath === '/status') {
        const status = await repo.getStatus(writeTokenConfigured);
        sendJson(res, 200, { ...status, writable });
        return;
      }

      if (method === 'GET' && reqPath === '/regions') {
        const regions = await repo.listRegions();
        sendJson(res, 200, { ok: true, regions });
        return;
      }

      if (method === 'GET' && reqPath === '/galaxy') {
        const address = parsedUrl.searchParams.get('address') || '';
        const entities = address ? await repo.queryByGalaxy(address) : [];
        sendJson(res, 200, { ok: true, entities });
        return;
      }

      if (method === 'GET' && reqPath === '/galaxy-stars.bin') {
        const address = parsedUrl.searchParams.get('address') || '';
        const limitParam = parsedUrl.searchParams.get('limit');
        const minBrightParam = parsedUrl.searchParams.get('minBrightness');
        const bin = address
          ? await repo.queryCatalogStarsBinary(address, {
              limit: limitParam ? Number(limitParam) : undefined,
              minBrightness:
                minBrightParam !== null && minBrightParam !== '' ? Number(minBrightParam) : undefined,
            })
          : new Uint8Array(0);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength));
        return;
      }

      if (method === 'GET' && reqPath === '/catalog-star') {
        const address = parsedUrl.searchParams.get('address') || '';
        const star = address ? await repo.getCatalogStarByAddress(address) : null;
        sendJson(res, 200, { ok: true, star });
        return;
      }

      if (method === 'GET' && reqPath === '/catalog-stars/search') {
        const q = parsedUrl.searchParams.get('q') || '';
        const galaxyAddress = parsedUrl.searchParams.get('galaxy') || undefined;
        const limitParam = parsedUrl.searchParams.get('limit');
        const stars = await repo.searchCatalogStars(q, {
          galaxyAddress,
          limit: limitParam ? Number(limitParam) : undefined,
        });
        sendJson(res, 200, { ok: true, stars });
        return;
      }

      if (method === 'GET' && reqPath === '/search') {
        const q = parsedUrl.searchParams.get('q') || '';
        const kind = parsedUrl.searchParams.get('kind') || undefined;
        const regionId = parsedUrl.searchParams.get('regionId') || undefined;
        const limitParam = parsedUrl.searchParams.get('limit');
        const [results, regions] = await Promise.all([
          repo.searchWorld(q, {
            kind,
            regionId,
            limit: limitParam ? Number(limitParam) : undefined,
          }),
          repo.listRegions(),
        ]);
        sendJson(res, 200, { ok: true, results, regions });
        return;
      }

      if (method === 'GET' && reqPath === '/cells') {
        const raw = parsedUrl.searchParams.get('keys') || '';
        const keys = raw.split(',').map((s) => s.trim()).filter(Boolean);
        const entities = await repo.queryByCells(keys);
        sendJson(res, 200, { ok: true, entities });
        return;
      }

      if (method === 'GET' && reqPath === '/entity') {
        const address = parsedUrl.searchParams.get('address') || '';
        const entity = address ? await repo.getEntityByAddress(address) : null;
        sendJson(res, 200, { ok: true, entity });
        return;
      }

      if (method === 'GET' && reqPath === '/civilizations') {
        const civilizations = await repo.listCivilizations({
          regionId: parsedUrl.searchParams.get('regionId') || undefined,
          packId: parsedUrl.searchParams.get('packId') || undefined,
          galaxyAddress: parsedUrl.searchParams.get('galaxyAddress') || undefined,
        });
        sendJson(res, 200, { ok: true, civilizations });
        return;
      }

      if (method === 'GET' && reqPath === '/archetypes') {
        const scope = parsedUrl.searchParams.get('scope');
        const archetypes = await repo.listArchetypes({
          packId: parsedUrl.searchParams.get('packId') || undefined,
          scope: scope === 'shipped' || scope === 'local' ? scope : undefined,
        });
        sendJson(res, 200, { ok: true, archetypes });
        return;
      }

      if (method === 'GET' && reqPath === '/connections') {
        const connections = await repo.listConnections({
          address: parsedUrl.searchParams.get('address') || undefined,
          packId: parsedUrl.searchParams.get('packId') || undefined,
        });
        sendJson(res, 200, { ok: true, connections });
        return;
      }

      if (method === 'GET' && reqPath === '/networks') {
        const networks = await repo.listNetworks();
        sendJson(res, 200, { ok: true, networks });
        return;
      }

      if (method === 'GET' && reqPath === '/pack') {
        const packId = parsedUrl.searchParams.get('packId') || 'default';
        const pack = await repo.exportPack(packId);
        sendJson(res, 200, { ok: true, pack });
        return;
      }

      if (method === 'GET' && reqPath === '/snapshot') {
        const ndjson = await repo.exportSnapshotNdjson();
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.end(ndjson);
        return;
      }

      // ---- Write routes -----------------------------------------------------
      const isWrite = method === 'PUT' || method === 'POST' || method === 'DELETE';
      if (isWrite) {
        const auth = isWriteAuthorized(req.headers, options);
        if (!auth.ok) {
          sendJson(res, auth.status, { ok: false, error: auth.reason });
          return;
        }
      }

      if (method === 'PUT' && reqPath === '/regions') {
        const region = await repo.upsertRegion(await readJsonBody(req));
        sendJson(res, 200, { ok: true, region });
        return;
      }

      if (method === 'DELETE' && reqPath.startsWith('/regions/')) {
        const id = decodeURIComponent(reqPath.slice('/regions/'.length));
        const deleted = await repo.deleteRegion(id);
        sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (method === 'PUT' && reqPath === '/entities') {
        const entity = await repo.upsertEntity(await readJsonBody(req));
        sendJson(res, 200, { ok: true, entity });
        return;
      }

      if (method === 'DELETE' && reqPath.startsWith('/entities/')) {
        const id = decodeURIComponent(reqPath.slice('/entities/'.length));
        const deleted = await repo.deleteEntity(id);
        sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (method === 'PUT' && reqPath === '/civilizations') {
        const civilization = await repo.upsertCivilization(await readJsonBody(req));
        sendJson(res, 200, { ok: true, civilization });
        return;
      }

      if (method === 'DELETE' && reqPath.startsWith('/civilizations/')) {
        const id = decodeURIComponent(reqPath.slice('/civilizations/'.length));
        const deleted = await repo.deleteCivilization(id);
        sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (method === 'PUT' && reqPath === '/archetypes') {
        const archetype = await repo.upsertArchetype(await readJsonBody(req));
        sendJson(res, 200, { ok: true, archetype });
        return;
      }

      if (method === 'DELETE' && reqPath.startsWith('/archetypes/')) {
        const id = decodeURIComponent(reqPath.slice('/archetypes/'.length));
        const deleted = await repo.deleteArchetype(id);
        sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (method === 'PUT' && reqPath === '/connections') {
        const connection = await repo.upsertConnection(await readJsonBody(req));
        sendJson(res, 200, { ok: true, connection });
        return;
      }

      if (method === 'DELETE' && reqPath.startsWith('/connections/')) {
        const id = decodeURIComponent(reqPath.slice('/connections/'.length));
        const deleted = await repo.deleteConnection(id);
        sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (method === 'PUT' && reqPath === '/networks') {
        const body = await readJsonBody(req);
        const result = await repo.upsertNetwork(body.network ?? body, body.members);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'DELETE' && reqPath.startsWith('/networks/')) {
        const id = decodeURIComponent(reqPath.slice('/networks/'.length));
        const deleted = await repo.deleteNetwork(id);
        sendJson(res, 200, { ok: true, deleted });
        return;
      }

      if (method === 'POST' && reqPath === '/pack') {
        const result = await repo.importPack(await readJsonBody(req));
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && reqPath === '/snapshot') {
        const ndjson = await readBodyText(req);
        const result = await repo.importSnapshotNdjson(ndjson);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && reqPath === '/catalog-stars/batch') {
        const body = await readJsonBody(req);
        const stars = Array.isArray(body?.stars) ? body.stars : [];
        const result = await repo.upsertCatalogStarsBatch(stars, {
          replacePackId: body?.replacePack && body?.packId ? String(body.packId) : undefined,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (typeof next === 'function') {
        next();
      } else {
        sendJson(res, 404, { ok: false, error: 'Not found' });
      }
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
