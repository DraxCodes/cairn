/**
 * v2 cosmic addresses: 3D infinite spatial cell grid + object + sector + node + body.
 *
 * Unlike v1's 1D origin-centered shell ordinal (`v1/g`), v2 addresses encode a deterministic
 * 3D cell coordinate `(cx, cy, cz)` and a slot index inside that cell (`v2/cx.cy.cz.slot`),
 * allowing O(1) spatial queries around any point in an infinite universe while keeping every
 * distant or local object directly addressable and visitable.
 *
 * Ladder:
 * - depth 0 (`v2/`)                         -> universe
 * - depth 3 (`v2/cx.cy.cz`)                 -> cell
 * - depth 4 (`v2/cx.cy.cz.slot`)            -> intergalactic object (galaxy, rogue star, BH, mega)
 * - depth 5 (`v2/cx.cy.cz.slot.sector`)     -> sector inside a galaxy
 * - depth 6 (`v2/cx.cy.cz.slot.sector.node`)-> intra-galactic node (system, nebula, BH, SN, mega)
 * - depth 7+ (`...node.body...`)            -> body orbiting/inside a node
 */

import { ancestorAddress, type Address } from '../../frame/address';

export const V2_VERSION = 2;

export const V2_UNIVERSE_DEPTH = 0;
export const V2_CELL_DEPTH = 3;
export const V2_OBJECT_DEPTH = 4;
export const V2_SECTOR_DEPTH = 5;
export const V2_NODE_DEPTH = 6;
export const V2_BODY_DEPTH = 7;

/** Stride in local cells between super-cell hero galaxies (8³ = 512 local cells per super-cell). */
export const SUPER_CELL_STRIDE = 8;

/** Reserved deterministic node index for a galaxy's central supermassive black hole (sector 0). */
export const V2_SMBH_NODE_INDEX = 999_999;

export type V2LevelKind =
  | 'universe'
  | 'cell'
  | 'intergalactic'
  | 'sector'
  | 'node'
  | 'body';

export interface V2CellCoords {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
}

/** Home Milky Way galaxy at the origin cell `(0, 0, 0)`, slot `0`. */
export const V2_HOME_GALAXY_ADDRESS: Address = Object.freeze({
  version: V2_VERSION,
  levels: Object.freeze([0, 0, 0, 0]),
});

/** Sol anchor inside the home Milky Way (`v2/0.0.0.0.0.0`). */
export const V2_SOL_ADDRESS: Address = Object.freeze({
  version: V2_VERSION,
  levels: Object.freeze([0, 0, 0, 0, 0, 0]),
});

export const V2_SOL_ADDRESS_STR = 'v2/0.0.0.0.0.0';

export function isV2Address(address: Address): boolean {
  return address.version === V2_VERSION;
}

export function v2KindOf(address: Address): V2LevelKind {
  const depth = address.levels.length;
  if (depth <= V2_UNIVERSE_DEPTH) return 'universe';
  if (depth <= V2_CELL_DEPTH) return 'cell';
  if (depth === V2_OBJECT_DEPTH) return 'intergalactic';
  if (depth === V2_SECTOR_DEPTH) return 'sector';
  if (depth === V2_NODE_DEPTH) return 'node';
  return 'body';
}

export function v2ObjectAddress(cx: number, cy: number, cz: number, slot: number): Address {
  return {
    version: V2_VERSION,
    levels: [cx | 0, cy | 0, cz | 0, slot | 0],
  };
}

export function v2NodeAddress(objectAddress: Address, sector: number, node: number): Address {
  const obj = v2ObjectOf(objectAddress);
  if (!obj) {
    throw new Error('v2NodeAddress requires a v2 address of at least intergalactic object depth');
  }
  return {
    version: V2_VERSION,
    levels: [...obj.levels, sector | 0, node | 0],
  };
}

export function v2CellOf(address: Address): V2CellCoords | null {
  if (address.version !== V2_VERSION || address.levels.length < V2_CELL_DEPTH) {
    return null;
  }
  const cx = address.levels[0];
  const cy = address.levels[1];
  const cz = address.levels[2];
  if (cx === undefined || cy === undefined || cz === undefined) return null;
  return { cx, cy, cz };
}

export function v2ObjectOf(address: Address): Address | null {
  if (address.version !== V2_VERSION || address.levels.length < V2_OBJECT_DEPTH) {
    return null;
  }
  return ancestorAddress(address, V2_OBJECT_DEPTH);
}

/** Deterministic intra-galactic address for the central supermassive black hole of `objectAddress`. */
export function v2SmbhAddress(objectAddress: Address): Address {
  return v2NodeAddress(objectAddress, 0, V2_SMBH_NODE_INDEX);
}

/** True when `address` points to a galaxy's central supermassive black hole node. */
export function isSmbhAddress(address: Address): boolean {
  return (
    isV2Address(address) &&
    address.levels.length === V2_NODE_DEPTH &&
    address.levels[4] === 0 &&
    address.levels[5] === V2_SMBH_NODE_INDEX
  );
}

/** Deterministic depth-7 address for a body or Point of Interest inside a depth-6 node. */
export function v2BodyAddress(nodeAddress: Address, bodyIndex: number): Address {
  if (!isV2Address(nodeAddress) || nodeAddress.levels.length < V2_NODE_DEPTH) {
    throw new Error('v2BodyAddress requires a v2 address of at least intra-galactic node depth');
  }
  return {
    version: V2_VERSION,
    levels: [...nodeAddress.levels.slice(0, V2_NODE_DEPTH), bodyIndex | 0],
  };
}

/** Parent depth-6 node address for any depth-6+ v2 address, or `null`. */
export function v2NodeOf(address: Address): Address | null {
  if (address.version !== V2_VERSION || address.levels.length < V2_NODE_DEPTH) {
    return null;
  }
  return ancestorAddress(address, V2_NODE_DEPTH);
}

/** Zero-based body/POI index stored at depth 7, or `null`. */
export function v2BodyIndexOf(address: Address): number | null {
  if (address.version !== V2_VERSION || address.levels.length < V2_BODY_DEPTH) {
    return null;
  }
  return address.levels[V2_BODY_DEPTH - 1] ?? null;
}
