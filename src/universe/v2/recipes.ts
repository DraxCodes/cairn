/**
 * Lightweight celestial-lab-compatible parameter contracts (`Recipe`s) for v2 objects.
 *
 * Colors are stored as linear `[r, g, b]` tuples in `[0, 1]` so WebGPU uniform/instance buffers
 * consume them directly without hex parsing on the render path.
 */

import { formatAddress, type Address } from '../../frame/address';
import { fnv1a32 } from '../../lib/hash';
import { createRng, type Rng } from '../../lib/random';
import { GALAXY_RADIUS_MAX_M, GALAXY_RADIUS_MIN_M } from '../../render/scale';
import { DEFAULT_CATALOG_REGISTRY } from '../catalog';
import { ACTIVE_WORLD_CACHE } from '../persistence';
import { AU_M } from '../system';
import { LY_M } from '../disc';
import { isSmbhAddress, v2ObjectOf, isV2Address } from './address';
import {
  isSuperCellHeroAddress,
  type BlackHoleDiskStyle,
  type GalaxyMorphology,
  type MegaStyle,
  type MegastructureKind,
  type NebulaMorphology,
} from './taxonomy';

export type Rgb = readonly [number, number, number];

export interface GalaxyOrientation {
  readonly tiltRad: number;
  readonly yawRad: number;
  readonly rollRad: number;
}

export interface GalaxyRecipe {
  readonly morphology: GalaxyMorphology;
  readonly radiusM: number;
  readonly diskThicknessFraction: number;
  readonly armCount: number;
  readonly armAsymmetry: number;
  readonly spiralPitch: number;
  readonly armSpread: number;
  readonly armNoise: number;
  readonly voidClearance: number;
  readonly barStrength: number;
  readonly barLength: number;
  readonly bulgeRadius: number;
  readonly bulgeDensity: number;
  readonly bulgeFlattening: number;
  readonly haloFraction: number;
  readonly dustOpacity: number;
  readonly emissionOpacity: number;
  readonly hiiDensity: number;
  readonly coreColor: Rgb;
  readonly midDiskColor: Rgb;
  readonly outerArmColor: Rgb;
  readonly hiiColor: Rgb;
  readonly dustColor: Rgb;
  readonly orientation: GalaxyOrientation;
  readonly smbhEnabled: boolean;
  readonly smbhMassScale: number;
  readonly smbhJetStrength: number;
}

export interface NebulaRecipe {
  readonly morphology: NebulaMorphology;
  readonly radiusM: number;
  readonly cavityRadius: number;
  readonly noiseScale: number;
  readonly warpStrength: number;
  readonly gasDensity: number;
  readonly dustDensity: number;
  readonly innerColor: Rgb;
  readonly midColor: Rgb;
  readonly outerColor: Rgb;
  readonly dustColor: Rgb;
}

export interface BlackHoleRecipe {
  readonly massScale: number;
  readonly radiusM: number;
  readonly spin: number;
  readonly diskStyle: BlackHoleDiskStyle;
  readonly accretionOpacity: number;
  readonly accretionRadius: number;
  readonly innerColor: Rgb;
  readonly outerColor: Rgb;
  readonly jetStrength: number;
  readonly inclinationRad: number;
}

export interface SupernovaRecipe {
  readonly phase: number;
  readonly radiusM: number;
  readonly coreColor: Rgb;
  readonly shellColor: Rgb;
}

export interface MegastructureRecipe {
  readonly kind: MegastructureKind;
  readonly style: MegaStyle;
  readonly radiusM: number;
  readonly metalColor: Rgb;
  readonly emissiveColor: Rgb;
  readonly hostStarTempK: number;
}

export interface RogueStarRecipe {
  readonly tempK: number;
  readonly radiusM: number;
  readonly luminosity: number;
  readonly color: Rgb;
}

export interface RoguePlanetRecipe {
  readonly radiusM: number;
  readonly baseColor: Rgb;
  readonly bandColor: Rgb;
  readonly glowColor: Rgb;
  readonly ringOpacity: number;
  readonly ringTiltRad: number;
  readonly axialTiltRad: number;
  readonly thermalGlow: number;
}

function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexLinear(hex: string): Rgb {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [srgbChannelToLinear(r), srgbChannelToLinear(g), srgbChannelToLinear(b)];
}

function jitterRgb(rng: Rng, base: Rgb, amount: number): Rgb {
  const clamp01 = (v: number): number => Math.max(0.01, Math.min(1, v));
  return [
    clamp01(base[0] + rng.range(-amount, amount)),
    clamp01(base[1] + rng.range(-amount, amount)),
    clamp01(base[2] + rng.range(-amount, amount)),
  ];
}

const CORE_PALETTES: readonly Rgb[] = [
  hexLinear('#ffdfaa'),
  hexLinear('#ffd296'),
  hexLinear('#ffe6c4'),
  hexLinear('#ffc880'),
];

const ARM_PALETTES: readonly Rgb[] = [
  hexLinear('#7cb2f0'),
  hexLinear('#92c0f5'),
  hexLinear('#adcdf7'),
  hexLinear('#9ad4d4'),
  hexLinear('#bfc8f2'),
];

const HII_PALETTES: readonly Rgb[] = [
  hexLinear('#ff4c7a'),
  hexLinear('#ff6896'),
  hexLinear('#ff5252'),
];

const HOME_GALAXY_CORE_COLOR = hexLinear('#fff0d6');
const HOME_GALAXY_MID_COLOR = hexLinear('#ebd3b2');
const HOME_GALAXY_ARM_COLOR = hexLinear('#9fc2f2');
const HOME_GALAXY_HII_COLOR = hexLinear('#ff4d88');
const HOME_GALAXY_DUST_COLOR = hexLinear('#1a0d08');
const DEFAULT_GALAXY_DUST_COLOR = hexLinear('#140805');

const NEBULA_PALETTES: readonly [Rgb, Rgb, Rgb][] = [
  [hexLinear('#1ad4ff'), hexLinear('#ff7d26'), hexLinear('#a82218')],
  [hexLinear('#5ce1e6'), hexLinear('#a66cff'), hexLinear('#ff4d8d')],
  [hexLinear('#ffd166'), hexLinear('#ef476f'), hexLinear('#5e239d')],
  [hexLinear('#7ae582'), hexLinear('#00a5cf'), hexLinear('#004e64')],
];
const NEBULA_DUST_COLOR = hexLinear('#140804');

const BH_BLAZAR_INNER_COLOR = hexLinear('#d9f2ff');
const BH_WARM_INNER_COLOR = hexLinear('#fff0c8');
const BH_BLAZAR_OUTER_COLOR = hexLinear('#4f86ff');
const BH_WARM_OUTER_COLOR = hexLinear('#ff6a1a');

const SUPERNOVA_CORE_COLOR = hexLinear('#e6f7ff');
const SUPERNOVA_SHELL_PALETTES: readonly Rgb[] = [
  hexLinear('#ff6b35'),
  hexLinear('#3ec5ff'),
  hexLinear('#ff4c98'),
];

const MEGA_METAL_BY_STYLE: Record<MegaStyle, Rgb> = {
  'hard-scifi': hexLinear('#6b7888'),
  forerunner: hexLinear('#9aa8b8'),
  'cyber-circuit': hexLinear('#2a323d'),
  crystalline: hexLinear('#7fa9c9'),
};
const MEGA_EMISSIVE_BY_STYLE: Record<MegaStyle, Rgb> = {
  'hard-scifi': hexLinear('#ffaa44'),
  forerunner: hexLinear('#38d9ff'),
  'cyber-circuit': hexLinear('#00ffaa'),
  crystalline: hexLinear('#c77dff'),
};

const ROGUE_STAR_COLORS = {
  hot: hexLinear('#9fc4ff'),
  warmWhite: hexLinear('#eef4ff'),
  yellow: hexLinear('#ffe8b8'),
  cool: hexLinear('#ffb47a'),
} as const;

const ROGUE_PLANET_PALETTES: readonly [Rgb, Rgb, Rgb][] = [
  [hexLinear('#2f3f58'), hexLinear('#536d8e'), hexLinear('#b84522')],
  [hexLinear('#3a324d'), hexLinear('#6e5c82'), hexLinear('#c96a38')],
  [hexLinear('#263d3f'), hexLinear('#496f73'), hexLinear('#6ea8ff')],
  [hexLinear('#47352e'), hexLinear('#7d5e4e'), hexLinear('#d95a2b')],
];

const NEBULA_MORPHOLOGIES: readonly NebulaMorphology[] = [
  'diffuse',
  'pillars',
  'planetary',
  'bipolar',
  'filament',
  'reflection',
  'crab',
  'horsehead',
  'hand-of-god',
  'rosette',
  'cats-eye',
  'witch-head',
];

const MEGASTRUCTURE_KINDS: readonly MegastructureKind[] = [
  'dyson-swarm',
  'dyson-sphere',
  'ringworld',
  'gate',
  'derelict-array',
];

const MEGA_STYLES: readonly MegaStyle[] = [
  'hard-scifi',
  'forerunner',
  'cyber-circuit',
  'crystalline',
];

const BLACK_HOLE_STYLES: readonly BlackHoleDiskStyle[] = [
  'thin-keplerian',
  'blazar-quasar',
  'sgr-a-dim',
  'tidal-disruption',
];

function isHomeGalaxy(address: Address): boolean {
  if (!isV2Address(address) || address.levels.length < 4) return false;
  return (
    address.levels[0] === 0 &&
    address.levels[1] === 0 &&
    address.levels[2] === 0 &&
    address.levels[3] === 0
  );
}

function drawGalaxyMorphology(rng: Rng): GalaxyMorphology {
  const u = rng.next();
  if (u < 0.45) return 'spiral';
  if (u < 0.70) return 'barred-spiral';
  if (u < 0.84) return 'elliptical';
  if (u < 0.92) return 'lenticular';
  if (u < 0.97) return 'irregular';
  return 'ring';
}

function applyRecipeOverrides<T extends object>(
  base: T,
  catalogPatch?: Partial<T> | null,
  authoredPatch?: Partial<T> | null,
): T {
  if (!catalogPatch && !authoredPatch) return base;
  return {
    ...base,
    ...(catalogPatch ?? {}),
    ...(authoredPatch ?? {}),
  };
}

function authoredEntityFor(address: Address) {
  return address.levels.length <= 4
    ? ACTIVE_WORLD_CACHE.intergalacticByAddress(address)
    : ACTIVE_WORLD_CACHE.nodeByAddr(address);
}

function authoredPayloadFor(address: Address): Record<string, unknown> | null {
  return (authoredEntityFor(address)?.payload as Record<string, unknown> | undefined) ?? null;
}

function authoredRadiusM(
  payload: Record<string, unknown> | null,
  recipeRadiusM?: number,
): number | undefined {
  if (typeof recipeRadiusM === 'number' && Number.isFinite(recipeRadiusM) && recipeRadiusM > 0) {
    return recipeRadiusM;
  }
  if (!payload) return undefined;
  const radiusM = payload.radiusM;
  if (typeof radiusM === 'number' && Number.isFinite(radiusM) && radiusM > 0) {
    return radiusM;
  }
  const radiusLy = payload.radiusLy;
  if (typeof radiusLy === 'number' && Number.isFinite(radiusLy) && radiusLy > 0) {
    return radiusLy * LY_M;
  }
  return undefined;
}

function resolveRecipePatchWithRadius<T extends { readonly radiusM?: number }>(
  payload: Record<string, unknown> | null,
  rawPatch: Partial<T> | null,
): Partial<T> | null {
  const resolvedRadiusM = authoredRadiusM(payload, rawPatch?.radiusM);
  if (!rawPatch && resolvedRadiusM === undefined) return null;
  return {
    ...(rawPatch ?? {}),
    ...(resolvedRadiusM !== undefined ? { radiusM: resolvedRadiusM } : {}),
  } as Partial<T>;
}

function diversifyOpenNgcNebula(
  rng: Rng,
  rawAuthPatch: Partial<NebulaRecipe>,
  authPatch: Partial<NebulaRecipe>,
  radLy: number,
): Partial<NebulaRecipe> {
  const baseMorph = rawAuthPatch.morphology ?? 'diffuse';
  let morphology: NebulaMorphology = baseMorph;
  let palettes = OPENNGC_DIFFUSE_PALETTES;
  let cavityRange: readonly [number, number] = [0.16, 0.34];
  let noiseRange: readonly [number, number] = [1.8, 3.2];
  let warpRange: readonly [number, number] = [0.55, 1.1];
  let gasRange: readonly [number, number] = [1.1, 1.55];
  let dustRange: readonly [number, number] = [0.75, 1.45];

  if (baseMorph === 'planetary') {
    const roll = rng.next();
    morphology = roll < 0.58 ? 'planetary' : roll < 0.82 ? 'cats-eye' : 'bipolar';
    palettes = OPENNGC_PLANETARY_PALETTES;
    cavityRange = [0.26, 0.48];
    noiseRange = [2.1, 3.4];
    warpRange = [0.45, 0.95];
    gasRange = [1.1, 1.45];
    dustRange = morphology === 'bipolar' ? [0.65, 1.15] : [0.18, 0.42];
  } else if (baseMorph === 'reflection') {
    morphology = rng.chance(0.68) ? 'reflection' : 'witch-head';
    palettes = OPENNGC_REFLECTION_PALETTES;
    cavityRange = [0.14, 0.28];
    noiseRange = [1.9, 3.1];
    warpRange = [0.55, 1.05];
    gasRange = [1.0, 1.35];
    dustRange = [0.65, 1.15];
  } else if (baseMorph === 'diffuse') {
    const roll = rng.next();
    if (roll >= 0.62 && roll < 0.82 && radLy >= 6) {
      morphology = 'pillars';
    } else if (roll >= 0.82 && radLy >= 8) {
      morphology = 'rosette';
      cavityRange = [0.32, 0.44];
    }
  } else {
    return authPatch;
  }

  const [cA, cB, cC] = rng.pick(palettes);
  return {
    ...authPatch,
    morphology,
    cavityRadius: rng.range(cavityRange[0], cavityRange[1]),
    noiseScale: rng.range(noiseRange[0], noiseRange[1]),
    warpStrength: rng.range(warpRange[0], warpRange[1]),
    gasDensity: rng.range(gasRange[0], gasRange[1]),
    dustDensity: rng.range(dustRange[0], dustRange[1]),
    innerColor: jitterRgb(rng, cA, 0.04),
    midColor: jitterRgb(rng, cB, 0.04),
    outerColor: jitterRgb(rng, cC, 0.04),
  };
}

const OPENNGC_PLANETARY_PALETTES: readonly [Rgb, Rgb, Rgb][] = [
  [hexLinear('#3de0ff'), hexLinear('#f2b85c'), hexLinear('#f54752')],
  [hexLinear('#47f2e1'), hexLinear('#4ea8ff'), hexLinear('#e6457a')],
  [hexLinear('#8cd4ff'), hexLinear('#a86eff'), hexLinear('#ff528f')],
  [hexLinear('#3cf0c5'), hexLinear('#ffd166'), hexLinear('#d6384f')],
];

const OPENNGC_REFLECTION_PALETTES: readonly [Rgb, Rgb, Rgb][] = [
  [hexLinear('#8fd6ff'), hexLinear('#4d94f5'), hexLinear('#24428a')],
  [hexLinear('#a8e0ff'), hexLinear('#6688cc'), hexLinear('#2d3359')],
  [hexLinear('#7cc2ff'), hexLinear('#e6b366'), hexLinear('#45527a')],
];

const OPENNGC_DIFFUSE_PALETTES: readonly [Rgb, Rgb, Rgb][] = [
  [hexLinear('#61d6ff'), hexLinear('#ff5c99'), hexLinear('#ad2942')],
  [hexLinear('#40d1ff'), hexLinear('#ff8538'), hexLinear('#ad2e24')],
  [hexLinear('#f2a6d1'), hexLinear('#ff527a'), hexLinear('#a32447')],
  [hexLinear('#3bd9eb'), hexLinear('#eb9938'), hexLinear('#8a2b1c')],
  [hexLinear('#ff668a'), hexLinear('#d9384d'), hexLinear('#6b1729')],
];

export function galaxyRecipe(seed: string, objectAddress: Address): GalaxyRecipe {
  const obj = v2ObjectOf(objectAddress) ?? objectAddress;
  const catalogPatch = DEFAULT_CATALOG_REGISTRY.intergalacticByAddress(obj)?.entry.galaxyRecipe;
  const authoredEntity = ACTIVE_WORLD_CACHE.intergalacticByAddress(obj);
  const authoredPatch = (authoredEntity?.payload?.galaxyRecipe ?? null) as
    | (Partial<GalaxyRecipe> & { readonly orientation?: Partial<GalaxyOrientation> })
    | null;

  const mergeGalaxy = (base: GalaxyRecipe): GalaxyRecipe => {
    if (!catalogPatch && !authoredPatch) return base;
    return {
      ...base,
      ...(catalogPatch ?? {}),
      ...(authoredPatch ?? {}),
      orientation: {
        ...base.orientation,
        ...(catalogPatch?.orientation ?? {}),
        ...(authoredPatch?.orientation ?? {}),
      },
    };
  };

  if (isHomeGalaxy(obj)) {
    return mergeGalaxy({
      morphology: 'barred-spiral',
      radiusM: 5.0e20,
      diskThicknessFraction: 0.055,
      armCount: 4,
      armAsymmetry: 0.10,
      spiralPitch: 3.05,
      armSpread: 0.42,
      armNoise: 0.42,
      voidClearance: 0.74,
      barStrength: 0.74,
      barLength: 0.36,
      bulgeRadius: 0.19,
      bulgeDensity: 0.38,
      bulgeFlattening: 0.55,
      haloFraction: 0.09,
      dustOpacity: 0.92,
      emissionOpacity: 0.92,
      hiiDensity: 0.62,
      coreColor: HOME_GALAXY_CORE_COLOR,
      midDiskColor: HOME_GALAXY_MID_COLOR,
      outerArmColor: HOME_GALAXY_ARM_COLOR,
      hiiColor: HOME_GALAXY_HII_COLOR,
      dustColor: HOME_GALAXY_DUST_COLOR,
      orientation: {
        tiltRad: (-30 * Math.PI) / 180,
        yawRad: 0.35,
        rollRad: 0,
      },
      smbhEnabled: true,
      smbhMassScale: 1.0,
      smbhJetStrength: 0.05,
    });
  }

  const rng = createRng(fnv1a32(`${seed}|${formatAddress(obj)}|galaxy-recipe|v2`));
  const hero = isSuperCellHeroAddress(obj);
  const morphology = drawGalaxyMorphology(rng);

  // Super-cell heroes skew toward massive deep-field galaxies (4.5e20..9.5e20 m).
  const radiusM = hero
    ? rng.range(4.5e20, 9.5e20)
    : GALAXY_RADIUS_MIN_M +
      (GALAXY_RADIUS_MAX_M - GALAXY_RADIUS_MIN_M) * Math.pow(rng.next(), 0.72);

  let armCount = 0;
  if (morphology === 'spiral' || morphology === 'barred-spiral') {
    armCount = rng.pick([2, 2, 3, 4, 5]);
  }

  const barStrength =
    morphology === 'barred-spiral'
      ? rng.range(0.35, 0.85)
      : morphology === 'spiral'
        ? rng.range(0.0, 0.18)
        : 0;

  const bulgeRadius =
    morphology === 'elliptical'
      ? rng.range(0.45, 0.72)
      : morphology === 'lenticular'
        ? rng.range(0.28, 0.42)
        : rng.range(0.14, 0.28);

  const bulgeDensity =
    morphology === 'elliptical'
      ? rng.range(0.65, 0.95)
      : morphology === 'lenticular'
        ? rng.range(0.4, 0.65)
        : rng.range(0.2, 0.45);

  const coreBase = rng.pick(CORE_PALETTES);
  const armBase =
    morphology === 'elliptical' || morphology === 'lenticular'
      ? coreBase
      : rng.pick(ARM_PALETTES);

  const tiltRad = Math.acos(rng.range(-1, 1)) - Math.PI / 2;
  const yawRad = rng.range(0, Math.PI * 2);
  const rollRad = rng.range(0, Math.PI * 2);

  return mergeGalaxy({
    morphology,
    radiusM,
    diskThicknessFraction:
      morphology === 'elliptical' ? rng.range(0.35, 0.7) : rng.range(0.03, 0.09),
    armCount,
    armAsymmetry: morphology === 'irregular' ? rng.range(0.45, 0.9) : rng.range(0, 0.28),
    spiralPitch: rng.range(1.9, 3.6),
    armSpread: rng.range(0.32, 0.68),
    armNoise: morphology === 'irregular' ? rng.range(0.55, 0.95) : rng.range(0.18, 0.45),
    voidClearance: rng.range(0.45, 0.85),
    barStrength,
    barLength: barStrength > 0 ? rng.range(0.18, 0.36) : 0,
    bulgeRadius,
    bulgeDensity,
    bulgeFlattening:
      morphology === 'elliptical' ? rng.range(0.62, 0.95) : rng.range(0.42, 0.65),
    haloFraction: rng.range(0.06, 0.18),
    dustOpacity:
      morphology === 'elliptical'
        ? rng.range(0.05, 0.2)
        : morphology === 'lenticular'
          ? rng.range(0.25, 0.55)
          : rng.range(0.55, 0.95),
    emissionOpacity:
      morphology === 'elliptical' ? rng.range(0.08, 0.25) : rng.range(0.45, 0.9),
    hiiDensity:
      morphology === 'elliptical' || morphology === 'lenticular'
        ? rng.range(0.02, 0.12)
        : rng.range(0.35, 0.85),
    coreColor: jitterRgb(rng, coreBase, 0.06),
    midDiskColor: jitterRgb(rng, [coreBase[0] * 0.85, coreBase[1] * 0.78, coreBase[2] * 0.72], 0.08),
    outerArmColor: jitterRgb(rng, armBase, 0.08),
    hiiColor: jitterRgb(rng, rng.pick(HII_PALETTES), 0.06),
    dustColor: DEFAULT_GALAXY_DUST_COLOR,
    orientation: { tiltRad, yawRad, rollRad },
    smbhEnabled: rng.chance(0.88),
    smbhMassScale: rng.range(0.5, 2.8),
    smbhJetStrength: rng.chance(0.18) ? rng.range(0.25, 0.95) : rng.range(0.0, 0.1),
  });
}

export function nebulaRecipe(seed: string, address: Address): NebulaRecipe {
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|nebula-recipe|v2`));
  const morphology = rng.pick(NEBULA_MORPHOLOGIES);
  const [innerColor, midColor, outerColor] = rng.pick(NEBULA_PALETTES);
  // Astrophysical scale hierarchy: compact planetary/SN shells stay small (~0.6-3.5 ly)
  // so they stay sub-resolution at galaxy scale, while diffuse/filament clouds span 12-42 ly.
  const radiusLy =
    morphology === 'planetary' ||
    morphology === 'cats-eye' ||
    morphology === 'bipolar' ||
    morphology === 'crab'
      ? rng.range(0.6, 3.5)
      : morphology === 'pillars' ||
          morphology === 'horsehead' ||
          morphology === 'hand-of-god' ||
          morphology === 'rosette'
        ? rng.range(4, 18)
        : rng.range(12, 42);
  const base: NebulaRecipe = {
    morphology,
    radiusM: radiusLy * LY_M,
    cavityRadius: rng.range(0.12, 0.45),
    noiseScale: rng.range(1.6, 3.4),
    warpStrength: rng.range(0.4, 1.15),
    gasDensity: rng.range(0.75, 1.65),
    dustDensity: rng.range(0.4, 1.5),
    innerColor: jitterRgb(rng, innerColor, 0.05),
    midColor: jitterRgb(rng, midColor, 0.05),
    outerColor: jitterRgb(rng, outerColor, 0.05),
    dustColor: NEBULA_DUST_COLOR,
  };
  const cat = DEFAULT_CATALOG_REGISTRY.nodeByAddress(address);
  const catPatch = cat?.entry.nebulaRecipe
    ? { ...cat.entry.nebulaRecipe, radiusM: cat.entry.nebulaRecipe.radiusM ?? cat.radiusM }
    : cat
      ? { radiusM: cat.radiusM }
      : null;

  const authoredEntity = authoredEntityFor(address);
  const authPayload = (authoredEntity?.payload as Record<string, unknown> | undefined) ?? null;
  const rawAuthPatch = (authPayload?.nebulaRecipe as Partial<NebulaRecipe> | undefined) ?? null;
  let authPatch = resolveRecipePatchWithRadius<NebulaRecipe>(authPayload, rawAuthPatch);

  if (authoredEntity?.packId === 'openngc' && rawAuthPatch && authPatch) {
    const radLy = (authPatch.radiusM ?? base.radiusM) / LY_M;
    authPatch = diversifyOpenNgcNebula(rng, rawAuthPatch, authPatch, radLy);
  }

  // `cairn-real-world` DB rows are an ingested cache of `public/catalog/` Layer 1 JSON; prefer live Layer 1 edits when present.
  if (authoredEntity?.packId === 'cairn-real-world' && catPatch) {
    return applyRecipeOverrides(base, authPatch, catPatch);
  }
  return applyRecipeOverrides(base, catPatch, authPatch);
}

export function blackHoleRecipe(seed: string, address: Address): BlackHoleRecipe {
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|bh-recipe|v2`));
  const catNode = DEFAULT_CATALOG_REGISTRY.nodeByAddress(address);
  const catIg = DEFAULT_CATALOG_REGISTRY.intergalacticByAddress(address);
  const catPatch = (catNode?.entry.blackHoleRecipe ?? catIg?.entry.blackHoleRecipe ?? null) as Partial<BlackHoleRecipe> | null;
  const authPatch = (authoredPayloadFor(address)?.blackHoleRecipe as Partial<BlackHoleRecipe> | undefined) ?? null;

  if (isSmbhAddress(address)) {
    const obj = v2ObjectOf(address) ?? address;
    const gal = galaxyRecipe(seed, obj);
    const diskStyle: BlackHoleDiskStyle = isHomeGalaxy(obj)
      ? 'sgr-a-dim'
      : gal.smbhJetStrength > 0.3
        ? 'blazar-quasar'
        : 'thin-keplerian';
    return applyRecipeOverrides(
      {
        massScale: 40 * gal.smbhMassScale,
        radiusM: 8.0e10 * (0.7 + gal.smbhMassScale * 0.9),
        spin: rng.range(0.55, 0.998),
        diskStyle,
        accretionOpacity: diskStyle === 'sgr-a-dim' ? 0.55 : rng.range(0.85, 1.3),
        accretionRadius: 11 + gal.smbhMassScale * 4,
        innerColor: diskStyle === 'blazar-quasar' ? BH_BLAZAR_INNER_COLOR : BH_WARM_INNER_COLOR,
        outerColor: diskStyle === 'blazar-quasar' ? BH_BLAZAR_OUTER_COLOR : BH_WARM_OUTER_COLOR,
        jetStrength: gal.smbhJetStrength,
        inclinationRad: rng.range(-0.65, 0.65),
      },
      catPatch,
      authPatch,
    );
  }
  const diskStyle = rng.pick(BLACK_HOLE_STYLES);
  const isIntergalactic = address.levels.length <= 4;
  const massScale = isIntergalactic ? rng.range(2.0, 6.0) : rng.range(0.7, 2.5);
  return applyRecipeOverrides(
    {
      massScale,
      radiusM: (isIntergalactic ? 250 : 12) * AU_M * massScale,
      spin: rng.range(0.25, 0.998),
      diskStyle,
      accretionOpacity: diskStyle === 'sgr-a-dim' ? rng.range(0.35, 0.65) : rng.range(0.8, 1.35),
      accretionRadius: rng.range(4.2, 8.5),
      innerColor: diskStyle === 'blazar-quasar' ? BH_BLAZAR_INNER_COLOR : BH_WARM_INNER_COLOR,
      outerColor: diskStyle === 'blazar-quasar' ? BH_BLAZAR_OUTER_COLOR : BH_WARM_OUTER_COLOR,
      jetStrength:
        diskStyle === 'blazar-quasar'
          ? rng.range(0.6, 1.2)
          : diskStyle === 'tidal-disruption'
            ? rng.range(0.2, 0.5)
            : rng.range(0.0, 0.25),
      inclinationRad: rng.range(-0.9, 0.9),
    },
    catPatch,
    authPatch,
  );
}

export function supernovaRecipe(seed: string, address: Address): SupernovaRecipe {
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|sn-recipe|v2`));
  const base: SupernovaRecipe = {
    phase: rng.range(0.1, 0.92),
    radiusM: rng.range(0.6, 6.0) * LY_M,
    coreColor: SUPERNOVA_CORE_COLOR,
    shellColor: rng.pick(SUPERNOVA_SHELL_PALETTES),
  };
  const cat = DEFAULT_CATALOG_REGISTRY.nodeByAddress(address);
  const catPatch = cat?.entry.supernovaRecipe
    ? { ...cat.entry.supernovaRecipe, radiusM: cat.entry.supernovaRecipe.radiusM ?? cat.radiusM }
    : cat
      ? { radiusM: cat.radiusM }
      : null;
  const authoredEntity = authoredEntityFor(address);
  const authPayload = (authoredEntity?.payload as Record<string, unknown> | undefined) ?? null;
  const rawAuthPatch = (authPayload?.supernovaRecipe as Partial<SupernovaRecipe> | undefined) ?? null;
  const authPatch = resolveRecipePatchWithRadius<SupernovaRecipe>(authPayload, rawAuthPatch);
  if (authoredEntity?.packId === 'cairn-real-world' && catPatch) {
    return applyRecipeOverrides(base, authPatch, catPatch);
  }
  return applyRecipeOverrides(base, catPatch, authPatch);
}

export function megastructureRecipe(seed: string, address: Address): MegastructureRecipe {
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|mega-recipe|v2`));
  const kind = rng.pick(MEGASTRUCTURE_KINDS);
  const style = rng.pick(MEGA_STYLES);
  const isIntergalactic = address.levels.length <= 4;
  const base: MegastructureRecipe = {
    kind,
    style,
    radiusM: (isIntergalactic ? rng.range(8, 40) : rng.range(0.8, 3.5)) * AU_M,
    metalColor: MEGA_METAL_BY_STYLE[style],
    emissiveColor: MEGA_EMISSIVE_BY_STYLE[style],
    hostStarTempK: rng.range(3800, 9500),
  };
  const catNode = DEFAULT_CATALOG_REGISTRY.nodeByAddress(address);
  const catIg = DEFAULT_CATALOG_REGISTRY.intergalacticByAddress(address);
  const catPatch = (catNode?.entry.megastructureRecipe ?? catIg?.entry.megastructureRecipe ?? null) as Partial<MegastructureRecipe> | null;
  const authPatch = (authoredPayloadFor(address)?.megastructureRecipe as Partial<MegastructureRecipe> | undefined) ?? null;
  return applyRecipeOverrides(base, catPatch, authPatch);
}

export function rogueStarRecipe(seed: string, address: Address): RogueStarRecipe {
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|rogue-recipe|v2`));
  const tempK = rng.range(3100, 18000);
  const color: Rgb =
    tempK > 10000
      ? ROGUE_STAR_COLORS.hot
      : tempK > 6500
        ? ROGUE_STAR_COLORS.warmWhite
        : tempK > 5000
          ? ROGUE_STAR_COLORS.yellow
          : ROGUE_STAR_COLORS.cool;
  const base: RogueStarRecipe = {
    tempK,
    radiusM: rng.range(0.05, 0.8) * AU_M,
    luminosity: rng.range(0.3, 4.5),
    color,
  };
  const catNode = DEFAULT_CATALOG_REGISTRY.nodeByAddress(address);
  const catIg = DEFAULT_CATALOG_REGISTRY.intergalacticByAddress(address);
  const catPatch = (catNode?.entry.rogueStarRecipe ?? catIg?.entry.rogueStarRecipe ?? null) as Partial<RogueStarRecipe> | null;
  const authPatch = (authoredPayloadFor(address)?.rogueStarRecipe as Partial<RogueStarRecipe> | undefined) ?? null;
  return applyRecipeOverrides(base, catPatch, authPatch);
}

export function roguePlanetRecipe(seed: string, address: Address): RoguePlanetRecipe {
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|rogue-planet|v2`));
  const [baseColor, bandColor, glowColor] = rng.pick(ROGUE_PLANET_PALETTES);
  const hasRing = rng.chance(0.35);
  const base: RoguePlanetRecipe = {
    radiusM: rng.range(0.02, 0.08) * AU_M,
    baseColor: jitterRgb(rng, baseColor, 0.04),
    bandColor: jitterRgb(rng, bandColor, 0.05),
    glowColor: jitterRgb(rng, glowColor, 0.04),
    ringOpacity: hasRing ? rng.range(0.3, 0.75) : 0,
    ringTiltRad: rng.range(-0.85, 0.85),
    axialTiltRad: rng.range(-0.6, 0.6),
    thermalGlow: rng.range(0.12, 0.55),
  };
  const catPatch = DEFAULT_CATALOG_REGISTRY.nodeByAddress(address)?.entry.roguePlanetRecipe ?? null;
  const authPatch = (authoredPayloadFor(address)?.roguePlanetRecipe as Partial<RoguePlanetRecipe> | undefined) ?? null;
  return applyRecipeOverrides(base, catPatch, authPatch);
}
