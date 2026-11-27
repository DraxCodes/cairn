/**
 * Deterministic v2 names: presentation for a place whose identity is its address.
 *
 * Every name is derived from `(seed, address, kind)` through the same FNV-1a/mulberry32 pair the
 * recipes use, so two clients that agree on the seed agree on what the place is called. Nothing
 * here is persisted or fed back into generation content.
 *
 * The two authored anchors are the exception on purpose: the home galaxy and Sol keep their
 * human names no matter which seed produced the surrounding universe.
 */

import { formatAddress, type Address } from '../../frame/address';
import { fnv1a32 } from '../../lib/hash';
import { createRng, type Rng } from '../../lib/random';
import { DEFAULT_CATALOG_REGISTRY } from '../catalog';
import { ACTIVE_WORLD_CACHE } from '../persistence';
import { isSmbhAddress, v2ObjectOf } from './address';
import type { IntergalacticKind, NodeKind } from './taxonomy';

const MILKY_WAY_ADDRESS_STR = 'v2/0.0.0.0';
const SOL_ADDRESS_STR = 'v2/0.0.0.0.0.0';

/** Pronounceable galaxy roots: hard starts, soft endings, the same shape as v1 galaxy names. */
const GALAXY_ONSETS = [
  'ka',
  've',
  'tor',
  'mel',
  'an',
  'sa',
  'ith',
  'cor',
  'lu',
  'rae',
  'nyx',
  'bel',
  'dra',
  'oth',
  'sel',
  'vae',
  'pha',
  'gre',
  'ul',
  'mar',
  'cy',
  'eos',
  'hal',
  'tol',
  'zar',
  'ume',
  'rei',
  'tha',
  'ori',
  'ves',
] as const;

const GALAXY_CODAS = [
  'ra',
  'nis',
  'th',
  'ius',
  'a',
  'os',
  'eth',
  'ar',
  'un',
  'iel',
  'on',
  'ula',
  'ix',
  'en',
  'or',
  'ath',
  'is',
  'ea',
  'mai',
  'dun',
  'ke',
  'vey',
  'ri',
  'une',
] as const;

const GALAXY_SUFFIXES = [
  '',
  '',
  '',
  ' Major',
  ' Minor',
  ' Prime',
  ' A',
  ' B',
  ' Cluster',
] as const;

/** Rogue stars read as survey catalogue entries: they belong to no galaxy's naming scheme. */
const ROGUE_STAR_PREFIXES = ['RVX', 'ORPH', 'WISP', 'HALO', 'DRIFT'] as const;
/** Free-floating rogue planet survey designations. */
const ROGUE_PLANET_PREFIXES = ['PSO J', 'CFBDSIR', 'OTS', 'WISE J'] as const;

/** Black-hole catalogues echo the real Sgr A* / Gargantua naming convention. */
const BLACK_HOLE_PREFIXES = ['Sgr', 'Gargantua', 'M87', 'Cygnus X', 'TON'] as const;
const BLACK_HOLE_CLASSES = ['A', 'B', 'C', 'D', 'X', 'Z'] as const;

/** Megastructures are numbered installations, not natural objects. */
const MEGASTRUCTURE_PREFIXES = [
  'Vault',
  'Ring',
  'Lattice',
  'Forge',
  'Gate',
  'Array',
  'Spire',
] as const;
const MEGASTRUCTURE_MARKS = [
  'I',
  'II',
  'III',
  'IV',
  'V',
  'VI',
  'VII',
  'VIII',
  'IX',
  'X',
  'XI',
  'XII',
] as const;

/** Star systems read as an observatory catalogue: prefix and a four-digit number. */
const STAR_PREFIXES = [
  'Kepler',
  'Hesper',
  'Vela',
  'Orion',
  'Lyra',
  'Draco',
  'Cygnus',
  'Astra',
  'Tycho',
  'Nova',
  'Helios',
  'Rigel',
] as const;

/** Nebulae are named for what they look like, not for a coordinate. */
const NEBULA_ADJECTIVES = [
  'Veiled',
  'Crimson',
  'Hollow',
  'Silent',
  'Shrouded',
  'Amber',
  'Pale',
  'Broken',
  'Radiant',
  'Frozen',
  'Wandering',
  'Gilded',
] as const;
const NEBULA_NOUNS = [
  'Cradle',
  'Veil',
  'Lantern',
  'Spiral',
  'Throat',
  'Wing',
  'Crown',
  'Halo',
  'Tide',
  'Ember',
  'Maw',
  'Sigh',
] as const;

const SUPERNOVA_LETTERS = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
  'Q',
  'R',
  'S',
  'T',
  'U',
  'V',
  'W',
  'X',
  'Y',
  'Z',
] as const;

function capitalize(word: string): string {
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

function nameRng(seed: string, address: Address, kind: string): Rng {
  return createRng(fnv1a32(`${seed}|${formatAddress(address)}|${kind}|name|v2`));
}

function galaxyName(rng: Rng): string {
  const root = `${capitalize(rng.pick(GALAXY_ONSETS))}${rng.pick(GALAXY_CODAS)}`;
  return `${root}${rng.pick(GALAXY_SUFFIXES)}`;
}

function rogueStarName(rng: Rng): string {
  const prefix = rng.pick(ROGUE_STAR_PREFIXES);
  const ra = String(rng.int(0, 2359)).padStart(4, '0');
  const dec = String(rng.int(0, 8999)).padStart(4, '0');
  const sign = rng.chance(0.5) ? '+' : '-';
  return `${prefix} J${ra}${sign}${dec}`;
}

function blackHoleName(rng: Rng): string {
  return `${rng.pick(BLACK_HOLE_PREFIXES)} ${rng.pick(BLACK_HOLE_CLASSES)}-${rng.int(1, 9999)}`;
}

function megastructureName(rng: Rng): string {
  return `${rng.pick(MEGASTRUCTURE_PREFIXES)} ${rng.pick(MEGASTRUCTURE_MARKS)}-${rng.int(
    10,
    9999,
  )}`;
}

function starSystemName(rng: Rng): string {
  return `${rng.pick(STAR_PREFIXES)}-${rng.int(100, 9999)}`;
}

function nebulaName(rng: Rng): string {
  const adjective = rng.pick(NEBULA_ADJECTIVES);
  const noun = rng.pick(NEBULA_NOUNS);
  return rng.chance(0.5) ? `The ${adjective} ${noun}` : `${adjective} ${noun} Nebula`;
}

function supernovaName(rng: Rng): string {
  const serial = rng.int(1000, 9999);
  return rng.chance(0.4) ? `SN V2-${serial} ${rng.pick(SUPERNOVA_LETTERS)}` : `SN V2-${serial}`;
}

function roguePlanetName(rng: Rng): string {
  const prefix = rng.pick(ROGUE_PLANET_PREFIXES);
  const a = String(rng.int(10, 359)).padStart(3, '0');
  const b = rng.int(10, 99);
  return `${prefix} ${a}+${b}`;
}

/**
 * The displayed name of an intergalactic object. The home galaxy is authored; everything else is
 * named from the seed, the object address, and the classified kind.
 */
export function v2ObjectName(seed: string, address: Address, kind: IntergalacticKind): string {
  const authored = ACTIVE_WORLD_CACHE.intergalacticByAddress(address);
  if (authored) return ACTIVE_WORLD_CACHE.formatDisplayName(authored);
  const catalog = DEFAULT_CATALOG_REGISTRY.intergalacticByAddress(address);
  if (catalog) return catalog.entry.name;

  const formatted = formatAddress(address);
  if (formatted === MILKY_WAY_ADDRESS_STR) return 'Milky Way';
  if (formatted === SOL_ADDRESS_STR) return 'Sol';

  const rng = nameRng(seed, address, kind);
  switch (kind) {
    case 'galaxy':
      return galaxyName(rng);
    case 'rogue-star':
      return rogueStarName(rng);
    case 'black-hole':
      return blackHoleName(rng);
    case 'megastructure':
      return megastructureName(rng);
  }
}

/**
 * The displayed name of an intra-galactic node. Authored and cataloged anchors keep their
 * curated names; procedural nodes are named from `(seed, address, kind)`.
 */
export function v2NodeName(seed: string, address: Address, kind: NodeKind): string {
  const authored = ACTIVE_WORLD_CACHE.nodeByAddr(address);
  if (authored) return ACTIVE_WORLD_CACHE.formatDisplayName(authored);
  const catalog = DEFAULT_CATALOG_REGISTRY.nodeByAddress(address);
  if (catalog) return catalog.entry.name;
  const dbStar = ACTIVE_WORLD_CACHE.catalogStarDetail(address);
  if (dbStar) return dbStar.name ?? `${dbStar.source.toUpperCase()} ${dbStar.sourceId}`;

  const formatted = formatAddress(address);
  if (formatted === SOL_ADDRESS_STR) return 'Sol';
  if (formatted === MILKY_WAY_ADDRESS_STR) return 'Milky Way';

  if (isSmbhAddress(address)) {
    const obj = v2ObjectOf(address);
    if (obj && formatAddress(obj) === MILKY_WAY_ADDRESS_STR) return 'Sagittarius A*';
    return obj ? `${v2ObjectName(seed, obj, 'galaxy')} A*` : 'Sagittarius A*';
  }

  const rng = nameRng(seed, address, kind);
  switch (kind) {
    case 'star-system':
      return starSystemName(rng);
    case 'rogue-star':
      return rogueStarName(rng);
    case 'rogue-planet':
      return roguePlanetName(rng);
    case 'nebula':
      return nebulaName(rng);
    case 'black-hole':
      return blackHoleName(rng);
    case 'supernova':
      return supernovaName(rng);
    case 'megastructure':
      return megastructureName(rng);
  }
}