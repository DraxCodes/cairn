/**
 * v2 cosmic and sci-fi taxonomy.
 *
 * Intergalactic objects (depth 4) and intra-galactic nodes (depth 6) both support
 * astrophysical phenomena and grounded hard-sci-fi megastructures.
 */

import { formatAddress, type Address } from '../../frame/address';
import { fnv1a32 } from '../../lib/hash';
import { createRng } from '../../lib/random';
import {
  SUPER_CELL_STRIDE,
  V2_SOL_ADDRESS_STR,
  isV2Address,
  v2CellOf,
  v2ObjectOf,
} from './address';

export type IntergalacticKind = 'galaxy' | 'rogue-star' | 'black-hole' | 'megastructure';

export type NodeKind = 'star-system' | 'black-hole' | 'nebula' | 'supernova' | 'megastructure';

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
  if (isSuperCellHeroAddress(obj)) return 'galaxy';

  const rng = createRng(fnv1a32(`${seed}|${formatAddress(obj)}|ig-kind|v2`));
  const roll = rng.next();
  if (roll < 0.94) return 'galaxy';
  if (roll < 0.97) return 'rogue-star';
  if (roll < 0.99) return 'black-hole';
  return 'megastructure';
}

export function classifyNode(seed: string, nodeAddress: Address): NodeKind {
  if (formatAddress(nodeAddress) === V2_SOL_ADDRESS_STR) return 'star-system';

  const rng = createRng(fnv1a32(`${seed}|${formatAddress(nodeAddress)}|node-kind|v2`));
  const roll = rng.next();
  if (roll < 0.972) return 'star-system';
  if (roll < 0.984) return 'nebula';
  if (roll < 0.992) return 'black-hole';
  if (roll < 0.996) return 'supernova';
  return 'megastructure';
}
