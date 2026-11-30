/**
 * Resolves v2 non-galaxy addresses (nebulae, black holes, supernovae, rogue stars,
 * megastructures) into scene descriptors and packs the uniform buffer for `phenomenon.wgsl`.
 */

import { formatAddress, type Address } from '../frame/address';
import { orbitTo } from '../input/orbit-controls';
import { fnv1a32 } from '../lib/hash';
import { createRng } from '../lib/random';
import type { Camera } from '../state/url-state';
import { resolveSystem } from '../universe/authored';
import { DEFAULT_CATALOG_REGISTRY } from '../universe/catalog';
import { LY_M } from '../universe/disc';
import { ACTIVE_WORLD_CACHE, type RenderAssetRef } from '../universe/persistence';
import {
  SYSTEM_VERSION,
  starProfile,
  type Star,
  type StarClass,
  type StarSystem,
} from '../universe/system';
import {
  V2_OBJECT_DEPTH,
  blackHoleRecipe,
  classifyIntergalactic,
  classifyNode,
  isSmbhAddress,
  isV2Address,
  megastructureRecipe,
  nebulaRecipe,
  nebulaSeedSalt,
  resolveNebulaPoi,
  roguePlanetRecipe,
  rogueStarRecipe,
  selectNebulaLightPockets,
  supernovaRecipe,
  v2KindOf,
  v2NodeName,
  v2NodeOf,
  v2ObjectName,
  type BlackHoleDiskStyle,
  type MegastructureKind,
  type NebulaLightPocket,
  type NebulaMorphology,
  type Rgb,
} from '../universe/v2';
import type { NebulaHeroDescriptor } from '../gpu/nebula-volume-format';
import { cameraBasis, multiply, reverseZProjection, viewFromBasis, type CameraBasis, type Vec3 } from './camera';
import { STAR_CORE_RADIUS, displayScaleM } from './system-scene';

export type PhenomenonKind =
  | 'nebula'
  | 'black-hole'
  | 'supernova'
  | 'rogue-star'
  | 'megastructure'
  | 'rogue-planet';

/** 100 floats (400 bytes): mat4 + 21 vec4f. */
export const PHENOMENON_FLOATS = 100;
export const PHENOMENON_BYTES = PHENOMENON_FLOATS * 4;

export interface NebulaVolumeHeroUniforms {
  readonly heroes: readonly NebulaHeroDescriptor[];
  readonly heroTileSize: number;
  readonly primaryLightDir: readonly [number, number, number, number];
  readonly hasHeroTint?: boolean;
}

const NEAR_UNITS = 0.002;

const KIND_CODE: Record<PhenomenonKind, number> = {
  nebula: 0,
  'black-hole': 1,
  supernova: 2,
  'rogue-star': 3,
  megastructure: 4,
  'rogue-planet': 5,
};

/** Dedicated subkind codes for sub-nebula interior POI scenes in `phenomenon.wgsl`. */
export const NEBULA_SUBKIND_BOK_GLOBULE = 12;
export const NEBULA_SUBKIND_HERBIG_HARO = 13;
export const NEBULA_SUBKIND_LANDMARK_ANCHOR = 14;

/** True when a phenomenon acts solely as a camera anchor inside its parent nebula volume. */
export function isTransparentLandmarkAnchor(
  desc: Pick<V2PhenomenonDescriptor, 'kind' | 'subkindCode'>,
): boolean {
  return desc.kind === 'nebula' && desc.subkindCode === NEBULA_SUBKIND_LANDMARK_ANCHOR;
}

export const NEBULA_MORPHOLOGY_CODE: Record<NebulaMorphology, number> = {
  diffuse: 0,
  pillars: 1,
  planetary: 2,
  bipolar: 3,
  filament: 4,
  reflection: 5,
  crab: 6,
  horsehead: 7,
  'hand-of-god': 8,
  rosette: 9,
  'cats-eye': 10,
  'witch-head': 11,
};

const BH_STYLE_CODE: Record<BlackHoleDiskStyle, number> = {
  'thin-keplerian': 0,
  'blazar-quasar': 1,
  'sgr-a-dim': 2,
  'tidal-disruption': 3,
};

const MEGA_KIND_CODE: Record<MegastructureKind, number> = {
  'dyson-swarm': 0,
  'dyson-sphere': 1,
  ringworld: 2,
  gate: 3,
  'derelict-array': 4,
};

export interface V2PhenomenonDescriptor {
  readonly kind: PhenomenonKind;
  readonly address: Address;
  readonly name: string;
  readonly subtitle: string;
  readonly radiusM: number;
  readonly subkindCode: number;
  readonly param1: number;
  readonly param2: number;
  readonly param3: number;
  readonly param4: number;
  readonly param5: number;
  readonly colorA: Rgb;
  readonly colorB: Rgb;
  readonly colorC: Rgb;
  readonly seedSalt: number;
  readonly lights?: readonly NebulaLightPocket[];
  readonly parentMorphologyCode?: number;
  readonly renderAsset?: RenderAssetRef;
}

function resolveNebulaRenderAsset(address: Address): RenderAssetRef | undefined {
  const auth = ACTIVE_WORLD_CACHE.nodeByAddr(address);
  const cat = DEFAULT_CATALOG_REGISTRY.nodeByAddress(address);
  // `cairn-real-world` DB rows are an ingested cache of `public/catalog/` Layer 1 JSON; prefer live Layer 1 edits when present.
  if (auth?.packId === 'cairn-real-world' && cat?.entry.renderAsset) {
    return cat.entry.renderAsset;
  }
  return auth?.renderAsset ?? cat?.entry.renderAsset;
}

function buildDescriptor(
  seed: string,
  address: Address,
  kind: PhenomenonKind,
  name: string,
): V2PhenomenonDescriptor {
  const salt = nebulaSeedSalt(seed, address);

  if (kind === 'nebula') {
    const r = nebulaRecipe(seed, address);
    const renderAsset = resolveNebulaRenderAsset(address);
    return {
      kind,
      address,
      name,
      subtitle: `${r.morphology} nebula`,
      radiusM: r.radiusM,
      subkindCode: NEBULA_MORPHOLOGY_CODE[r.morphology],
      param1: r.cavityRadius,
      param2: r.gasDensity,
      param3: r.dustDensity,
      param4: r.noiseScale,
      param5: r.warpStrength,
      colorA: r.innerColor,
      colorB: r.midColor,
      colorC: r.outerColor,
      seedSalt: salt,
      lights: selectNebulaLightPockets(seed, address),
      ...(renderAsset ? { renderAsset } : {}),
    };
  }

  if (kind === 'black-hole') {
    const r = blackHoleRecipe(seed, address);
    return {
      kind,
      address,
      name,
      subtitle: isSmbhAddress(address)
        ? `supermassive black hole · ${r.diskStyle}`
        : `${r.diskStyle} black hole`,
      radiusM: r.radiusM,
      subkindCode: BH_STYLE_CODE[r.diskStyle],
      param1: r.spin,
      param2: r.accretionOpacity,
      param3: r.jetStrength,
      param4: r.inclinationRad,
      param5: r.accretionRadius,
      colorA: r.innerColor,
      colorB: r.outerColor,
      colorC: [0.05, 0.05, 0.08],
      seedSalt: salt,
    };
  }

  if (kind === 'supernova') {
    const r = supernovaRecipe(seed, address);
    return {
      kind,
      address,
      name,
      subtitle: `supernova remnant`,
      radiusM: r.radiusM,
      subkindCode: 0,
      param1: r.phase,
      param2: 1.0,
      param3: 0.4,
      param4: 2.8,
      param5: 1.0,
      colorA: r.coreColor,
      colorB: r.shellColor,
      colorC: r.shellColor,
      seedSalt: salt,
    };
  }

  if (kind === 'rogue-star') {
    const r = rogueStarRecipe(seed, address);
    return {
      kind,
      address,
      name,
      subtitle: `rogue star (${Math.round(r.tempK)} K)`,
      radiusM: r.radiusM,
      subkindCode: 0,
      param1: r.luminosity,
      param2: 1.0,
      param3: 0,
      param4: 1.0,
      param5: 1.0,
      colorA: r.color,
      colorB: r.color,
      colorC: r.color,
      seedSalt: salt,
    };
  }

  if (kind === 'rogue-planet') {
    const r = roguePlanetRecipe(seed, address);
    return {
      kind,
      address,
      name,
      subtitle: 'rogue planet · free-floating',
      radiusM: r.radiusM,
      subkindCode: 0,
      param1: r.ringOpacity,
      param2: r.ringTiltRad,
      param3: r.axialTiltRad,
      param4: r.thermalGlow,
      param5: 1.0,
      colorA: r.baseColor,
      colorB: r.bandColor,
      colorC: r.glowColor,
      seedSalt: salt,
    };
  }

  const r = megastructureRecipe(seed, address);
  return {
    kind: 'megastructure',
    address,
    name,
    subtitle: `${r.style} ${r.kind}`,
    radiusM: r.radiusM,
    subkindCode: MEGA_KIND_CODE[r.kind],
    param1: 1.0,
    param2: 1.0,
    param3: 0,
    param4: 1.0,
    param5: 1.0,
    colorA: r.metalColor,
    colorB: r.emissiveColor,
    colorC: [1.0, 0.88, 0.68],
    seedSalt: salt,
  };
}

/**
 * Resolve a v2 address to its phenomenon scene descriptor, or `null` if the address is a
 * galaxy or a normal star system (which use the galaxy / orrery scenes instead).
 */
export function resolveV2Phenomenon(
  seed: string,
  address: Address,
): V2PhenomenonDescriptor | null {
  if (!isV2Address(address)) return null;
  const levelKind = v2KindOf(address);

  if (levelKind === 'intergalactic' && address.levels.length === V2_OBJECT_DEPTH) {
    const igKind = classifyIntergalactic(seed, address);
    if (igKind === 'galaxy') return null;
    return buildDescriptor(seed, address, igKind, v2ObjectName(seed, address, igKind));
  }

  if (levelKind === 'node') {
    const nodeKind = classifyNode(seed, address);
    if (nodeKind === 'star-system') return null;
    return buildDescriptor(seed, address, nodeKind, v2NodeName(seed, address, nodeKind));
  }

  if (levelKind === 'body') {
    const poi = resolveNebulaPoi(seed, address);
    if (!poi) return null;
    const salt = (fnv1a32(`${seed}|${formatAddress(address)}|nebula-poi`) % 10000) / 100;
    const SUB_POI_SPEC: Partial<Record<
      typeof poi.kind,
      {
        readonly subkindCode: number;
        readonly param1: number;
        readonly param2: number;
        readonly param3: number;
        readonly param4: number;
        readonly param5: number;
      }
    >> = {
      'bok-globule': {
        subkindCode: NEBULA_SUBKIND_BOK_GLOBULE,
        param1: 0.08,
        param2: 1.45,
        param3: 1.8,
        param4: 2.6,
        param5: 0.75,
      },
      'herbig-haro': {
        subkindCode: NEBULA_SUBKIND_HERBIG_HARO,
        param1: 0.25,
        param2: 1.35,
        param3: 0.55,
        param4: 2.6,
        param5: 0.85,
      },
      landmark: {
        subkindCode: NEBULA_SUBKIND_LANDMARK_ANCHOR,
        param1: 0.16,
        param2: 1.0,
        param3: 1.0,
        param4: 2.2,
        param5: 0.75,
      },
    };
    const subSpec = SUB_POI_SPEC[poi.kind];
    if (subSpec) {
      const parentNode = v2NodeOf(address);
      const parentMorphologyCode = parentNode
        ? NEBULA_MORPHOLOGY_CODE[nebulaRecipe(seed, parentNode).morphology]
        : undefined;
      return {
        kind: 'nebula',
        address,
        name: poi.name,
        subtitle: poi.subtitle,
        radiusM: poi.radiusM,
        subkindCode: subSpec.subkindCode,
        param1: subSpec.param1,
        param2: subSpec.param2,
        param3: subSpec.param3,
        param4: subSpec.param4,
        param5: subSpec.param5,
        colorA: poi.color,
        colorB: poi.color,
        colorC: poi.color,
        seedSalt: salt,
        ...(parentMorphologyCode !== undefined ? { parentMorphologyCode } : {}),
      };
    }
    return {
      kind: 'rogue-star',
      address,
      name: poi.name,
      subtitle: poi.subtitle,
      radiusM: poi.radiusM,
      subkindCode: 0,
      param1: 0.85 + poi.brightness * 0.65,
      param2: 1.0,
      param3: 0,
      param4: 1.0,
      param5: 1.0,
      colorA: poi.color,
      colorB: poi.color,
      colorC: poi.color,
      seedSalt: salt,
    };
  }

  return null;
}

/**
 * Build a temporary host-star approach descriptor for a `star-system` destination so
 * continuous flight grows the approaching star naturally in 3D before settling into the orrery.
 */
export function approachDescriptorForStarSystem(
  seed: string,
  address: Address,
): V2PhenomenonDescriptor | null {
  if (!isV2Address(address) || v2KindOf(address) !== 'node') return null;
  if (classifyNode(seed, address) !== 'star-system') return null;
  const sys = resolveSystem(seed, address);
  if (!sys) return null;
  const scaleM = displayScaleM(sys);
  const starRadiusM = (STAR_CORE_RADIUS / 0.38) * scaleM;
  return {
    kind: 'rogue-star',
    address,
    name: v2NodeName(seed, address, 'star-system'),
    subtitle: 'star system',
    radiusM: starRadiusM,
    subkindCode: 0,
    param1: 1.15,
    param2: 1.0,
    param3: 0,
    param4: 1.0,
    param5: 1.0,
    colorA: sys.star.color,
    colorB: sys.star.color,
    colorC: sys.star.color,
    seedSalt: (fnv1a32(`${seed}|${formatAddress(address)}|star-approach`) % 10000) / 100,
  };
}

export function defaultPhenomenonCamera(desc: V2PhenomenonDescriptor): Camera {
  if (desc.kind === 'rogue-planet') {
    return orbitTo(0.4, -0.22, desc.radiusM * 4.4);
  }
  if (desc.kind === 'nebula') {
    if (desc.subkindCode === NEBULA_SUBKIND_LANDMARK_ANCHOR) {
      if (desc.parentMorphologyCode === NEBULA_MORPHOLOGY_CODE.horsehead) {
        return orbitTo(0.14, -0.06, desc.radiusM * 2.55);
      }
      return orbitTo(0.36, -0.18, desc.radiusM * 2.55);
    }
    if (
      desc.subkindCode === NEBULA_SUBKIND_BOK_GLOBULE ||
      desc.subkindCode === NEBULA_SUBKIND_HERBIG_HARO
    ) {
      return orbitTo(0.38, -0.22, desc.radiusM * 2.75);
    }
    if (
      desc.subkindCode === NEBULA_MORPHOLOGY_CODE.planetary ||
      desc.subkindCode === NEBULA_MORPHOLOGY_CODE['cats-eye'] ||
      desc.subkindCode === NEBULA_MORPHOLOGY_CODE.bipolar
    ) {
      return orbitTo(0.45, -0.30, desc.radiusM * 2.85);
    }
    if (desc.subkindCode === NEBULA_MORPHOLOGY_CODE.horsehead) {
      return orbitTo(0.14, -0.06, desc.radiusM * 4.45);
    }
    return orbitTo(0.42, -0.26, desc.radiusM * 3.0);
  }
  return orbitTo(0.45, -0.35, desc.radiusM * 3.2);
}

export function writePhenomenonUniform(
  out: Float32Array,
  desc: V2PhenomenonDescriptor,
  camera: Camera,
  aspect: number,
  time: number,
  opacity: number = 1,
  centerOffsetM: Vec3 = { x: 0, y: 0, z: 0 },
  sharedView?: { readonly basis: CameraBasis; readonly viewProj: Float32Array },
  volumeBoxGain?: readonly [number, number, number, number],
  volumeHeroMeta?: NebulaVolumeHeroUniforms,
  temporalFrameMod: number = 0,
): void {
  const scaleM = Math.max(desc.radiusM, 1);
  const basis = sharedView?.basis ?? cameraBasis(camera.yaw, camera.pitch);
  const viewProj =
    sharedView?.viewProj ?? multiply(reverseZProjection(aspect, NEAR_UNITS), viewFromBasis(basis));

  out.set(viewProj, 0);

  // camera_pos_radius: camera relative to phenomenon centre, in display units (radius === 1.0)
  out[16] = (camera.x - centerOffsetM.x) / scaleM;
  out[17] = (camera.y - centerOffsetM.y) / scaleM;
  out[18] = (camera.z - centerOffsetM.z) / scaleM;
  out[19] = 1.0;

  // camera_right_kind
  out[20] = basis.right.x;
  out[21] = basis.right.y;
  out[22] = basis.right.z;
  out[23] = KIND_CODE[desc.kind];

  // camera_up_subkind
  out[24] = basis.up.x;
  out[25] = basis.up.y;
  out[26] = basis.up.z;
  out[27] = desc.subkindCode;

  // params_a: wrap `time` in double precision into [0, 4096) so f32 shaders never lose precision at epoch offsets.
  const wrappedTime = Number.isFinite(time) ? time - Math.floor(time / 4096) * 4096 : 0;
  out[28] = wrappedTime;
  out[29] = desc.seedSalt;
  out[30] = desc.param1;
  out[31] = desc.param2;

  // params_b
  out[32] = desc.param3;
  out[33] = desc.param4;
  out[34] = desc.param5;
  out[35] = Math.max(0, Math.min(1, opacity));

  // color_a, color_b, color_c (color_a.w carries scale extent in light-years for nebula/SN detail scaling)
  const radiusLy =
    desc.kind === 'nebula' || desc.kind === 'supernova'
      ? Math.max(0.05, scaleM / LY_M)
      : 1;
  out[36] = desc.colorA[0];
  out[37] = desc.colorA[1];
  out[38] = desc.colorA[2];
  out[39] = radiusLy;

  out[40] = desc.colorB[0];
  out[41] = desc.colorB[1];
  out[42] = desc.colorB[2];
  out[43] = temporalFrameMod;

  out[44] = desc.colorC[0];
  out[45] = desc.colorC[1];
  out[46] = desc.colorC[2];
  out[47] = volumeHeroMeta?.hasHeroTint ? 1 : 0;

  const lights = desc.lights;
  for (let i = 0; i < 3; i += 1) {
    const base = 48 + i * 8;
    const light = lights?.[i];
    if (light) {
      out[base] = light.pos.x;
      out[base + 1] = light.pos.y;
      out[base + 2] = light.pos.z;
      out[base + 3] = light.radius;
      out[base + 4] = light.color[0];
      out[base + 5] = light.color[1];
      out[base + 6] = light.color[2];
      out[base + 7] = light.intensity;
    } else {
      out[base] = 0;
      out[base + 1] = 0;
      out[base + 2] = 0;
      out[base + 3] = 0;
      out[base + 4] = 0;
      out[base + 5] = 0;
      out[base + 6] = 0;
      out[base + 7] = 0;
    }
  }

  out[72] = volumeBoxGain?.[0] ?? 0;
  out[73] = volumeBoxGain?.[1] ?? 0;
  out[74] = volumeBoxGain?.[2] ?? 0;
  out[75] = volumeBoxGain?.[3] ?? 0;

  const h0 = volumeHeroMeta?.heroes[0];
  const h1 = volumeHeroMeta?.heroes[1];
  if (h0) {
    out[76] = h0.centerX;
    out[77] = h0.centerY;
    out[78] = h0.centerZ;
    out[79] = h0.gain;
    out[80] = h0.halfExtentX;
    out[81] = h0.halfExtentY;
    out[82] = h0.halfExtentZ;
    out[83] = h0.tileUMin;
  } else {
    out.fill(0, 76, 84);
  }
  if (h1) {
    out[84] = h1.centerX;
    out[85] = h1.centerY;
    out[86] = h1.centerZ;
    out[87] = h1.gain;
    out[88] = h1.halfExtentX;
    out[89] = h1.halfExtentY;
    out[90] = h1.halfExtentZ;
    out[91] = h1.tileUMin;
  } else {
    out.fill(0, 84, 92);
  }

  const heroCount = Math.min(2, volumeHeroMeta?.heroes.length ?? 0);
  const tileSize = Math.max(1, volumeHeroMeta?.heroTileSize ?? 128);
  out[92] = h0?.tileUMax ?? 0;
  out[93] = h1?.tileUMax ?? 0;
  out[94] = heroCount;
  out[95] = heroCount > 0 ? 0.5 / tileSize : 0;

  const ld = volumeHeroMeta?.primaryLightDir;
  out[96] = ld?.[0] ?? 0.18;
  out[97] = ld?.[1] ?? 0.86;
  out[98] = ld?.[2] ?? 0.48;
  out[99] = ld?.[3] ?? 1.0;
}

/**
 * Deduplicate overlapping procedural nebulae once statically in galaxy coordinates using an O(N)
 * 3D spatial hash grid, so nearby procedural nebulae never swap suppression order as the camera
 * moves. Non-nebula phenomena and curated `landmark` catalog nebulae are always preserved, while
 * non-curated landmarks (e.g. OpenNGC entries) are suppressed when overlapping an existing curated
 * landmark.
 */
export function deduplicateStaticNebulae<
  T extends {
    readonly kind: string;
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly landmark?: boolean;
    readonly curated?: boolean;
    readonly radiusM?: number;
  },
>(items: readonly T[], minSepM: number): T[] {
  if (minSepM <= 0 || items.length === 0) return [...items];

  const invCell = 1 / minSepM;
  const minSepSq = minSepM * minSepM;
  const grid = new Map<string, T[]>();
  const curatedLandmarks: T[] = [];
  const kept = new Uint8Array(items.length);

  const cellKey = (cx: number, cy: number, cz: number): string => `${cx},${cy},${cz}`;
  const insert = (item: T): void => {
    const cx = Math.floor(item.x * invCell);
    const cy = Math.floor(item.y * invCell);
    const cz = Math.floor(item.z * invCell);
    const key = cellKey(cx, cy, cz);
    const bucket = grid.get(key);
    if (bucket) bucket.push(item);
    else grid.set(key, [item]);
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind !== 'nebula') {
      kept[i] = 1;
    } else if (item.landmark && item.curated !== false) {
      kept[i] = 1;
      curatedLandmarks.push(item);
      insert(item);
    }
  }

  const curatedOverlapSq = (a: T, b: T): number => {
    const combined = ((a.radiusM ?? 0) + (b.radiusM ?? 0)) * 0.95;
    const thr = Math.max(120 * LY_M, combined);
    return thr * thr;
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind !== 'nebula' || !item.landmark || item.curated !== false) continue;

    let overlapsCurated = false;
    for (let k = 0; k < curatedLandmarks.length; k += 1) {
      const other = curatedLandmarks[k]!;
      const ox = item.x - other.x;
      const oy = item.y - other.y;
      const oz = item.z - other.z;
      if (ox * ox + oy * oy + oz * oz < curatedOverlapSq(item, other)) {
        overlapsCurated = true;
        break;
      }
    }

    if (!overlapsCurated) {
      kept[i] = 1;
      insert(item);
    }
  }

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind !== 'nebula' || item.landmark) continue;
    const cx = Math.floor(item.x * invCell);
    const cy = Math.floor(item.y * invCell);
    const cz = Math.floor(item.z * invCell);

    let tooClose = false;
    for (let dx = -1; dx <= 1 && !tooClose; dx += 1) {
      for (let dy = -1; dy <= 1 && !tooClose; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const bucket = grid.get(cellKey(cx + dx, cy + dy, cz + dz));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k += 1) {
            const other = bucket[k]!;
            const ox = item.x - other.x;
            const oy = item.y - other.y;
            const oz = item.z - other.z;
            if (ox * ox + oy * oy + oz * oz < minSepSq) {
              tooClose = true;
              break;
            }
          }
          if (tooClose) break;
        }
      }
    }

    if (!tooClose) {
      kept[i] = 1;
      insert(item);
    }
  }

  const result: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (kept[i]) result.push(items[i]!);
  }
  return result;
}

/**
 * Conservative bounding-sphere frustum test in camera basis coordinates so off-screen nebulae do
 * not consume GPU draw slots. Immersed/near spheres (`dist < boundRadiusM * 1.85`) never cull.
 */
export function isPhenomenonInFrustum(
  rightDot: number,
  upDot: number,
  forwardDot: number,
  dist: number,
  boundRadiusM: number,
  tanHalfFovY: number,
  aspect: number,
): boolean {
  if (dist < boundRadiusM * 1.85) return true;
  if (forwardDot < -boundRadiusM) return false;
  const fwdPos = Math.max(0, forwardDot);
  const tanX = tanHalfFovY * aspect;
  const secY = Math.hypot(1, tanHalfFovY);
  const secX = Math.hypot(1, tanX);
  if (Math.abs(rightDot) > fwdPos * tanX + boundRadiusM * secX) return false;
  if (Math.abs(upDot) > fwdPos * tanHalfFovY + boundRadiusM * secY) return false;
  return true;
}

const COMPACT_NEBULA_SUBKINDS = new Set<number>([
  NEBULA_MORPHOLOGY_CODE.planetary,
  NEBULA_MORPHOLOGY_CODE['cats-eye'],
  NEBULA_MORPHOLOGY_CODE.bipolar,
  NEBULA_MORPHOLOGY_CODE.crab,
]);

/**
 * Maximum world distance at which a phenomenon is resolved as a volumetric 3D pass.
 * Compact planetary/SN remnants remain sub-resolution beyond ~480 ly; giant SNRs (Vela, IC0443)
 * and giant diffuse/molecular complexes (Carina 110 ly, NGC 206 2000 ly) scale proportionally.
 */
export function phenomenonMaxVisibleDistM(
  desc: Pick<V2PhenomenonDescriptor, 'kind' | 'subkindCode' | 'radiusM'>,
): number {
  if (desc.kind === 'nebula' && COMPACT_NEBULA_SUBKINDS.has(desc.subkindCode)) {
    return Math.min(desc.radiusM * 85, 480 * LY_M);
  }
  if (desc.kind === 'supernova') {
    if (desc.radiusM <= 10 * LY_M) {
      return Math.min(desc.radiusM * 85, 480 * LY_M);
    }
    return Math.min(desc.radiusM * 42, 2_200 * LY_M);
  }
  if (desc.kind === 'nebula') {
    if (desc.radiusM <= 55 * LY_M) {
      return Math.min(desc.radiusM * 88, 2_200 * LY_M);
    }
    return Math.max(2_200 * LY_M, Math.min(desc.radiusM * 36, 32_000 * LY_M));
  }
  return Math.min(desc.radiusM * 500, 3_500 * LY_M);
}

/**
 * Estimate fraction of the viewport covered by a phenomenon's bounding sphere.
 */
export function phenomenonScreenAreaFrac(
  dist: number,
  boundRadiusM: number,
  tanHalfFovY: number,
  aspect: number,
): number {
  if (dist <= boundRadiusM) return 1;
  const halfAng = boundRadiusM / Math.max(dist * tanHalfFovY, boundRadiusM);
  return Math.min(1, (halfAng * halfAng) / Math.max(1, aspect));
}

/**
 * Bound cumulative overlapping screen-space raymarch area for non-immersed phenomena so dense
 * galactic views keep fragment overdraw flat. Items must be sorted closest-first.
 */
export function applyPhenomenonAreaBudget<
  T extends { readonly dist: number; opacity: number; readonly alwaysVisible?: boolean; readonly areaFrac?: number },
>(sortedVisible: T[], maxScreenArea: number): T[] {
  if (maxScreenArea <= 0) return sortedVisible;
  let accumArea = 0;
  let cutIndex = sortedVisible.length;
  for (let i = 0; i < sortedVisible.length; i += 1) {
    const entry = sortedVisible[i]!;
    const area = Math.max(0, entry.areaFrac ?? 0);
    if (entry.alwaysVisible) {
      accumArea += area;
      continue;
    }
    if (accumArea + area > maxScreenArea && accumArea > 0) {
      const remaining = Math.max(0, maxScreenArea - accumArea);
      const frac = Math.min(1, remaining / Math.max(area, 1e-4));
      if (frac > 0.08) {
        entry.opacity *= frac;
        cutIndex = i + 1;
      } else {
        cutIndex = i;
      }
      break;
    }
    accumArea += area;
  }
  if (cutIndex < sortedVisible.length) {
    sortedVisible.length = cutIndex;
  }
  return sortedVisible;
}

/**
 * Select the closest `maxSlots` phenomena (preserving `alwaysVisible` flight targets first) and
 * apply a smooth horizon fade approaching the distance of the first excluded phenomenon so scrolling
 * across the slot budget never pops objects into existence at full brightness.
 */
export function selectBudgetedPhenomena<
  T extends { readonly dist: number; opacity: number; readonly alwaysVisible?: boolean; readonly areaFrac?: number },
>(visible: T[], maxSlots: number, fadeRatio: number = 0.65, maxScreenArea?: number): T[] {
  if (maxSlots <= 0) {
    visible.length = 0;
    return visible;
  }
  visible.sort((a, b) => {
    if (Boolean(a.alwaysVisible) !== Boolean(b.alwaysVisible)) {
      return a.alwaysVisible ? -1 : 1;
    }
    return a.dist - b.dist;
  });
  if (visible.length > maxSlots) {
    const budgetCutoffDist = visible[maxSlots]!.dist;
    const fadeStart = budgetCutoffDist * fadeRatio;
    const denom = Math.max(1, budgetCutoffDist - fadeStart);
    for (let i = 0; i < maxSlots; i += 1) {
      const entry = visible[i]!;
      if (!entry.alwaysVisible && entry.dist > fadeStart) {
        const u = Math.max(0, Math.min(1, (budgetCutoffDist - entry.dist) / denom));
        entry.opacity *= u * u * (3 - 2 * u);
      }
    }
    visible.length = maxSlots;
  }
  if (maxScreenArea !== undefined) {
    applyPhenomenonAreaBudget(visible, maxScreenArea);
  }
  return visible;
}

/**
 * Resolve any `rogue-star` v2 address (intra-galactic or intergalactic) into a planetless
 * `StarSystem` so rogue stars render with the full 3D Living Star photosphere, prominence,
 * spicule, and corona pipeline rather than the legacy phenomenon sphere fallback.
 */
export function resolveRogueStarSystem(seed: string, address: Address): StarSystem {
  const r = rogueStarRecipe(seed, address);
  const cls: StarClass =
    r.tempK >= 22_000
      ? 'O'
      : r.tempK >= 10_500
        ? 'B'
        : r.tempK >= 7_400
          ? 'A'
          : r.tempK >= 6_300
            ? 'F'
            : r.tempK >= 5_100
              ? 'G'
              : r.tempK >= 3_800
                ? 'K'
                : 'M';
  const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|rogue-morph|v2`));
  const roll = rng.next();
  let star: Star;
  if (roll < 0.06) {
    star = starProfile('D', 'white-dwarf');
  } else if (roll < 0.11) {
    star = starProfile('L', 'brown-dwarf');
  } else if (roll < 0.14) {
    star = starProfile('D', 'pulsar');
  } else if (roll < 0.165 && r.tempK >= 10_500) {
    star = starProfile('O', 'wolf-rayet');
  } else if (roll < 0.25 && r.tempK <= 5_200) {
    star = { ...starProfile(cls, 'giant'), temperatureK: r.tempK, color: r.color };
  } else {
    star = {
      ...starProfile(cls),
      temperatureK: r.tempK,
      color: r.color,
      ...(cls === 'A' || cls === 'B' ? { oblateness: rng.range(0.84, 0.96) } : {}),
    };
  }
  return {
    version: SYSTEM_VERSION,
    star,
    planets: [],
  };
}
