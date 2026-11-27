/**
 * v2 cosmic and sci-fi taxonomy.
 *
 * Intergalactic objects (depth 4) and intra-galactic nodes (depth 6) both support
 * astrophysical phenomena and grounded hard-sci-fi megastructures.
 */

import { formatAddress, type Address } from '../../frame/address';
import { fnv1a32 } from '../../lib/hash';
import { createRng } from '../../lib/random';
import { DEFAULT_CATALOG_REGISTRY } from '../catalog';
import { ACTIVE_WORLD_CACHE } from '../persistence';
import {
  SUPER_CELL_STRIDE,
  V2_SOL_ADDRESS_STR,
  isSmbhAddress,
  isV2Address,
  v2CellOf,
  v2ObjectOf,
} from './address';

export type IntergalacticKind = 'galaxy' | 'rogue-star' | 'black-hole' | 'megastructure';

export type NodeKind =
  | 'star-system'
  | 'rogue-star'
  | 'rogue-planet'
  | 'black-hole'
  | 'nebula'
  | 'supernova'
  | 'megastructure';

/**
 * Tunable intra-galactic node classification weights (`1 - sum` resolves to `'star-system'`).
 * Raising nebula / supernova / rogue weights densifies flyby scenery along transit corridors.
 */
export const GALAXY_NODE_WEIGHTS = {
  nebula: 0.045,
  rogueStar: 0.015,
  roguePlanet: 0.012,
  blackHole: 0.008,
  supernova: 0.005,
  megastructure: 0.005,
} as const;

export type GalaxyMorphology =
  | 'spiral'
  | 'barred-spiral'
  | 'elliptical'
  | 'lenticular'
  | 'irregular'
  | 'ring';

export type NebulaMorphology =
  | 'diffuse'
  | 'pillars'
  | 'planetary'
  | 'bipolar'
  | 'filament'
  | 'reflection'
  | 'crab'
  | 'horsehead'
  | 'hand-of-god'
  | 'rosette'
  | 'cats-eye'
  | 'witch-head';

export type MegastructureKind =
  | 'dyson-swarm'
  | 'dyson-sphere'
  | 'ringworld'
  | 'gate'
  | 'derelict-array';

export type MegaStyle = 'hard-scifi' | 'forerunner' | 'cyber-circuit' | 'crystalline';

export type BlackHoleDiskStyle =
  | 'thin-keplerian'
  | 'blazar-quasar'
  | 'sgr-a-dim'
  | 'tidal-disruption';

/**
 * Super-cell hero anchors are placed on every `SUPER_CELL_STRIDE` grid intersection at slot 0.
 * They are always galaxies so ultra-distant deep-field sampling renders continuous large-scale
 * galactic structure without gaps.
 */
export function isSuperCellHeroAddress(address: Address): boolean {
  if (!isV2Address(address)) return false;
  const obj = v2ObjectOf(address);
  if (!obj) return false;
  const cell = v2CellOf(obj);
  if (!cell) return false;
  const slot = obj.levels[3];
  return (
    slot === 0 &&
    cell.cx % SUPER_CELL_STRIDE === 0 &&
    cell.cy % SUPER_CELL_STRIDE === 0 &&
    cell.cz % SUPER_CELL_STRIDE === 0
  );
}

export function classifyIntergalactic(seed: string, objectAddress: Address): IntergalacticKind {
  const obj = v2ObjectOf(objectAddress) ?? objectAddress;
  const authored = ACTIVE_WORLD_CACHE.intergalacticByAddress(obj);
  if (authored) return authored.kind as IntergalacticKind;
  const catalog = DEFAULT_CATALOG_REGISTRY.intergalacticByAddress(obj);
  if (catalog) return catalog.entry.kind;
  if (isSuperCellHeroAddress(obj)) return 'galaxy';

  const rng = createRng(fnv1a32(`${seed}|${formatAddress(obj)}|ig-kind|v2`));
  const roll = rng.next();
  if (roll < 0.94) return 'galaxy';
  if (roll < 0.97) return 'rogue-star';
  if (roll < 0.99) return 'black-hole';
  return 'megastructure';
}

export function classifyNode(seed: string, nodeAddress: Address): NodeKind {
  const authored = ACTIVE_WORLD_CACHE.nodeByAddr(nodeAddress);
  if (authored) return authored.kind as NodeKind;
  if (ACTIVE_WORLD_CACHE.hasCatalogStar(nodeAddress)) return 'star-system';
  const catalog = DEFAULT_CATALOG_REGISTRY.nodeByAddress(nodeAddress);
  if (catalog) return catalog.entry.kind;
  if (formatAddress(nodeAddress) === V2_SOL_ADDRESS_STR) return 'star-system';
  if (isSmbhAddress(nodeAddress)) return 'black-hole';

  const rng = createRng(fnv1a32(`${seed}|${formatAddress(nodeAddress)}|node-kind|v2`));
  const roll = rng.next();
  let cursor = GALAXY_NODE_WEIGHTS.nebula;
  if (roll < cursor) return 'nebula';
  cursor += GALAXY_NODE_WEIGHTS.rogueStar;
  if (roll < cursor) return 'rogue-star';
  cursor += GALAXY_NODE_WEIGHTS.roguePlanet;
  if (roll < cursor) return 'rogue-planet';
  cursor += GALAXY_NODE_WEIGHTS.blackHole;
  if (roll < cursor) return 'black-hole';
  cursor += GALAXY_NODE_WEIGHTS.supernova;
  if (roll < cursor) return 'supernova';
  cursor += GALAXY_NODE_WEIGHTS.megastructure;
  if (roll < cursor) return 'megastructure';
  return 'star-system';
}
