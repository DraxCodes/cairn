import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error Node .mjs module without .d.ts in browser tsconfig
import { SqliteWorldRepository } from '../../../server/sqlite-repository.mjs';
// @ts-expect-error Node .mjs module without .d.ts in browser tsconfig
import { createWorldApiHandler } from '../../../server/world-api.mjs';
import { parseAddressOrThrow } from '../../frame/address';
import { LY_M } from '../disc';
import {
  ACTIVE_WORLD_CACHE,
  IndexedDbWorldStore,
  matchDirectAddressResult,
  resetWorldStoreForTest,
  searchInMemoryWorld,
  type WorldSearchResult,
} from './index';

afterEach(() => {
  resetWorldStoreForTest();
});

describe('Unified HUD World Search & Destination Prefetch', () => {
  it('searches across CosmicRegions, entities, catalog_stars, civilizations, and filters by kind/regionId', async () => {
    const repo = new SqliteWorldRepository({ dbPath: ':memory:' });
    try {
      const ts = '2026-11-27T23:00:00.000Z';
      // Synthetic future region in :memory: only — verifies Stargate-style multi-canon search seam.
      await repo.upsertRegion({
        id: 'pegasus-canon',
        name: 'Pegasus Galaxy (Stargate)',
        packId: 'stargate-test',
        anchorCell: { cx: 12, cy: 0, cz: -4 },
        entryAddress: 'v2/12.0.-4.100001',
        lore: 'Extraterrestrial gate network sector across the Pegasus dwarf spiral',
        tags: ['stargate', 'lantea'],
        createdAt: ts,
        updatedAt: ts,
      });

      await repo.upsertEntitiesBatch([
        {
          id: 'cat-m42',
          address: 'v2/0.0.0.0.1.100001',
          scope: 'node',
          galaxyAddress: 'v2/0.0.0.0',
          cellKey: null,
          regionId: 'local-group',
          packId: 'cairn-real-world',
          kind: 'nebula',
          name: 'Orion Nebula (M42)',
          subtitle: 'diffuse star-forming nebula · Orion',
          meta: { catalogIds: ['M42', 'NGC 1976'], distanceLy: 1344 },
          createdAt: ts,
          updatedAt: ts,
        },
        {
          id: 'openngc-ngc-1300',
          address: 'v2/2.-1.3.20001',
          scope: 'intergalactic',
          galaxyAddress: null,
          cellKey: '2.-1.3',
          regionId: 'local-group',
          packId: 'openngc',
          kind: 'galaxy',
          name: 'NGC 1300',
          subtitle: 'OpenNGC SBbc · 18.8 Mpc',
          coord: { equatorial: { raDeg: 49.92, decDeg: -19.41, distanceMpc: 18.8 } },
          meta: { catalogIds: ['NGC 1300'], distanceMpc: 18.8 },
          createdAt: ts,
          updatedAt: ts,
        },
        {
          id: 'lantea-sys',
          address: 'v2/12.0.-4.100001.0.500001',
          scope: 'node',
          galaxyAddress: 'v2/12.0.-4.100001',
          cellKey: null,
          regionId: 'pegasus-canon',
          packId: 'stargate-test',
          kind: 'star-system',
          name: 'Lantea (Atlantis)',
          subtitle: 'G5V host of Lantea ocean world',
          meta: { distanceLy: 420 },
          createdAt: ts,
          updatedAt: ts,
        },
      ]);

      await repo.upsertCatalogStarsBatch([
        {
          address: 'v2/0.0.0.0.0.115383',
          galaxyAddress: 'v2/0.0.0.0',
          regionId: 'local-group',
          packId: 'hyg-v3',
          source: 'hyg-v3',
          sourceId: '8890',
          sector: 0,
          nodeIndex: 115383,
          name: 'Polaris',
          spectralClass: 'F',
          offsetM: { x: 100 * LY_M, y: 200 * LY_M, z: 300 * LY_M },
          color: [0.98, 0.96, 0.92],
          brightness: 0.96,
          size: 1.4,
          distLy: 432.6,
          cell: { x: 1, y: 2, z: 3 },
          isLandmark: true,
          meta: { catalogIds: ['Polaris', 'HIP 11767'] },
        },
      ]);

      // Region search (e.g. "stargate" or "pegasus")
      const sg: readonly WorldSearchResult[] = await repo.searchWorld('stargate');
      expect(sg.some((r: WorldSearchResult) => r.category === 'region' && r.address === 'v2/12.0.-4.100001')).toBe(true);

      // Region-scoped filter returns only Pegasus targets
      const pegasusOnly: readonly WorldSearchResult[] = await repo.searchWorld('', { regionId: 'pegasus-canon' });
      expect(pegasusOnly.every((r: WorldSearchResult) => r.regionId === 'pegasus-canon')).toBe(true);
      expect(pegasusOnly.some((r: WorldSearchResult) => r.name === 'Lantea (Atlantis)')).toBe(true);

      // Normalized catalog ID search without space (`ngc1300` -> `NGC 1300`)
      const ngc = await repo.searchWorld('ngc1300', { kind: 'galaxy' });
      expect(ngc.length).toBe(1);
      expect(ngc[0].name).toBe('NGC 1300');
      expect(ngc[0].distanceLabel).toBe('18.8 Mpc');

      // Star search (`Polaris`)
      const starHits = await repo.searchWorld('Polaris', { kind: 'star-system' });
      expect(starHits[0]?.name).toBe('Polaris');
      expect(starHits[0]?.address).toBe('v2/0.0.0.0.0.115383');

      // Nebula filter (`M42`)
      const nebHits = await repo.searchWorld('M42', { kind: 'nebula' });
      expect(nebHits[0]?.name).toContain('Orion Nebula');

      // HTTP GET /search handler
      const handler = createWorldApiHandler(repo, { allowLoopbackWithoutToken: true });
      const httpRes = await new Promise<{
        statusCode: number;
        body: { ok?: boolean; regions?: unknown[]; results?: Array<{ name?: string }> } | null;
      }>((resolve, reject) => {
        const chunks: Uint8Array[] = [];
        const decoder = new TextDecoder();
        const encoder = new TextEncoder();
        const listeners: Record<string, Array<() => void>> = {};
        const req = {
          method: 'GET',
          url: '/search?q=Polaris',
          headers: { host: '127.0.0.1:5173' },
          on(ev: string, cb: () => void) {
            (listeners[ev] ??= []).push(cb);
            if (ev === 'end') queueMicrotask(() => (listeners.end ?? []).forEach((fn) => fn()));
            return req;
          },
          destroy() {},
        };
        const res = {
          statusCode: 200,
          setHeader() {},
          end(chunk?: Uint8Array | string) {
            if (chunk) {
              chunks.push(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
            }
            const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
            const joined = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              joined.set(c, off);
              off += c.byteLength;
            }
            resolve({
              statusCode: res.statusCode,
              body: JSON.parse(decoder.decode(joined)) as {
                ok?: boolean;
                regions?: unknown[];
                results?: Array<{ name?: string }>;
              },
            });
          },
        };
        handler(req, res, () => resolve({ statusCode: 404, body: null })).catch(reject);
      });
      expect(httpRes.statusCode).toBe(200);
      expect(httpRes.body?.ok).toBe(true);
      expect(httpRes.body?.regions?.length).toBe(2);
      expect(httpRes.body?.results?.[0]?.name).toBe('Polaris');
    } finally {
      repo.close();
    }
  });

  it('merges prefetched destination entities into ACTIVE_WORLD_CACHE and supports client/IndexedDB search', async () => {
    const ts = '2026-11-27T23:00:00.000Z';
    const farGalaxy = {
      id: 'openngc-ic0003',
      address: 'v2/10.-4.2.20001',
      scope: 'intergalactic' as const,
      galaxyAddress: null,
      cellKey: '10.-4.2',
      regionId: 'local-group',
      packId: 'openngc',
      kind: 'galaxy' as const,
      name: 'IC0003',
      subtitle: 'OpenNGC E? · 66.5 Mpc',
      coord: { equatorial: { raDeg: 3.02, decDeg: -0.41, distanceMpc: 66.5 } },
      payload: { radiusM: 3.2e20, galaxyRecipe: { morphology: 'elliptical', radiusM: 3.2e20 } },
      meta: { distanceMpc: 66.5 },
      createdAt: ts,
      updatedAt: ts,
    };

    ACTIVE_WORLD_CACHE.upsertEntityCache(farGalaxy);
    const pos = ACTIVE_WORLD_CACHE.rootPositionForObject(parseAddressOrThrow('v2/10.-4.2.20001'));
    expect(pos).not.toBeNull();
    expect(Math.hypot(pos!.x, pos!.y, pos!.z)).toBeGreaterThan(50 * 3.08e22);

    // Direct address parsing + built-in origins (`Sol`, `Sgr A*`, `Milky Way`)
    expect(matchDirectAddressResult('v2/0.0.0.0.0.999999')?.address).toBe('v2/0.0.0.0.0.999999');
    expect(matchDirectAddressResult('not-an-addr')).toBeNull();

    const origins = searchInMemoryWorld('sgr a');
    expect(origins[0]?.address).toBe('v2/0.0.0.0.0.999999');

    // IndexedDB offline fallback searches regions + entities cleanly
    const idb = new IndexedDbWorldStore();
    await idb.upsertEntity(farGalaxy);
    const offlineHits = await idb.searchWorld('IC0003');
    expect(offlineHits.some((h) => h.address === 'v2/10.-4.2.20001')).toBe(true);
  });
});
