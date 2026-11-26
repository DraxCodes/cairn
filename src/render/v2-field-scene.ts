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

function packBodyInstance(
  out: Float32Array,
  index: number,
  centerUnits: Vec3,
  kindCode: number,
  axisUUnits: Vec3,
  axisVUnits: Vec3,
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
  out[b + 0] = centerUnits.x;
  out[b + 1] = centerUnits.y;
  out[b + 2] = centerUnits.z;
  out[b + 3] = kindCode;

  out[b + 4] = axisUUnits.x;
  out[b + 5] = axisUUnits.y;
  out[b + 6] = axisUUnits.z;
  out[b + 7] = arms;

  out[b + 8] = axisVUnits.x;
  out[b + 9] = axisVUnits.y;
  out[b + 10] = axisVUnits.z;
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

  let write = 0;

  // Instance 0: home galaxy's continuous procedural gas/dust/bulge body behind the 60k stars.
  if (originRecipe && homeCentreRelM && homeBodyOpacity > 0.005 && write < V2_BODY_MAX_INSTANCES) {
    const cx = (homeCentreRelM.x - camera.x) / scaleM;
    const cy = (homeCentreRelM.y - camera.y) / scaleM;
    const cz = (homeCentreRelM.z - camera.z) / scaleM;
    const radiusUnits = originRecipe.radiusM / scaleM;
    const discBasis = galaxyDiscBasis(originRecipe.orientation);
    const salt = (fnv1a32(`${seed}|home-body`) % 10000) / 100;

    packBodyInstance(
      out,
      write,
      { x: cx, y: cy, z: cz },
      kindCodeFor('galaxy', originRecipe.morphology),
      {
        x: discBasis.u.x * radiusUnits,
        y: discBasis.u.y * radiusUnits,
        z: discBasis.u.z * radiusUnits,
      },
      {
        x: discBasis.v.x * radiusUnits,
        y: discBasis.v.y * radiusUnits,
        z: discBasis.v.z * radiusUnits,
      },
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
    const distanceM = Math.hypot(dx, dy, dz);
    if (!(distanceM > 0)) return;

    // Project camera-relative direction onto view basis for fast frustum culling + hit-box position.
    const camDot = dx * basis.forward.x + dy * basis.forward.y + dz * basis.forward.z;
    if (camDot <= 0) return;

    const rightDot = dx * basis.right.x + dy * basis.right.y + dz * basis.right.z;
    const upDot = dx * basis.up.x + dy * basis.up.y + dz * basis.up.z;
    const ndcX = (rightDot / camDot) * (focalPx / (viewportWidthPx * 0.5));
    const ndcY = (upDot / camDot) * (focalPx / (viewportHeightPx * 0.5));

    // Allow generous margin so large nearby galaxies whose edges enter the frame still render.
    if (Math.abs(ndcX) > 1.35 || Math.abs(ndcY) > 1.35) return;

    const screenX = (ndcX * 0.5 + 0.5) * viewportWidthPx;
    const screenY = (0.5 - ndcY * 0.5) * viewportHeightPx;

    const centerUnits: Vec3 = { x: dx / scaleM, y: dy / scaleM, z: dz / scaleM };
    const salt = (fnv1a32(`${seed}|${obj.address.levels.join('.')}`) % 10000) / 100;

    if (obj.kind === 'galaxy') {
      const recipe = galaxyRecipe(seed, obj.address);
      const apparentRadiusPx = (recipe.radiusM / distanceM) * focalPx;
      // Enforce a subtle minimum angular size so distant galaxies remain visible glowing smudges
      // rather than collapsing below sub-pixel visibility.
      const minPx = isDeep ? 2.6 : 3.4;
      const effectiveRadiusM = Math.max(recipe.radiusM, (minPx * distanceM) / focalPx);
      const radiusUnits = effectiveRadiusM / scaleM;
      const discBasis = galaxyDiscBasis(recipe.orientation);

      // Keep distant galaxies below `ceil_lum 0.79` while reading brightly in the open sky.
      const brightness = isDeep ? 0.24 : Math.min(0.42, 0.22 + apparentRadiusPx * 0.004);

      packBodyInstance(
        out,
        write,
        centerUnits,
        kindCodeFor('galaxy', recipe.morphology),
        {
          x: discBasis.u.x * radiusUnits,
          y: discBasis.u.y * radiusUnits,
          z: discBasis.u.z * radiusUnits,
        },
        {
          x: discBasis.v.x * radiusUnits,
          y: discBasis.v.y * radiusUnits,
          z: discBasis.v.z * radiusUnits,
        },
        recipe.armCount,
        recipe.spiralPitch,
        recipe.barStrength,
        recipe.bulgeRadius,
        recipe.armSpread,
        recipe.armNoise,
        recipe.dustOpacity,
        recipe.emissionOpacity,
        brightness,
        salt,
        recipe.coreColor,
        recipe.hiiDensity,
        recipe.outerArmColor,
        radiusUnits,
      );
      write += 1;

      const hitRadiusPx = Math.max(8, apparentRadiusPx);
      hits.push({
        address: obj.address,
        kind: 'galaxy',
        name: v2ObjectName(seed, obj.address, 'galaxy'),
        subtitle: `${recipe.morphology} galaxy · ${formatDistanceLabel(distanceM)}`,
        distanceM,
        screenX,
        screenY,
        radiusPx: hitRadiusPx,
      });
    } else {
      // Intergalactic rogue star, black hole, or megastructure — enforce a visible beacon footprint
      // so the user can actually spot and visit intergalactic anomalies across Mpc voids.
      const minPx = obj.kind === 'rogue-star' ? 3.5 : 5.5;
      const effectiveRadiusM = Math.max(obj.radiusM, (minPx * distanceM) / focalPx);
      const radiusUnits = effectiveRadiusM / scaleM;

      let coreColor: Rgb = [1, 0.9, 0.7];
      let armColor: Rgb = [0.4, 0.85, 1.0];
      let subtitle = `${obj.kind} · ${formatDistanceLabel(distanceM)}`;
      let brightness = 0.45;

      if (obj.kind === 'rogue-star') {
        const r = rogueStarRecipe(seed, obj.address);
        coreColor = r.color;
        armColor = r.color;
        subtitle = `rogue star (${Math.round(r.tempK)} K) · ${formatDistanceLabel(distanceM)}`;
        brightness = 0.52;
      } else if (obj.kind === 'black-hole') {
        const bh = blackHoleRecipe(seed, obj.address);
        coreColor = bh.innerColor;
        armColor = bh.outerColor;
        subtitle = `${bh.diskStyle} black hole · ${formatDistanceLabel(distanceM)}`;
        brightness = 0.55;
      } else if (obj.kind === 'megastructure') {
        const mega = megastructureRecipe(seed, obj.address);
        coreColor = mega.metalColor;
        armColor = mega.emissiveColor;
        subtitle = `${mega.style} ${mega.kind} · ${formatDistanceLabel(distanceM)}`;
        brightness = 0.58;
      }

      packBodyInstance(
        out,
        write,
        centerUnits,
        kindCodeFor(obj.kind),
        { x: radiusUnits, y: 0, z: 0 },
        { x: 0, y: radiusUnits, z: 0 },
        0,
        0,
        0,
        0.2,
        0.4,
        0.2,
        0,
        0.6,
        brightness,
        salt,
        coreColor,
        0,
        armColor,
        radiusUnits,
      );
      write += 1;

      hits.push({
        address: obj.address,
        kind: obj.kind,
        name: v2ObjectName(seed, obj.address, obj.kind),
        subtitle,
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
