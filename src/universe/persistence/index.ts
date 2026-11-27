/**
 * Persistence entry point: selects `RemoteWorldStore` when `/api/world/status` responds,
 * otherwise falls back seamlessly to `IndexedDbWorldStore` (`cairn-world-v1`).
 */

import { formatAddress, type Address } from '../../frame/address';
import { v2ObjectOf } from '../v2/address';
import { DEFAULT_ARCHETYPE_REGISTRY } from './archetypes';
import { IndexedDbWorldStore } from './indexeddb-store';
import { RemoteWorldStore } from './remote-store';
import {
  clampSearchLimit,
  matchDirectAddressResult,
  searchInMemoryWorld,
} from './search-helpers';
import type {
  WorldSearchOptions,
  WorldSearchResult,
  WorldStore,
  WorldStoreStatus,
} from './types';
import { ACTIVE_WORLD_CACHE } from './world-cache';

export * from './types';
export * from './catalog-star-binary';
export * from './indexeddb-store';
export * from './remote-store';
export * from './archetypes';
export * from './world-cache';
export * from './search-helpers';

let activeStore: WorldStore | null = null;
let activeStatus: WorldStoreStatus | null = null;
let initPromise: Promise<WorldStore> | null = null;

function buildCellKeysAround(cx: number, cy: number, cz: number, radiusCells: number = 3): string[] {
  const keys: string[] = [];
  for (let dx = -radiusCells; dx <= radiusCells; dx += 1) {
    for (let dy = -radiusCells; dy <= radiusCells; dy += 1) {
      for (let dz = -radiusCells; dz <= radiusCells; dz += 1) {
        keys.push(`${(cx | 0) + dx}.${(cy | 0) + dy}.${(cz | 0) + dz}`);
      }
    }
  }
  return keys;
}

export async function initWorldStore(baseUrl: string = '/api/world'): Promise<WorldStore> {
  if (activeStore) return activeStore;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    let store: WorldStore | null = null;
    if (typeof fetch === 'function') {
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 1200) : null;
        const res = await fetch(`${baseUrl}/status`, {
          signal: controller?.signal,
        });
        if (timer) clearTimeout(timer);
        if (res.ok) {
          const status = (await res.json()) as WorldStoreStatus;
          if (status?.ok) {
            store = new RemoteWorldStore(baseUrl);
            activeStatus = status;
          }
        }
      } catch {
        // Static build or offline: fall back to IndexedDB.
      }
    }

    if (!store) {
      store = new IndexedDbWorldStore();
      activeStatus = await store.getStatus();
    }

    activeStore = store;

    try {
      const [regions, archetypes, connections, networks] = await Promise.all([
        store.listRegions(),
        store.listArchetypes(),
        store.listConnections(),
        store.listNetworks(),
      ]);
      ACTIVE_WORLD_CACHE.setRegions(regions);
      DEFAULT_ARCHETYPE_REGISTRY.replaceScope(
        'local',
        archetypes.filter((a) => a.scope === 'local'),
      );
      ACTIVE_WORLD_CACHE.setConnections(connections);
      ACTIVE_WORLD_CACHE.setNetworks(networks);
    } catch {
      // Keep boot resilient even if secondary metadata hydration fails.
    }

    return store;
  })();

  return initPromise;
}

export function getWorldStore(): WorldStore | null {
  return activeStore;
}

export function getWorldStatusSummary(): WorldStoreStatus | null {
  return activeStatus;
}

/**
 * Hydrate only the active galaxy's authored entities, civilizations, and surrounding local
 * intergalactic cells (`O(k)`) so runtime rendering stays constant-time.
 */
export async function hydrateWorldForGalaxy(
  galaxyAddress: Address | null,
  centerCell: { readonly cx: number; readonly cy: number; readonly cz: number } = {
    cx: 0,
    cy: 0,
    cz: 0,
  },
): Promise<void> {
  const store = await initWorldStore();
  const cellKeys = buildCellKeysAround(centerCell.cx, centerCell.cy, centerCell.cz, 3);
  const obj = galaxyAddress ? (v2ObjectOf(galaxyAddress) ?? galaxyAddress) : null;
  const galaxyAddrStr = obj ? formatAddress(obj) : null;

  try {
    const [cellEntities, galaxyEntities, packedStars, civilizations, connections, regions] =
      await Promise.all([
        store.queryByCells(cellKeys),
        galaxyAddrStr ? store.queryByGalaxy(galaxyAddrStr) : Promise.resolve([]),
        galaxyAddrStr && store.queryGalaxyStarsBinary
          ? store.queryGalaxyStarsBinary(galaxyAddrStr)
          : Promise.resolve(null),
        galaxyAddrStr ? store.listCivilizations({ galaxyAddress: galaxyAddrStr }) : Promise.resolve([]),
        store.listConnections(),
        store.listRegions(),
      ]);

    ACTIVE_WORLD_CACHE.setRegions(regions);
    ACTIVE_WORLD_CACHE.setIntergalacticEntities(cellEntities);
    if (galaxyAddrStr) {
      ACTIVE_WORLD_CACHE.setGalaxyEntities(galaxyAddrStr, galaxyEntities);
      ACTIVE_WORLD_CACHE.setGalaxyCatalogStars(galaxyAddrStr, packedStars);
    }
    ACTIVE_WORLD_CACHE.setCivilizations(civilizations);
    ACTIVE_WORLD_CACHE.setConnections(connections);
    activeStatus = await store.getStatus();
  } catch {
    // Non-fatal; procedural + catalog layers stay live.
  }
}

async function fetchAndCacheCatalogStarDetail(store: WorldStore, address: Address): Promise<void> {
  if (!store.getCatalogStarByAddress || ACTIVE_WORLD_CACHE.catalogStarDetail(address)) return;
  try {
    const detail = await store.getCatalogStarByAddress(formatAddress(address));
    if (detail) ACTIVE_WORLD_CACHE.setCatalogStarDetail(detail);
  } catch {
    // Graceful non-fatal fallback if offline or pre-restart server.
  }
}

export async function prefetchCatalogStarDetail(address: Address): Promise<void> {
  if (!ACTIVE_WORLD_CACHE.hasCatalogStar(address)) return;
  const store = await initWorldStore();
  await fetchAndCacheCatalogStarDetail(store, address);
}

/**
 * Search across direct `v2/...` addresses, canonical origins (Sol, Milky Way, Sgr A*),
 * persistent WorldStore (`regions`, `entities`, `catalog_stars`, `civilizations`),
 * and the local static `public/catalog/` registry.
 */
export async function searchUniverse(
  query: string,
  options: WorldSearchOptions = {},
): Promise<readonly WorldSearchResult[]> {
  const limit = clampSearchLimit(options.limit, 24);
  const clampedOpts: WorldSearchOptions = { ...options, limit };
  const direct = matchDirectAddressResult(query);
  const store = await initWorldStore();

  const [storeResults, localFallback] = await Promise.all([
    store.searchWorld
      ? store.searchWorld(query, clampedOpts).catch(() => [] as readonly WorldSearchResult[])
      : Promise.resolve([] as readonly WorldSearchResult[]),
    Promise.resolve(
      searchInMemoryWorld(query, clampedOpts, {
        regions: ACTIVE_WORLD_CACHE.listRegions(),
        entities: ACTIVE_WORLD_CACHE.listCachedEntities(),
        civilizations: ACTIVE_WORLD_CACHE.listCivilizations(),
        includeCatalogRegistry: true,
      }),
    ),
  ]);

  const merged: WorldSearchResult[] = [];
  const seen = new Set<string>();
  const add = (item: WorldSearchResult | null): void => {
    if (!item || seen.has(item.address)) return;
    seen.add(item.address);
    merged.push(item);
  };

  add(direct);
  // Keep built-in Sol / Milky Way / Sgr A* near the top when relevant, alongside remote DB hits.
  for (const item of localFallback) {
    if (item.category === 'origin' || item.category === 'region') add(item);
  }
  for (const item of storeResults) add(item);
  for (const item of localFallback) add(item);

  return merged.slice(0, limit);
}

/**
 * Ensure the target entity (and its host galaxy entity when intergalactic) is hydrated into
 * `ACTIVE_WORLD_CACHE` before `engageTravel` or `commitTravel` runs.
 */
export async function prefetchWorldDestination(address: Address): Promise<void> {
  const store = await initWorldStore();
  const addrStr = formatAddress(address);
  const hostObj = v2ObjectOf(address);
  const hostStr = hostObj ? formatAddress(hostObj) : null;

  try {
    const tasks: Promise<void>[] = [];
    if (!ACTIVE_WORLD_CACHE.intergalacticByAddress(address) && !ACTIVE_WORLD_CACHE.nodeByAddr(address)) {
      tasks.push(
        store.getEntityByAddress(addrStr).then((entity) => {
          if (entity) ACTIVE_WORLD_CACHE.upsertEntityCache(entity);
        }),
      );
    }
    if (hostObj && hostStr && hostStr !== addrStr && !ACTIVE_WORLD_CACHE.intergalacticByAddress(hostObj)) {
      tasks.push(
        store.getEntityByAddress(hostStr).then((hostEntity) => {
          if (hostEntity) ACTIVE_WORLD_CACHE.upsertEntityCache(hostEntity);
        }),
      );
    }
    if (address.version === 2 && address.levels.length >= 6 && store.getCatalogStarByAddress) {
      tasks.push(fetchAndCacheCatalogStarDetail(store, address));
    }
    await Promise.all(tasks);
  } catch {
    // Graceful non-fatal fallback if offline or procedural-only destination.
  }
}

export function resetWorldStoreForTest(): void {
  activeStore = null;
  activeStatus = null;
  initPromise = null;
  ACTIVE_WORLD_CACHE.clear();
  DEFAULT_ARCHETYPE_REGISTRY.clear();
}
