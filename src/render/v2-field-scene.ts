/**
 * Packs the v2 hybrid galaxy body (instance 0) + dense multi-galaxy & intergalactic sky
 * (instances 1..N) into `Float32Array` buffers for `galaxy-body.wgsl`, alongside screen-space
 * hover hit targets derived directly from the uploaded instances.
 */

import { sameAddress, type Address } from '../frame/address';
import { fnv1a32 } from '../lib/hash';
import type { Camera } from '../state/url-state';
import { cameraBasis, FOV_Y_RAD, multiply, reverseZProjection, viewFromBasis, type Vec3 } from './camera';
import type { RootPosition } from '../universe/layout';
import { MPC_M } from '../universe/layout';
import {
  galaxyDiscBasis,
  galaxyRecipe,
  queryDeepField,
  queryLocalField,
  rogueStarRecipe,
  blackHoleRecipe,
  megastructureRecipe,
  v2ObjectName,
  type GalaxyMorphology,
  type GalaxyRecipe,
  type IntergalacticKind,
  type Rgb,
  type SpatialObject,
} from '../universe/v2';

/** 7 × vec4f per body instance = 28 floats (112 bytes). */
export const BODY_INSTANCE_FLOATS = 28;
export const V2_BODY_MAX_INSTANCES = 1600;
export const V2_LOCAL_QUERY_RADIUS_CELLS = 3;
export const V2_DEEP_QUERY_RADIUS_SUPER_CELLS = 4;

const NEAR_UNITS = 0.002;

const MORPHOLOGY_CODE: Record<GalaxyMorphology, number> = {
  spiral: 0,
  'barred-spiral': 1,
  elliptical: 2,
  lenticular: 3,
  irregular: 4,
  ring: 5,
};

function kindCodeFor(kind: IntergalacticKind, morphology?: GalaxyMorphology): number {
  if (kind === 'galaxy') return MORPHOLOGY_CODE[morphology ?? 'spiral'];
  if (kind === 'rogue-star') return 6;
  if (kind === 'black-hole') return 7;
  return 8;
}

export interface V2SkySelection {
  readonly local: readonly SpatialObject[];
  readonly deep: readonly SpatialObject[];
}

export interface V2FieldHit {
  readonly address: Address;
  readonly kind: IntergalacticKind;
  readonly name: string;
  readonly subtitle: string;
  readonly distanceM: number;
  readonly screenX: number;
  readonly screenY: number;
  readonly radiusPx: number;
}

export interface V2BodyFrame {
  readonly instances: Float32Array;
  readonly count: number;
  readonly hits: readonly V2FieldHit[];
  readonly localCount: number;
  readonly deepCount: number;
  readonly viewProjection: Float32Array;
  readonly cameraRight: Vec3;
  readonly cameraUp: Vec3;
}

/**
 * Query local and deep-field intergalactic objects around `cameraRootPos`, excluding `originAddress`.
 * Keyed on camera position only (not orientation), so dragging/orbiting never re-walks the grid.
 */
export function selectV2SkyObjects(
  seed: string,
  originAddress: Address,
  cameraRootPos: RootPosition,
): V2SkySelection {
  const local = queryLocalField(seed, cameraRootPos, V2_LOCAL_QUERY_RADIUS_CELLS).filter(
    (obj) => !sameAddress(obj.address, originAddress),
  );
  const deep = queryDeepField(
    seed,
    cameraRootPos,
    V2_DEEP_QUERY_RADIUS_SUPER_CELLS,
    V2_LOCAL_QUERY_RADIUS_CELLS,
  ).filter((obj) => !sameAddress(obj.address, originAddress));
  return { local, deep };
}

function formatDistanceLabel(distanceM: number): string {
  const mpc = distanceM / MPC_M;
  if (mpc >= 0.5) return `${mpc.toFixed(1)} Mpc`;
  const kpc = mpc * 1000;
  return `${kpc.toFixed(0)} kpc`;
}

interface PreparedSkyObject {
  readonly kindCode: number;
  readonly name: string;
  readonly subtitlePrefix: string;
  readonly radiusM: number;
  readonly salt: number;
  readonly arms: number;
  readonly pitch: number;
  readonly barStrength: number;
  readonly bulgeRadius: number;
  readonly armSpread: number;
  readonly armNoise: number;
  readonly dustOpacity: number;
  readonly emissionOpacity: number;
  readonly hiiDensity: number;
  readonly coreColor: Rgb;
  readonly armColor: Rgb;
  readonly discU: Vec3 | null;
  readonly discV: Vec3 | null;
}

const preparedSkyCache = new WeakMap<SpatialObject, { seed: string; data: PreparedSkyObject }>();
const homeBasisCache = new WeakMap<GalaxyRecipe, { u: Vec3; v: Vec3 }>();
const homeSaltCache = new Map<string, number>();

function getPreparedSkyObject(seed: string, obj: SpatialObject): PreparedSkyObject {
  const cached = preparedSkyCache.get(obj);
  if (cached && cached.seed === seed) return cached.data;

  const salt = (fnv1a32(`${seed}|${obj.address.levels.join('.')}`) % 10000) / 100;
  let data: PreparedSkyObject;

  if (obj.kind === 'galaxy') {
    const recipe = galaxyRecipe(seed, obj.address);
    const discBasis = galaxyDiscBasis(recipe.orientation);
    data = {
      kindCode: kindCodeFor('galaxy', recipe.morphology),
      name: v2ObjectName(seed, obj.address, 'galaxy'),
      subtitlePrefix: `${recipe.morphology} galaxy`,
      radiusM: recipe.radiusM,
      salt,
      arms: recipe.armCount,
      pitch: recipe.spiralPitch,
      barStrength: recipe.barStrength,
      bulgeRadius: recipe.bulgeRadius,
      armSpread: recipe.armSpread,
      armNoise: recipe.armNoise,
      dustOpacity: recipe.dustOpacity,
      emissionOpacity: recipe.emissionOpacity,
      hiiDensity: recipe.hiiDensity,
      coreColor: recipe.coreColor,
      armColor: recipe.outerArmColor,
      discU: discBasis.u,
      discV: discBasis.v,
    };
  } else {
    let coreColor: Rgb = [1, 0.9, 0.7];
    let armColor: Rgb = [0.4, 0.85, 1.0];
    let subtitlePrefix: string = obj.kind;

    if (obj.kind === 'rogue-star') {
      const r = rogueStarRecipe(seed, obj.address);
      coreColor = r.color;
      armColor = r.color;
      subtitlePrefix = `rogue star (${Math.round(r.tempK)} K)`;
    } else if (obj.kind === 'black-hole') {
      const bh = blackHoleRecipe(seed, obj.address);
      coreColor = bh.innerColor;
      armColor = bh.outerColor;
      subtitlePrefix = `${bh.diskStyle} black hole`;
    } else if (obj.kind === 'megastructure') {
      const mega = megastructureRecipe(seed, obj.address);
      coreColor = mega.metalColor;
      armColor = mega.emissiveColor;
      subtitlePrefix = `${mega.style} ${mega.kind}`;
    }

    data = {
      kindCode: kindCodeFor(obj.kind),
      name: v2ObjectName(seed, obj.address, obj.kind),
      subtitlePrefix,
      radiusM: obj.radiusM,
      salt,
      arms: 0,
      pitch: 0,
      barStrength: 0,
      bulgeRadius: 0.2,
      armSpread: 0.4,
      armNoise: 0.2,
      dustOpacity: 0,
      emissionOpacity: 0.6,
      hiiDensity: 0,
      coreColor,
      armColor,
      discU: null,
      discV: null,
    };
  }

  preparedSkyCache.set(obj, { seed, data });
  return data;
}

function packBodyInstance(
  out: Float32Array,
  index: number,
  cx: number,
  cy: number,
  cz: number,
  kindCode: number,
  ux: number,
  uy: number,
  uz: number,
  vx: number,
  vy: number,
  vz: number,
  arms: number,
  pitch: number,
  barStrength: number,
  bulgeRadius: number,
  armSpread: number,
  armNoise: number,
  dustOpacity: number,
  emissionOpacity: number,
  brightness: number,
  seedSalt: number,
  coreColor: Rgb,
  hiiDensity: number,
  armColor: Rgb,
  radiusUnits: number,
): void {
  const b = index * BODY_INSTANCE_FLOATS;
  out[b + 0] = cx;
  out[b + 1] = cy;
  out[b + 2] = cz;
  out[b + 3] = kindCode;

  out[b + 4] = ux;
  out[b + 5] = uy;
  out[b + 6] = uz;
  out[b + 7] = arms;

  out[b + 8] = vx;
  out[b + 9] = vy;
  out[b + 10] = vz;
  out[b + 11] = pitch;

  out[b + 12] = barStrength;
  out[b + 13] = bulgeRadius;
  out[b + 14] = armSpread;
  out[b + 15] = armNoise;

  out[b + 16] = dustOpacity;
  out[b + 17] = emissionOpacity;
  out[b + 18] = brightness;
  out[b + 19] = seedSalt;

  out[b + 20] = coreColor[0];
  out[b + 21] = coreColor[1];
  out[b + 22] = coreColor[2];
  out[b + 23] = hiiDensity;

  out[b + 24] = armColor[0];
  out[b + 25] = armColor[1];
  out[b + 26] = armColor[2];
  out[b + 27] = radiusUnits;
}

export function writeV2BodyFrame(
  out: Float32Array,
  seed: string,
  originAddress: Address,
  originRecipe: GalaxyRecipe | null,
  homeCentreRelM: Vec3 | null,
  homeBodyOpacity: number,
  sky: V2SkySelection,
  camera: Camera,
  originRootPos: RootPosition,
  scaleM: number,
  viewportWidthPx: number,
  viewportHeightPx: number,
): V2BodyFrame {
  const aspect = viewportWidthPx / Math.max(1, viewportHeightPx);
  const focalPx = viewportHeightPx / (2 * Math.tan(FOV_Y_RAD / 2));
  const basis = cameraBasis(camera.yaw, camera.pitch);
  const viewProjection = multiply(reverseZProjection(aspect, NEAR_UNITS), viewFromBasis(basis));
  const invScaleM = 1 / scaleM;
  const invFocalPx = 1 / focalPx;
  const ndcScaleX = focalPx / (viewportWidthPx * 0.5);
  const ndcScaleY = focalPx / (viewportHeightPx * 0.5);
  const fwdX = basis.forward.x;
  const fwdY = basis.forward.y;
  const fwdZ = basis.forward.z;
  const rightX = basis.right.x;
  const rightY = basis.right.y;
  const rightZ = basis.right.z;
  const upX = basis.up.x;
  const upY = basis.up.y;
  const upZ = basis.up.z;

  let write = 0;

  // Instance 0: home galaxy's continuous procedural gas/dust/bulge body behind the 60k stars.
  if (originRecipe && homeCentreRelM && homeBodyOpacity > 0.005 && write < V2_BODY_MAX_INSTANCES) {
    const cx = (homeCentreRelM.x - camera.x) * invScaleM;
    const cy = (homeCentreRelM.y - camera.y) * invScaleM;
    const cz = (homeCentreRelM.z - camera.z) * invScaleM;
    const radiusUnits = originRecipe.radiusM * invScaleM;
    let discBasis = homeBasisCache.get(originRecipe);
    if (!discBasis) {
      const full = galaxyDiscBasis(originRecipe.orientation);
      discBasis = { u: full.u, v: full.v };
      homeBasisCache.set(originRecipe, discBasis);
    }
    let salt = homeSaltCache.get(seed);
    if (salt === undefined) {
      salt = (fnv1a32(`${seed}|home-body`) % 10000) / 100;
      homeSaltCache.set(seed, salt);
    }

    packBodyInstance(
      out,
      write,
      cx,
      cy,
      cz,
      kindCodeFor('galaxy', originRecipe.morphology),
      discBasis.u.x * radiusUnits,
      discBasis.u.y * radiusUnits,
      discBasis.u.z * radiusUnits,
      discBasis.v.x * radiusUnits,
      discBasis.v.y * radiusUnits,
      discBasis.v.z * radiusUnits,
      originRecipe.armCount,
      originRecipe.spiralPitch,
      originRecipe.barStrength,
      originRecipe.bulgeRadius,
      originRecipe.armSpread,
      originRecipe.armNoise,
      originRecipe.dustOpacity,
      originRecipe.emissionOpacity,
      homeBodyOpacity,
      salt,
      originRecipe.coreColor,
      originRecipe.hiiDensity,
      originRecipe.outerArmColor,
      radiusUnits,
    );
    write += 1;
  }

  // Camera root position in metres (double precision).
  const camRootX = originRootPos.x + camera.x;
  const camRootY = originRootPos.y + camera.y;
  const camRootZ = originRootPos.z + camera.z;

  const hits: V2FieldHit[] = [];
  let localCount = 0;
  let deepCount = 0;

  const emitSkyObject = (obj: SpatialObject, isDeep: boolean): void => {
    if (write >= V2_BODY_MAX_INSTANCES) return;
    if (sameAddress(obj.address, originAddress)) return;

    const dx = obj.position.x - camRootX;
    const dy = obj.position.y - camRootY;
    const dz = obj.position.z - camRootZ;
    const distanceM = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(distanceM > 0)) return;

    // Project camera-relative direction onto view basis for fast frustum culling + hit-box position.
    const camDot = dx * fwdX + dy * fwdY + dz * fwdZ;
    if (camDot <= 0) return;

    const rightDot = dx * rightX + dy * rightY + dz * rightZ;
    const upDot = dx * upX + dy * upY + dz * upZ;
    const ndcX = (rightDot / camDot) * ndcScaleX;
    const ndcY = (upDot / camDot) * ndcScaleY;

    // Allow generous margin so large nearby galaxies whose edges enter the frame still render.
    if (ndcX > 1.35 || ndcX < -1.35 || ndcY > 1.35 || ndcY < -1.35) return;

    const screenX = (ndcX * 0.5 + 0.5) * viewportWidthPx;
    const screenY = (0.5 - ndcY * 0.5) * viewportHeightPx;

    const prep = getPreparedSkyObject(seed, obj);
    const cx = dx * invScaleM;
    const cy = dy * invScaleM;
    const cz = dz * invScaleM;

    if (obj.kind === 'galaxy') {
      const apparentRadiusPx = (prep.radiusM / distanceM) * focalPx;
      // Enforce a subtle minimum angular size so distant galaxies remain visible pinpoint/miniature
      // gems rather than collapsing below sub-pixel visibility or turning into oversized blurs.
      const minPx = isDeep ? 1.5 : 2.1;
      const minRadiusM = minPx * distanceM * invFocalPx;
      const effectiveRadiusM = prep.radiusM > minRadiusM ? prep.radiusM : minRadiusM;
      const radiusUnits = effectiveRadiusM * invScaleM;
      const discU = prep.discU!;
      const discV = prep.discV!;

      // Keep distant galaxies subtle and crisp while letting large nearby neighbors shine cleanly.
      const brightness = isDeep ? 0.16 : Math.min(0.42, 0.18 + apparentRadiusPx * 0.0045);

      packBodyInstance(
        out,
        write,
        cx,
        cy,
        cz,
        prep.kindCode,
        discU.x * radiusUnits,
        discU.y * radiusUnits,
        discU.z * radiusUnits,
        discV.x * radiusUnits,
        discV.y * radiusUnits,
        discV.z * radiusUnits,
        prep.arms,
        prep.pitch,
        prep.barStrength,
        prep.bulgeRadius,
        prep.armSpread,
        prep.armNoise,
        prep.dustOpacity,
        prep.emissionOpacity,
        brightness,
        prep.salt,
        prep.coreColor,
        prep.hiiDensity,
        prep.armColor,
        radiusUnits,
      );
      write += 1;

      const hitRadiusPx = apparentRadiusPx > 8 ? apparentRadiusPx : 8;
      hits.push({
        address: obj.address,
        kind: 'galaxy',
        name: prep.name,
        subtitle: `${prep.subtitlePrefix} · ${formatDistanceLabel(distanceM)}`,
        distanceM,
        screenX,
        screenY,
        radiusPx: hitRadiusPx,
      });
    } else {
      // Intergalactic rogue star, black hole, or megastructure — enforce a visible beacon footprint
      // so the user can actually spot and visit intergalactic anomalies across Mpc voids.
      const minPx = obj.kind === 'rogue-star' ? 3.5 : 5.5;
      const minRadiusM = minPx * distanceM * invFocalPx;
      const effectiveRadiusM = obj.radiusM > minRadiusM ? obj.radiusM : minRadiusM;
      const radiusUnits = effectiveRadiusM * invScaleM;
      const brightness =
        obj.kind === 'rogue-star'
          ? 0.52
          : obj.kind === 'black-hole'
            ? 0.55
            : obj.kind === 'megastructure'
              ? 0.58
              : 0.45;

      packBodyInstance(
        out,
        write,
        cx,
        cy,
        cz,
        prep.kindCode,
        radiusUnits,
        0,
        0,
        0,
        radiusUnits,
        0,
        0,
        0,
        0,
        0.2,
        0.4,
        0.2,
        0,
        0.6,
        brightness,
        prep.salt,
        prep.coreColor,
        0,
        prep.armColor,
        radiusUnits,
      );
      write += 1;

      hits.push({
        address: obj.address,
        kind: obj.kind,
        name: prep.name,
        subtitle: `${prep.subtitlePrefix} · ${formatDistanceLabel(distanceM)}`,
        distanceM,
        screenX,
        screenY,
        radiusPx: 10,
      });
    }

    if (isDeep) deepCount += 1;
    else localCount += 1;
  };

  for (const obj of sky.local) emitSkyObject(obj, false);
  for (const obj of sky.deep) emitSkyObject(obj, true);

  return {
    instances: out,
    count: write,
    hits,
    localCount,
    deepCount,
    viewProjection,
    cameraRight: basis.right,
    cameraUp: basis.up,
  };
}
