/**
 * v2 infinite 3D spatial cell grid.
 *
 * Divides infinite 3D root space into deterministic cells of width `LOCAL_CELL_SIZE_M` (4 Mpc)
 * and a coarse super-cell tier (`SUPER_CELL_SIZE_M = 32 Mpc`, stride 8) so any camera coordinate
 * anywhere in the universe can query local and ultra-distant neighbours in O(1) without scanning
 * from the origin.
 */

import { formatAddress, type Address } from '../../frame/address';
import { fnv1a32 } from '../../lib/hash';
import { createRng } from '../../lib/random';
import { DEFAULT_CATALOG_REGISTRY } from '../catalog';
import { MPC_M, type RootPosition } from '../layout';
import { ACTIVE_WORLD_CACHE } from '../persistence';
import {
  SUPER_CELL_STRIDE,
  V2_OBJECT_DEPTH,
  V2_VERSION,
  v2CellOf,
  v2ObjectAddress,
  type V2CellCoords,
} from './address';
import {
  blackHoleRecipe,
  galaxyRecipe,
  megastructureRecipe,
  rogueStarRecipe,
} from './recipes';
import {
  classifyIntergalactic,
  type IntergalacticKind,
} from './taxonomy';

/** Width of one local intergalactic cell, metres (4 Mpc). */
export const LOCAL_CELL_SIZE_M = 4 * MPC_M;
/** Width of one deep-field super-cell, metres (32 Mpc). */
export const SUPER_CELL_SIZE_M = LOCAL_CELL_SIZE_M * SUPER_CELL_STRIDE;

export const MIN_OBJECTS_PER_CELL = 1;
export const MAX_OBJECTS_PER_CELL = 3;

export interface SpatialObject {
  readonly address: Address;
  readonly kind: IntergalacticKind;
  readonly position: RootPosition;
  readonly radiusM: number;
  readonly isSuperCellHero: boolean;
}

function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

/**
 * Cell coordinates containing `pos`, centered so `(0, 0, 0)` lies at the middle of cell `(0, 0, 0)`.
 */
export function cellCoordsForPosition(
  pos: RootPosition,
  cellSizeM: number = LOCAL_CELL_SIZE_M,
): V2CellCoords {
  return {
    cx: cleanZero(Math.floor(pos.x / cellSizeM + 0.5)),
    cy: cleanZero(Math.floor(pos.y / cellSizeM + 0.5)),
    cz: cleanZero(Math.floor(pos.z / cellSizeM + 0.5)),
  };
}

export function cellObjectCount(seed: string, cx: number, cy: number, cz: number): number {
  const rng = createRng(fnv1a32(`${seed}|cell|${cx | 0}.${cy | 0}.${cz | 0}|count|v2`));
  return rng.int(MIN_OBJECTS_PER_CELL, MAX_OBJECTS_PER_CELL);
}

function objectRadiusM(seed: string, address: Address, kind: IntergalacticKind): number {
  switch (kind) {
    case 'galaxy':
      return galaxyRecipe(seed, address).radiusM;
    case 'rogue-star':
      return rogueStarRecipe(seed, address).radiusM;
    case 'black-hole':
      return blackHoleRecipe(seed, address).radiusM;
    case 'megastructure':
      return megastructureRecipe(seed, address).radiusM;
  }
}

function slotPositionInCell(
  seed: string,
  cx: number,
  cy: number,
  cz: number,
  slot: number,
): RootPosition {
  const ix = cx | 0;
  const iy = cy | 0;
  const iz = cz | 0;
  const is = slot | 0;

  // Origin anchor: Milky Way (`v2/0.0.0.0`) sits at the root origin `(0, 0, 0)`.
  if (ix === 0 && iy === 0 && iz === 0 && is === 0) {
    return { x: 0, y: 0, z: 0 };
  }

  const address = v2ObjectAddress(ix, iy, iz, is);
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|pos|v2`));
  const jitter = 0.42 * LOCAL_CELL_SIZE_M;

  return {
    x: ix * LOCAL_CELL_SIZE_M + rng.range(-jitter, jitter),
    y: iy * LOCAL_CELL_SIZE_M + rng.range(-jitter, jitter),
    z: iz * LOCAL_CELL_SIZE_M + rng.range(-jitter, jitter),
  };
}

export function cellObjects(
  seed: string,
  cx: number,
  cy: number,
  cz: number,
): readonly SpatialObject[] {
  const ix = cx | 0;
  const iy = cy | 0;
  const iz = cz | 0;
  const count = cellObjectCount(seed, ix, iy, iz);
  const byAddress = new Map<string, SpatialObject>();
  const isHeroCell =
    ix % SUPER_CELL_STRIDE === 0 &&
    iy % SUPER_CELL_STRIDE === 0 &&
    iz % SUPER_CELL_STRIDE === 0;

  // Layer 0: deterministic procedural objects
  for (let slot = 0; slot < count; slot += 1) {
    const address = v2ObjectAddress(ix, iy, iz, slot);
    const kind = classifyIntergalactic(seed, address);
    byAddress.set(formatAddress(address), {
      address,
      kind,
      position: slotPositionInCell(seed, ix, iy, iz, slot),
      radiusM: objectRadiusM(seed, address, kind),
      isSuperCellHero: isHeroCell && slot === 0,
    });
  }

  // Layer 1: real-world astronomical catalog entries in this cell
  for (const cat of DEFAULT_CATALOG_REGISTRY.intergalacticObjectsInCell(ix, iy, iz)) {
    byAddress.set(cat.addressStr, {
      address: cat.address,
      kind: cat.entry.kind,
      position: cat.position,
      radiusM: cat.radiusM,
      isSuperCellHero: false,
    });
  }

  // Layer 2: persistent authored objects / sparse overrides in this cell
  for (const auth of ACTIVE_WORLD_CACHE.intergalacticInCell(ix, iy, iz)) {
    const pos = ACTIVE_WORLD_CACHE.rootPositionForObject({
      version: V2_VERSION,
      levels: auth.address
        .replace(/^v\d+\//, '')
        .split('.')
        .map(Number),
    });
    if (!pos) continue;
    const parts = auth.address.replace(/^v\d+\//, '').split('.').map(Number);
    if (parts.length < V2_OBJECT_DEPTH || parts.some((n) => !Number.isFinite(n))) continue;
    const addr: Address = { version: V2_VERSION, levels: parts.slice(0, V2_OBJECT_DEPTH) };
    const existing = byAddress.get(auth.address);
    byAddress.set(auth.address, {
      address: addr,
      kind: auth.kind as IntergalacticKind,
      position: pos,
      radiusM: ACTIVE_WORLD_CACHE.radiusForEntity(auth),
      isSuperCellHero: existing?.isSuperCellHero ?? false,
    });
  }

  return [...byAddress.values()];
}

/**
 * O(1) root-frame position of any v2 intergalactic object (`v2/cx.cy.cz.slot`).
 * Checks Layer 2 (Authored) -> Layer 1 (Catalog) -> Layer 0 (Procedural).
 */
export function objectPositionV2(seed: string, objectAddress: Address): RootPosition | null {
  if (objectAddress.version !== V2_VERSION || objectAddress.levels.length < V2_OBJECT_DEPTH) {
    return null;
  }
  const authoredPos = ACTIVE_WORLD_CACHE.rootPositionForObject(objectAddress);
  if (authoredPos) return authoredPos;

  const catalogObj = DEFAULT_CATALOG_REGISTRY.intergalacticByAddress(objectAddress);
  if (catalogObj) return catalogObj.position;

  const cell = v2CellOf(objectAddress);
  const slot = objectAddress.levels[3];
  if (!cell || slot === undefined || slot < 0) return null;

  const count = cellObjectCount(seed, cell.cx, cell.cy, cell.cz);
  if (slot >= count) return null;

  return slotPositionInCell(seed, cell.cx, cell.cy, cell.cz, slot);
}

/**
 * Query all intergalactic objects in the local cubic cell neighbourhood around `cameraPos`.
 * Runs in O(radiusCells³) regardless of how far `cameraPos` is from the root origin.
 */
export function queryLocalField(
  seed: string,
  cameraPos: RootPosition,
  radiusCells: number,
): SpatialObject[] {
  const r = Math.max(0, Math.floor(radiusCells));
  const center = cellCoordsForPosition(cameraPos, LOCAL_CELL_SIZE_M);
  const out: SpatialObject[] = [];

  for (let dx = -r; dx <= r; dx += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        const items = cellObjects(seed, center.cx + dx, center.cy + dy, center.cz + dz);
        for (const item of items) {
          out.push(item);
        }
      }
    }
  }
  return out;
}

/**
 * Query super-cell hero galaxies around `cameraPos` for ultra-distant deep-field rendering.
 * Any hero cell whose local coordinates fall within `excludeLocalRadiusCells` of `cameraPos`
 * is skipped so combining `queryLocalField` and `queryDeepField` never double-counts.
 */
export function queryDeepField(
  seed: string,
  cameraPos: RootPosition,
  radiusSuperCells: number,
  excludeLocalRadiusCells: number = 0,
): SpatialObject[] {
  const rs = Math.max(0, Math.floor(radiusSuperCells));
  const localCenter = cellCoordsForPosition(cameraPos, LOCAL_CELL_SIZE_M);
  const superCenter = cellCoordsForPosition(cameraPos, SUPER_CELL_SIZE_M);
  const hasExclusion = excludeLocalRadiusCells >= 0;
  const ex = Math.floor(excludeLocalRadiusCells);
  const out: SpatialObject[] = [];

  for (let dx = -rs; dx <= rs; dx += 1) {
    for (let dy = -rs; dy <= rs; dy += 1) {
      for (let dz = -rs; dz <= rs; dz += 1) {
        const cx = (superCenter.cx + dx) * SUPER_CELL_STRIDE;
        const cy = (superCenter.cy + dy) * SUPER_CELL_STRIDE;
        const cz = (superCenter.cz + dz) * SUPER_CELL_STRIDE;

        if (
          hasExclusion &&
          Math.abs(cx - localCenter.cx) <= ex &&
          Math.abs(cy - localCenter.cy) <= ex &&
          Math.abs(cz - localCenter.cz) <= ex
        ) {
          continue;
        }

        const address = v2ObjectAddress(cx, cy, cz, 0);
        out.push({
          address,
          kind: 'galaxy',
          position: slotPositionInCell(seed, cx, cy, cz, 0),
          radiusM: galaxyRecipe(seed, address).radiusM,
          isSuperCellHero: true,
        });
      }
    }
  }
  return out;
}
