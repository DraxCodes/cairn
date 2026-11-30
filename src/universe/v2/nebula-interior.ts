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
  readonly curated?: boolean;
  readonly lightRadius?: number;
  readonly lightIntensity?: number;
}

export interface NebulaLightPocket {
  readonly pos: Vec3;
  readonly radius: number;
  readonly color: Rgb;
  readonly intensity: number;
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

/**
 * Deterministic `[0, 100)` phenomenon salt matching `phenomenon.wgsl` and `v2-phenomenon-scene.ts`.
 */
export function nebulaSeedSalt(seed: string, address: Address): number {
  return (fnv1a32(`${seed}|${formatAddress(address)}|phenom`) % 10000) / 100;
}

/**
 * Orientation angles applied in `eval_nebula_sample` (`phenomenon.wgsl`) from world space to
 * nebula-local `p_rot`.
 */
export function nebulaOrientationAngles(
  salt: number,
  morphology: NebulaMorphology,
): { readonly yaw: number; readonly pitch: number } {
  const yaw = morphology === 'horsehead' ? 0.14 : salt * 1.37;
  const frac = salt * 0.41 - Math.floor(salt * 0.41);
  const pitch =
    morphology === 'pillars' || morphology === 'horsehead' || morphology === 'hand-of-god'
      ? 0
      : (frac - 0.5) * 0.42;
  return { yaw, pitch };
}

/**
 * Inverse transform from normalized shader `p_rot` coordinates into galaxy/world `offsetM` so
 * monumental POIs lock accurately to procedural features in `phenomenon.wgsl`.
 */
export function nebulaLocalToWorld(
  local: Vec3,
  radiusM: number,
  salt: number,
  morphology: NebulaMorphology,
): Vec3 {
  const { yaw, pitch } = nebulaOrientationAngles(salt, morphology);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const xy = local.x;
  const yy = local.y * cp + local.z * sp;
  const zy = -local.y * sp + local.z * cp;

  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  return {
    x: (xy * cy + zy * sy) * radiusM,
    y: yy * radiusM,
    z: (-xy * sy + zy * cy) * radiusM,
  };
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

  const salt = nebulaSeedSalt(seed, parentAddress);

  // Layer 2 (Authored) -> Layer 1 (Catalog) curated interior POIs take indices 0..k-1.
  // For `cairn-real-world`, prefer live Layer 1 JSON entries when present (matching `nebulaRecipe`).
  const authoredNode = ACTIVE_WORLD_CACHE.nodeByAddr(parentAddress);
  const authoredPois = (authoredNode?.payload?.pois as readonly CatalogPoiEntry[] | undefined) ?? null;
  const catalogPois = DEFAULT_CATALOG_REGISTRY.nodeByAddress(parentAddress)?.entry.pois ?? null;
  const curatedPois =
    authoredNode?.packId === 'cairn-real-world' && catalogPois && catalogPois.length > 0
      ? catalogPois
      : (authoredPois ?? catalogPois);
  if (curatedPois && curatedPois.length > 0) {
    for (const c of curatedPois) {
      const index = pois.length;
      const offsetM = c.offsetM
        ? c.offsetM
        : c.localOffset
          ? nebulaLocalToWorld(c.localOffset, recipe.radiusM, salt, recipe.morphology)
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
        curated: true,
        ...(c.lightRadius !== undefined ? { lightRadius: c.lightRadius } : {}),
        ...(c.lightIntensity !== undefined ? { lightIntensity: c.lightIntensity } : {}),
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

  interface LocalPoiSpec {
    readonly kind: NebulaPoiKind;
    readonly name: string;
    readonly subtitle: string;
    readonly localOffset: Vec3;
    readonly radiusM: number;
    readonly color: Rgb;
    readonly tempK: number;
    readonly brightness: number;
    readonly size: number;
    readonly lightRadius?: number;
    readonly lightIntensity?: number;
  }

  const pushLocalPoi = (spec: LocalPoiSpec): void => {
    const index = pois.length;
    countsByKind.set(spec.kind, (countsByKind.get(spec.kind) ?? 0) + 1);
    pois.push({
      id: `${formatAddress(parentAddress)}:${index}`,
      index,
      address: v2BodyAddress(parentAddress, index),
      kind: spec.kind,
      name: spec.name,
      subtitle: spec.subtitle,
      offsetM: nebulaLocalToWorld(spec.localOffset, recipe.radiusM, salt, recipe.morphology),
      radiusM: spec.radiusM,
      color: spec.color,
      brightness: spec.brightness,
      size: spec.size,
      tempK: spec.tempK,
      ...(spec.lightRadius !== undefined ? { lightRadius: spec.lightRadius } : {}),
      ...(spec.lightIntensity !== undefined ? { lightIntensity: spec.lightIntensity } : {}),
    });
  };

  if (starForming) {
    const targetCount = rng.int(10, 18);
    if (pois.length === 0) {
      if (recipe.morphology === 'pillars') {
        pushLocalPoi({
          kind: 'landmark',
          name: `${nebulaName} · Pillar I`,
          subtitle: 'photoevaporating molecular pillar',
          localOffset: { x: -0.27, y: 0.06, z: 0.14 },
          radiusM: recipe.radiusM * 0.12,
          color: recipe.midColor,
          tempK: 2400,
          brightness: 0.9,
          size: 1.35,
        });
        pushLocalPoi({
          kind: 'landmark',
          name: `${nebulaName} · Pillar II`,
          subtitle: 'star-forming dust column',
          localOffset: { x: 0.06, y: 0.02, z: 0.06 },
          radiusM: recipe.radiusM * 0.10,
          color: recipe.midColor,
          tempK: 2200,
          brightness: 0.88,
          size: 1.3,
        });
        pushLocalPoi({
          kind: 'stellar-nursery-core',
          name: `${nebulaName} · Ionizing Cluster`,
          subtitle: 'young OB open cluster · 32,000 K',
          localOffset: { x: 0.12, y: 0.68, z: -0.18 },
          radiusM: 0.55 * AU_M,
          color: recipe.innerColor,
          tempK: 32000,
          brightness: 0.98,
          size: 1.5,
          lightRadius: 0.7,
          lightIntensity: 1.55,
        });
      } else if (recipe.morphology === 'horsehead' || recipe.morphology === 'hand-of-god') {
        pushLocalPoi({
          kind: 'landmark',
          name: `${nebulaName} · Dark Headland Crest`,
          subtitle: 'monumental dark dust headland',
          localOffset: { x: 0.0, y: -0.07, z: 0.0 },
          radiusM: recipe.radiusM * 0.08,
          color: recipe.innerColor,
          tempK: 2100,
          brightness: 0.92,
          size: 1.35,
        });
        pushLocalPoi({
          kind: 'ob-star',
          name: `${nebulaName} · Reflection Pocket`,
          subtitle: 'embedded reflection star · 22,000 K',
          localOffset: { x: -0.36, y: -0.34, z: 0.08 },
          radiusM: 0.42 * AU_M,
          color: [0.48, 0.78, 1.0],
          tempK: 22000,
          brightness: 0.96,
          size: 1.45,
          lightRadius: 0.42,
          lightIntensity: 1.45,
        });
        pushLocalPoi({
          kind: 'stellar-nursery-core',
          name: `${nebulaName} · Ionizing Star`,
          subtitle: 'O-type ionizing giant · 34,000 K',
          localOffset: { x: 0.12, y: 0.56, z: -0.26 },
          radiusM: 0.6 * AU_M,
          color: [0.82, 0.9, 1.0],
          tempK: 34000,
          brightness: 0.98,
          size: 1.5,
          lightRadius: 0.72,
          lightIntensity: 1.35,
        });
      } else {
        pushPoi('stellar-nursery-core', recipe.radiusM * 0.06, Math.max(recipe.radiusM * 0.26, cavityM));
        pushPoi('bok-globule', Math.max(cavityM, recipe.radiusM * 0.24), recipe.radiusM * 0.72);
        pushPoi('herbig-haro', recipe.radiusM * 0.16, recipe.radiusM * 0.68);
      }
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

  const scaleBonus = starForming
    ? Math.round(Math.min(120, Math.max(0, (recipe.radiusM / LY_M - 6) * 2.0)))
    : 0;
  const ambientCount = starForming ? rng.int(240, 290) + scaleBonus : rng.int(12, 24);
  const ambientStars: NebulaAmbientStar[] = [];
  for (let i = 0; i < ambientCount; i += 1) {
    const band = rng.next();
    const warmProtostar = starForming ? band < 0.44 : rng.chance(0.32);
    // Distribute across tight nursery core, mid-ridge stellar field, and wide halo (out to 1.65 R)
    // so wide cosmic vistas and close-up dust cliffs both feature crisp dust-occluded stars.
    let minR = recipe.radiusM * 0.06;
    let maxR = recipe.radiusM * 0.92;
    if (starForming) {
      if (band < 0.28) {
        minR = recipe.radiusM * 0.04;
        maxR = recipe.radiusM * 0.36;
      } else if (band < 0.72) {
        minR = recipe.radiusM * 0.26;
        maxR = recipe.radiusM * 0.96;
      } else {
        minR = recipe.radiusM * 0.78;
        maxR = recipe.radiusM * 1.68;
      }
    }
    const offsetM = sampleSphereShell(rng, minR, maxR, starForming ? 0.88 : polarSquash);
    const tempK = warmProtostar
      ? rng.range(3000, 5200)
      : rng.chance(0.35)
        ? rng.range(13500, 28000)
        : rng.range(6800, 12800);
    const cloudTint = warmProtostar ? recipe.midColor : recipe.innerColor;
    const color = mixRgb(colorForTemp(tempK), cloudTint, rng.range(0.05, 0.22));
    const supergiant = starForming && rng.chance(0.045);
    const beacon = !supergiant && starForming && rng.chance(0.11);
    ambientStars.push({
      offsetM,
      color,
      brightness: supergiant
        ? rng.range(0.95, 1.0)
        : beacon
          ? rng.range(0.76, 0.93)
          : rng.range(0.22, 0.72),
      size: supergiant
        ? rng.range(1.22, 1.52)
        : beacon
          ? rng.range(0.92, 1.24)
          : rng.range(0.55, 0.96),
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

function normalizePoiPocketPos(offsetM: Vec3, radiusM: number): Vec3 {
  const r = Math.max(radiusM, 1);
  let x = offsetM.x / r;
  let y = offsetM.y / r;
  let z = offsetM.z / r;
  const len = Math.hypot(x, y, z);
  if (len > 1.85) {
    const s = 1.85 / len;
    x *= s;
    y *= s;
    z *= s;
  }
  return { x, y, z };
}

/**
 * Select up to 3 spatially distributed embedded starlight pockets (in normalized nebula world
 * coordinates) to illuminate volumetric gas and dust pockets from within.
 */
export function selectNebulaLightPockets(
  seed: string,
  nebulaAddress: Address,
  interior?: NebulaInterior,
): readonly NebulaLightPocket[] {
  const parentAddress = v2NodeOf(nebulaAddress) ?? nebulaAddress;
  const resolved = interior ?? generateNebulaInterior(seed, parentAddress);
  const recipe = nebulaRecipe(seed, parentAddress);
  const pockets: NebulaLightPocket[] = [];
  const minSepSq = 0.22 * 0.22;

  const tryPush = (pocket: NebulaLightPocket, checkSep: boolean): void => {
    if (pockets.length >= 3) return;
    if (checkSep) {
      for (const existing of pockets) {
        const dx = pocket.pos.x - existing.pos.x;
        const dy = pocket.pos.y - existing.pos.y;
        const dz = pocket.pos.z - existing.pos.z;
        if (dx * dx + dy * dy + dz * dz < minSepSq) return;
      }
    }
    pockets.push(pocket);
  };

  if (!resolved.starForming) {
    const centralPoi = resolved.pois.find((p) => p.kind === 'ob-star' || p.kind === 'stellar-nursery-core');
    tryPush(
      {
        pos: { x: 0, y: 0, z: 0 },
        radius: 0.55,
        color: centralPoi?.color ?? recipe.innerColor,
        intensity: 1.25,
      },
      false,
    );
    for (const poi of resolved.pois) {
      if (pockets.length >= 3) break;
      if (poi.kind === 'bok-globule' || poi.kind === 'landmark') continue;
      tryPush(
        {
          pos: normalizePoiPocketPos(poi.offsetM, resolved.radiusM),
          radius: poi.lightRadius ?? 0.35,
          color: poi.color,
          intensity: poi.lightIntensity ?? 0.75 * poi.brightness,
        },
        true,
      );
    }
    return pockets;
  }

  // Priority 1: POIs with explicit lightIntensity overrides.
  const explicitPois = resolved.pois
    .filter((p) => (p.lightIntensity ?? 0) > 0)
    .sort((a, b) => (b.lightIntensity ?? 0) - (a.lightIntensity ?? 0));
  for (const poi of explicitPois) {
    tryPush(
      {
        pos: normalizePoiPocketPos(poi.offsetM, resolved.radiusM),
        radius: poi.lightRadius ?? 0.52,
        color: poi.color,
        intensity: poi.lightIntensity!,
      },
      true,
    );
  }

  // Priority 2: luminous core/OB stars, then bright young stars/protostars.
  const rankedEmissive = resolved.pois
    .filter((p) => (p.lightIntensity ?? 0) <= 0 && p.kind !== 'bok-globule' && p.kind !== 'landmark')
    .sort((a, b) => {
      const tier = (k: NebulaPoiKind): number =>
        k === 'stellar-nursery-core' ? 3 : k === 'ob-star' ? 2 : k === 'herbig-haro' ? 1 : 0;
      const td = tier(b.kind) - tier(a.kind);
      return td !== 0 ? td : b.brightness - a.brightness;
    });

  for (const poi of rankedEmissive) {
    if (pockets.length >= 3) break;
    const isCoreOrOb = poi.kind === 'stellar-nursery-core' || poi.kind === 'ob-star';
    tryPush(
      {
        pos: normalizePoiPocketPos(poi.offsetM, resolved.radiusM),
        radius: poi.lightRadius ?? (isCoreOrOb ? 0.54 : 0.38),
        color: poi.color,
        intensity: isCoreOrOb ? 1.15 * poi.brightness : 0.72 * poi.brightness,
      },
      true,
    );
  }

  return pockets;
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
