/**
 * Persistence entry point: selects `RemoteWorldStore` when `/api/world/status` responds,
 * otherwise falls back seamlessly to `IndexedDbWorldStore` (`cairn-world-v1`).
 */

import { formatAddress, type Address } from '../../frame/address';
import { v2ObjectOf } from '../v2/address';
import { DEFAULT_ARCHETYPE_REGISTRY } from './archetypes';
import { IndexedDbWorldStore } from './indexeddb-store';
import { RemoteWorldStore } from './remote-store';
import type { WorldStore, WorldStoreStatus } from './types';
import { ACTIVE_WORLD_CACHE } from './world-cache';

export * from './types';
export * from './catalog-star-binary';
export * from './indexeddb-store';
export * from './remote-store';
export * from './archetypes';
export * from './world-cache';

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

export async function prefetchCatalogStarDetail(address: Address): Promise<void> {
  if (!ACTIVE_WORLD_CACHE.hasCatalogStar(address)) return;
  if (ACTIVE_WORLD_CACHE.catalogStarDetail(address)) return;
  const store = await initWorldStore();
  if (!store.getCatalogStarByAddress) return;
  try {
    const detail = await store.getCatalogStarByAddress(formatAddress(address));
    if (detail) ACTIVE_WORLD_CACHE.setCatalogStarDetail(detail);
  } catch {
    // Graceful non-fatal fallback if offline or pre-restart server.
  }
}

export function resetWorldStoreForTest(): void {
  activeStore = null;
  activeStatus = null;
  initPromise = null;
  ACTIVE_WORLD_CACHE.clear();
  DEFAULT_ARCHETYPE_REGISTRY.clear();
}
