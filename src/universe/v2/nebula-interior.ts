/**
 * Star-forming nebula interiors and extensible addressable Points of Interest (POIs).
 *
 * Star-forming nebulae (`diffuse`, `pillars`, `filament`, `reflection`, `horsehead`, `rosette`,
 * `witch-head`) host dense clusters of nascent protostars, young OB stars, Bok globules, and
 * Herbig-Haro knots, while non-star-forming nebulae (`planetary`, `bipolar`, `crab`, `hand-of-god`,
 * `cats-eye`) host sparser central/companion anchors.
 *
 * Future landmarks (e.g. iconic Horsehead silhouettes or Pillars tips) register directly via
 * `NebulaPoiRegistry` without rewriting the base generator.
 */

import { formatAddress, type Address } from '../../frame/address';
import { fnv1a32 } from '../../lib/hash';
import { createRng, type Rng } from '../../lib/random';
import { DEFAULT_CATALOG_REGISTRY, type CatalogPoiEntry } from '../catalog';
import { LY_M, type Vec3 } from '../disc';
import { ACTIVE_WORLD_CACHE } from '../persistence';
import { AU_M } from '../system';
import { v2BodyAddress, v2BodyIndexOf, v2NodeOf } from './address';
import { v2NodeName } from './names';
import { nebulaRecipe, type NebulaRecipe, type Rgb } from './recipes';
import { classifyNode, type NebulaMorphology } from './taxonomy';

export type NebulaPoiKind =
  | 'protostar'
  | 'young-star'
  | 'ob-star'
  | 'bok-globule'
  | 'herbig-haro'
  | 'stellar-nursery-core'
  | 'landmark';

export interface NebulaPoi {
  readonly id: string;
  readonly index: number;
  readonly address: Address;
  readonly kind: NebulaPoiKind;
  readonly name: string;
  readonly subtitle: string;
  readonly offsetM: Vec3;
  readonly radiusM: number;
  readonly color: Rgb;
  readonly brightness: number;
  readonly size: number;
  readonly tempK: number;
}

export interface NebulaAmbientStar {
  readonly offsetM: Vec3;
  readonly color: Rgb;
  readonly brightness: number;
  readonly size: number;
}

export interface NebulaInterior {
  readonly parentAddress: Address;
  readonly morphology: NebulaMorphology;
  readonly starForming: boolean;
  readonly radiusM: number;
  readonly pois: readonly NebulaPoi[];
  readonly ambientStars: readonly NebulaAmbientStar[];
}

export interface NebulaPoiProviderContext {
  readonly seed: string;
  readonly address: Address;
  readonly recipe: NebulaRecipe;
  readonly baseCount: number;
}

export interface NebulaPoiProvider {
  readonly id: string;
  generate(ctx: NebulaPoiProviderContext): readonly NebulaPoi[];
}

export class NebulaPoiRegistry {
  private readonly providers = new Map<string, NebulaPoiProvider>();

  register(provider: NebulaPoiProvider): void {
    this.providers.set(provider.id, provider);
  }

  list(): readonly NebulaPoiProvider[] {
    return [...this.providers.values()];
  }

  generateAll(ctx: NebulaPoiProviderContext): NebulaPoi[] {
    const out: NebulaPoi[] = [];
    for (const provider of this.providers.values()) {
      const items = provider.generate({
        ...ctx,
        baseCount: ctx.baseCount + out.length,
      });
      for (const item of items) {
        const index = ctx.baseCount + out.length;
        out.push({
          ...item,
          index,
          address: v2BodyAddress(ctx.address, index),
        });
      }
    }
    return out;
  }
}

export const DEFAULT_NEBULA_POI_REGISTRY = new NebulaPoiRegistry();

const STAR_FORMING_MORPHOLOGIES: ReadonlySet<NebulaMorphology> = new Set([
  'diffuse',
  'pillars',
  'filament',
  'reflection',
  'horsehead',
  'rosette',
  'witch-head',
]);

export function isStarFormingNebula(morphology: NebulaMorphology): boolean {
  return STAR_FORMING_MORPHOLOGIES.has(morphology);
}

const ROMAN_NUMERALS = [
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
  'XIII',
  'XIV',
  'XV',
  'XVI',
  'XVII',
  'XVIII',
] as const;

function romanOrdinal(n: number): string {
  return ROMAN_NUMERALS[n] ?? String(n + 1);
}

function sampleSphereShell(rng: Rng, minR: number, maxR: number, polarSquash = 1): Vec3 {
  const u = rng.next();
  const r = minR + (maxR - minR) * Math.cbrt(u);
  const cosTheta = rng.range(-1, 1);
  const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
  const phi = rng.range(0, Math.PI * 2);
  return {
    x: r * sinTheta * Math.cos(phi),
    y: r * cosTheta * polarSquash,
    z: r * sinTheta * Math.sin(phi),
  };
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.max(0, Math.min(1, t));
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

function colorForTemp(tempK: number): Rgb {
  if (tempK > 16000) return [0.7, 0.85, 1.0];
  if (tempK > 9500) return [0.85, 0.92, 1.0];
  if (tempK > 6200) return [0.97, 0.96, 0.92];
  if (tempK > 4400) return [1.0, 0.86, 0.64];
  return [1.0, 0.66, 0.36];
}

function buildPoiMetadata(
  kind: NebulaPoiKind,
  rng: Rng,
  nebulaName: string,
  recipe: NebulaRecipe,
  countsByKind: Map<NebulaPoiKind, number>,
): {
  readonly label: string;
  readonly subtitle: string;
  readonly tempK: number;
  readonly color: Rgb;
  readonly radiusM: number;
  readonly brightness: number;
  readonly size: number;
} {
  const ordinal = countsByKind.get(kind) ?? 0;
  countsByKind.set(kind, ordinal + 1);

  if (kind === 'stellar-nursery-core') {
    const tempK = rng.range(18000, 32000);
    return {
      label: `${nebulaName} · Nursery Core`,
      subtitle: `stellar nursery core · ${Math.round(tempK)} K`,
      tempK,
      color: [0.76, 0.89, 1.0],
      radiusM: rng.range(0.32, 0.78) * AU_M,
      brightness: rng.range(0.82, 1.0),
      size: rng.range(1.25, 1.55),
    };
  }
  if (kind === 'ob-star') {
    const tempK = rng.range(14000, 34000);
    return {
      label: `${nebulaName} · OB-${ordinal + 1}`,
      subtitle: `young OB star · ${Math.round(tempK)} K`,
      tempK,
      color: colorForTemp(tempK),
      radiusM: rng.range(0.2, 0.85) * AU_M,
      brightness: rng.range(0.72, 0.98),
      size: rng.range(1.1, 1.48),
    };
  }
  if (kind === 'protostar') {
    const tempK = rng.range(2800, 4600);
    return {
      label: `${nebulaName} · Protostar ${romanOrdinal(ordinal)}`,
      subtitle: `protostar · ${Math.round(tempK)} K`,
      tempK,
      color: colorForTemp(tempK),
      radiusM: rng.range(0.14, 0.55) * AU_M,
      brightness: rng.range(0.45, 0.82),
      size: rng.range(0.85, 1.25),
    };
  }
  if (kind === 'young-star') {
    const tempK = rng.range(4800, 9600);
    return {
      label: `${nebulaName} · YSO-${ordinal + 1}`,
      subtitle: `young star · ${Math.round(tempK)} K`,
      tempK,
      color: colorForTemp(tempK),
      radiusM: rng.range(0.1, 0.5) * AU_M,
      brightness: rng.range(0.5, 0.88),
      size: rng.range(0.9, 1.3),
    };
  }
  if (kind === 'bok-globule') {
    const letter = String.fromCharCode(65 + (ordinal % 26));
    return {
      label: `${nebulaName} · Globule ${letter}`,
      subtitle: 'Bok globule · dense dust core',
      tempK: 1400,
      color: mixRgb(recipe.outerColor, [0.95, 0.58, 0.3], 0.45),
      radiusM: recipe.radiusM * rng.range(0.04, 0.11),
      brightness: rng.range(0.36, 0.68),
      size: rng.range(0.82, 1.15),
    };
  }
  const jetTemp = rng.range(6000, 11000);
  return {
    label: `${nebulaName} · HH-${ordinal + 1}`,
    subtitle: 'Herbig-Haro outflow knot',
    tempK: jetTemp,
    color: mixRgb(recipe.innerColor, [0.55, 0.92, 1.0], 0.55),
    radiusM: recipe.radiusM * rng.range(0.03, 0.08),
    brightness: rng.range(0.55, 0.85),
    size: rng.range(0.95, 1.28),
  };
}

/**
 * Deterministically generate all interior POIs and ambient nascent stars for a nebula node.
 */
export function generateNebulaInterior(
  seed: string,
  nebulaAddress: Address,
  registry: NebulaPoiRegistry = DEFAULT_NEBULA_POI_REGISTRY,
): NebulaInterior {
  const parentAddress = v2NodeOf(nebulaAddress) ?? nebulaAddress;
  const recipe = nebulaRecipe(seed, parentAddress);
  const starForming = isStarFormingNebula(recipe.morphology);
  const nebulaName = v2NodeName(seed, parentAddress, 'nebula');
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(parentAddress)}|nebula-interior|v1`));

  const polarSquash =
    recipe.morphology === 'filament' ? 0.55 : recipe.morphology === 'bipolar' ? 1.25 : 0.9;
  const cavityM = recipe.radiusM * recipe.cavityRadius;
  const countsByKind = new Map<NebulaPoiKind, number>();
  const pois: NebulaPoi[] = [];

  // Layer 2 (Authored) -> Layer 1 (Catalog) curated interior POIs take indices 0..k-1.
  const authoredNode = ACTIVE_WORLD_CACHE.nodeByAddr(parentAddress);
  const authoredPois = (authoredNode?.payload?.pois as readonly CatalogPoiEntry[] | undefined) ?? null;
  const catalogPois = DEFAULT_CATALOG_REGISTRY.nodeByAddress(parentAddress)?.entry.pois ?? null;
  const curatedPois = authoredPois ?? catalogPois;
  if (curatedPois && curatedPois.length > 0) {
    for (const c of curatedPois) {
      const index = pois.length;
      const offsetM = c.offsetM
        ? c.offsetM
        : c.offsetLy
          ? { x: c.offsetLy.x * LY_M, y: c.offsetLy.y * LY_M, z: c.offsetLy.z * LY_M }
          : sampleSphereShell(rng, recipe.radiusM * 0.05, recipe.radiusM * 0.55, polarSquash);
      const radiusM = c.radiusM
        ? c.radiusM
        : c.radiusLy
          ? c.radiusLy * LY_M
          : c.radiusAu
            ? c.radiusAu * AU_M
            : 0.35 * AU_M;
      const tempK = c.tempK ?? 12000;
      const color = c.color ?? colorForTemp(tempK);
      countsByKind.set(c.kind, (countsByKind.get(c.kind) ?? 0) + 1);
      pois.push({
        id: c.id ?? `${formatAddress(parentAddress)}:${index}`,
        index,
        address: v2BodyAddress(parentAddress, index),
        kind: c.kind,
        name: c.name,
        subtitle: c.subtitle ?? `${c.kind} · curated landmark`,
        offsetM,
        radiusM,
        color,
        brightness: c.brightness ?? 0.94,
        size: c.size ?? 1.4,
        tempK,
      });
    }
  }

  const pushPoi = (kind: NebulaPoiKind, minR: number, maxR: number): void => {
    const index = pois.length;
    const meta = buildPoiMetadata(kind, rng, nebulaName, recipe, countsByKind);
    pois.push({
      id: `${formatAddress(parentAddress)}:${index}`,
      index,
      address: v2BodyAddress(parentAddress, index),
      kind,
      name: meta.label,
      subtitle: meta.subtitle,
      offsetM: sampleSphereShell(rng, minR, maxR, polarSquash),
      radiusM: meta.radiusM,
      color: meta.color,
      brightness: meta.brightness,
      size: meta.size,
      tempK: meta.tempK,
    });
  };

  if (starForming) {
    const targetCount = rng.int(10, 18);
    if (pois.length === 0) {
      pushPoi('stellar-nursery-core', recipe.radiusM * 0.06, Math.max(recipe.radiusM * 0.26, cavityM));
      pushPoi('bok-globule', Math.max(cavityM, recipe.radiusM * 0.24), recipe.radiusM * 0.72);
      pushPoi('herbig-haro', recipe.radiusM * 0.16, recipe.radiusM * 0.68);
    }

    const obTarget = Math.min(4, Math.max(2, Math.floor(targetCount * 0.25)));
    for (let i = 0; i < obTarget && pois.length < targetCount; i += 1) {
      pushPoi('ob-star', cavityM * 0.75, recipe.radiusM * 0.52);
    }
    while (pois.length < targetCount) {
      const roll = rng.next();
      if (roll < 0.36) {
        pushPoi('protostar', recipe.radiusM * 0.18, recipe.radiusM * 0.76);
      } else if (roll < 0.68) {
        pushPoi('young-star', recipe.radiusM * 0.12, recipe.radiusM * 0.78);
      } else if (roll < 0.84) {
        pushPoi('bok-globule', Math.max(cavityM, recipe.radiusM * 0.28), recipe.radiusM * 0.75);
      } else {
        pushPoi('herbig-haro', recipe.radiusM * 0.18, recipe.radiusM * 0.7);
      }
    }
  } else {
    const targetCount = rng.int(2, 4);
    if (pois.length === 0) {
      pushPoi('ob-star', recipe.radiusM * 0.03, Math.max(recipe.radiusM * 0.14, cavityM * 0.45));
    }
    while (pois.length < targetCount) {
      const kind: NebulaPoiKind = rng.chance(0.55) ? 'herbig-haro' : 'young-star';
      pushPoi(kind, recipe.radiusM * 0.18, recipe.radiusM * 0.65);
    }
  }

  const extraPois = registry.generateAll({
    seed,
    address: parentAddress,
    recipe,
    baseCount: pois.length,
  });
  pois.push(...extraPois);

  const ambientCount = starForming ? rng.int(85, 145) : rng.int(6, 14);
  const ambientStars: NebulaAmbientStar[] = [];
  for (let i = 0; i < ambientCount; i += 1) {
    const warmProtostar = starForming ? rng.chance(0.58) : rng.chance(0.35);
    const minR = warmProtostar ? recipe.radiusM * 0.12 : recipe.radiusM * 0.05;
    const maxR = warmProtostar ? recipe.radiusM * 0.84 : recipe.radiusM * 0.62;
    const offsetM = sampleSphereShell(rng, minR, maxR, polarSquash);
    const tempK = warmProtostar ? rng.range(3100, 5200) : rng.range(7200, 22000);
    const cloudTint = warmProtostar ? recipe.midColor : recipe.innerColor;
    const color = mixRgb(colorForTemp(tempK), cloudTint, rng.range(0.08, 0.28));
    ambientStars.push({
      offsetM,
      color,
      brightness: rng.range(0.32, 0.95),
      size: rng.range(0.65, 1.38),
    });
  }

  return {
    parentAddress,
    morphology: recipe.morphology,
    starForming,
    radiusM: recipe.radiusM,
    pois,
    ambientStars,
  };
}

/**
 * Resolve one depth-7 `NebulaPoi` inside its parent nebula, or `null` when not a nebula child.
 */
export function resolveNebulaPoi(
  seed: string,
  bodyAddress: Address,
  registry: NebulaPoiRegistry = DEFAULT_NEBULA_POI_REGISTRY,
): NebulaPoi | null {
  const bodyIndex = v2BodyIndexOf(bodyAddress);
  const parentNode = v2NodeOf(bodyAddress);
  if (bodyIndex === null || !parentNode) return null;
  if (classifyNode(seed, parentNode) !== 'nebula') return null;
  const interior = generateNebulaInterior(seed, parentNode, registry);
  return interior.pois[bodyIndex] ?? null;
}
