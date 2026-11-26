/**
 * Morphology-matched 60k node population generator for v2 galaxies.
 *
 * Samples discrete addressable nodes (`star-system`, `nebula`, `black-hole`, `supernova`,
 * `megastructure`) from the same `GalaxyRecipe` that drives `galaxy-body.wgsl`, so discrete
 * stars and continuous gas/dust arms align cleanly without cinnamon-roll rings.
 */

import { formatAddress, type Address } from '../../frame/address';
import { fnv1a32 } from '../../lib/hash';
import { createRng, type Rng } from '../../lib/random';
import {
  DISC_SCALE_LENGTH_FRACTION,
  DISC_THICKNESS_FRACTION,
  LOCAL_RADIUS_M,
  type GalaxyShape,
  type Vec3,
} from '../disc';
import { GALAXY_TIER_STARS, type Galaxy, type GalaxyStar, type GalaxyTier } from '../galaxy';
import { sectorCountForSize, sectorIndexForAngle } from '../levels';
import { GALAXY_RADIUS_MAX_M } from '../../render/scale';
import { v2NodeAddress, v2ObjectOf, v2SmbhAddress } from './address';
import { galaxyRecipe, type GalaxyOrientation, type GalaxyRecipe, type Rgb } from './recipes';
import { classifyNode } from './taxonomy';

export const V2_GALAXY_VERSION = 2;

export interface GalaxyDiscBasis {
  readonly u: Vec3;
  readonly v: Vec3;
  readonly normal: Vec3;
}

function gaussian(rng: Rng): number {
  const u1 = Math.max(1e-9, rng.next());
  const u2 = rng.next();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Transform a disc-local vector `(x, y, z)` (with `x, z` in the galactic plane and `y` normal
 * to it) into root/world orientation using `yaw` (around Y), `roll` (around Z), then `tilt` (around X).
 */
export function rotateGalaxyPoint(p: Vec3, orientation: GalaxyOrientation): Vec3 {
  // 1. Yaw about Y (in-plane spin)
  const cy = Math.cos(orientation.yawRad);
  const sy = Math.sin(orientation.yawRad);
  const x1 = p.x * cy + p.z * sy;
  const y1 = p.y;
  const z1 = -p.x * sy + p.z * cy;

  // 2. Roll about Z
  const cz = Math.cos(orientation.rollRad);
  const sz = Math.sin(orientation.rollRad);
  const x2 = x1 * cz - y1 * sz;
  const y2 = x1 * sz + y1 * cz;
  const z2 = z1;

  // 3. Tilt about X (matches GALACTIC_PLANE_TILT_RAD when roll === 0)
  const cx = Math.cos(orientation.tiltRad);
  const sx = Math.sin(orientation.tiltRad);
  return {
    x: x2,
    y: y2 * cx - z2 * sx,
    z: y2 * sx + z2 * cx,
  };
}

/**
 * Orthonormal basis `(u, v, normal)` for a galaxy's disc plane in world space.
 * `u` maps to `uv.x` (`theta = 0`) and `v` maps to `uv.y` (`theta = pi/2`) in `galaxy-body.wgsl`.
 */
export function galaxyDiscBasis(orientation: GalaxyOrientation): GalaxyDiscBasis {
  return {
    u: rotateGalaxyPoint({ x: 1, y: 0, z: 0 }, orientation),
    v: rotateGalaxyPoint({ x: 0, y: 0, z: 1 }, orientation),
    normal: rotateGalaxyPoint({ x: 0, y: 1, z: 0 }, orientation),
  };
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.max(0, Math.min(1, t));
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function sampleLocalStar(rng: Rng): Vec3 {
  const u = rng.next();
  const r =
    LOCAL_RADIUS_M *
    1.25 *
    (Math.cbrt(u) / Math.pow(Math.max(0.08, 1 - u * 0.94), 0.75));
  const cosPolar = rng.range(-1, 1);
  const sinPolar = Math.sqrt(Math.max(0, 1 - cosPolar * cosPolar));
  const azimuth = rng.range(0, Math.PI * 2);
  return {
    x: r * sinPolar * Math.cos(azimuth),
    y: r * cosPolar,
    z: r * sinPolar * Math.sin(azimuth),
  };
}

function sampleMorphologyPoint(
  rng: Rng,
  recipe: GalaxyRecipe,
): {
  local: Vec3;
  rNorm: number;
  azimuth: number;
  inBulge: boolean;
  inHalo: boolean;
  onArm: number;
} {
  const R = recipe.radiusM;
  const thick = Math.max(DISC_THICKNESS_FRACTION, recipe.diskThicknessFraction);

  if (recipe.morphology === 'elliptical') {
    const rNorm = Math.pow(rng.next(), 0.48) * 0.95;
    const cosP = rng.range(-1, 1);
    const sinP = Math.sqrt(Math.max(0, 1 - cosP * cosP));
    const az = rng.range(0, Math.PI * 2);
    const r = rNorm * R;
    return {
      local: {
        x: r * sinP * Math.cos(az),
        y: r * cosP * recipe.bulgeFlattening,
        z: r * sinP * Math.sin(az),
      },
      rNorm,
      azimuth: az,
      inBulge: true,
      inHalo: false,
      onArm: 0,
    };
  }

  if (recipe.morphology === 'irregular') {
    const clusterCount = 6;
    const c = rng.int(0, clusterCount - 1);
    // Deterministic cluster center per index via simple trig spread
    const cAngle = c * 2.39996 + recipe.orientation.yawRad;
    const cDist = (0.15 + 0.55 * ((c + 0.5) / clusterCount)) * R;
    const cx = cDist * Math.cos(cAngle);
    const cz = cDist * Math.sin(cAngle);
    const spread = 0.24 * R;
    const x = cx + gaussian(rng) * spread;
    const z = cz + gaussian(rng) * spread;
    const y = gaussian(rng) * thick * 1.8 * R;
    const rNorm = Math.min(1, Math.hypot(x, z) / R);
    return {
      local: { x, y, z },
      rNorm,
      azimuth: Math.atan2(z, x),
      inBulge: false,
      inHalo: rNorm > 0.72,
      onArm: 0.65,
    };
  }

  if (recipe.morphology === 'ring') {
    const roll = rng.next();
    if (roll < 0.28) {
      const rNorm = recipe.bulgeRadius * Math.cbrt(rng.next());
      const cosP = rng.range(-1, 1);
      const sinP = Math.sqrt(Math.max(0, 1 - cosP * cosP));
      const az = rng.range(0, Math.PI * 2);
      const r = rNorm * R;
      return {
        local: {
          x: r * sinP * Math.cos(az),
          y: r * cosP * recipe.bulgeFlattening,
          z: r * sinP * Math.sin(az),
        },
        rNorm,
        azimuth: az,
        inBulge: true,
        inHalo: false,
        onArm: 0,
      };
    }
    const az = rng.range(0, Math.PI * 2);
    const rNorm = Math.max(0.05, Math.min(1, 0.58 + gaussian(rng) * 0.095));
    const r = rNorm * R;
    return {
      local: {
        x: r * Math.cos(az),
        y: gaussian(rng) * thick * R,
        z: r * Math.sin(az),
      },
      rNorm,
      azimuth: az,
      inBulge: false,
      inHalo: false,
      onArm: 0.9,
    };
  }

  // Spiral, barred-spiral, lenticular
  const bulgeProb = recipe.morphology === 'lenticular' ? 0.34 : 0.19;
  const barProb = recipe.barStrength > 0.2 ? 0.13 * recipe.barStrength : 0;
  const haloProb = recipe.haloFraction;
  const u = rng.next();

  if (u < bulgeProb) {
    const rNorm = recipe.bulgeRadius * 1.15 * Math.cbrt(rng.next());
    const cosP = rng.range(-1, 1);
    const sinP = Math.sqrt(Math.max(0, 1 - cosP * cosP));
    const az = rng.range(0, Math.PI * 2);
    const r = rNorm * R;
    return {
      local: {
        x: r * sinP * Math.cos(az),
        y: r * cosP * recipe.bulgeFlattening,
        z: r * sinP * Math.sin(az),
      },
      rNorm,
      azimuth: az,
      inBulge: true,
      inHalo: false,
      onArm: 0,
    };
  }

  if (u < bulgeProb + barProb) {
    // Elongated central bar aligned with local +X/-X (`uv.x` in galaxy-body.wgsl)
    const halfLen = (0.24 + recipe.barLength * 0.45) * R;
    const x = gaussian(rng) * halfLen * 0.55;
    const z = gaussian(rng) * halfLen * 0.16;
    const y = gaussian(rng) * thick * 1.2 * R;
    const rNorm = Math.min(1, Math.hypot(x, z) / R);
    return {
      local: { x, y, z },
      rNorm,
      azimuth: Math.atan2(z, x),
      inBulge: true,
      inHalo: false,
      onArm: 0.25,
    };
  }

  if (u < bulgeProb + barProb + haloProb) {
    const rNorm = Math.min(1, Math.pow(rng.next(), 0.6) * 1.05);
    const cosP = rng.range(-1, 1);
    const sinP = Math.sqrt(Math.max(0, 1 - cosP * cosP));
    const az = rng.range(0, Math.PI * 2);
    const r = rNorm * R;
    return {
      local: {
        x: r * sinP * Math.cos(az),
        y: r * cosP * 0.45,
        z: r * sinP * Math.sin(az),
      },
      rNorm,
      azimuth: az,
      inBulge: false,
      inHalo: true,
      onArm: 0,
    };
  }

  // Smooth exponential radial draw
  const scale = DISC_SCALE_LENGTH_FRACTION;
  let rNorm = -scale * Math.log(1 - rng.next() * 0.96);
  rNorm = Math.max(0.04, Math.min(1.0, rNorm));
  const r = rNorm * R;

  if (recipe.morphology === 'lenticular' || recipe.armCount < 2 || rng.chance(0.32)) {
    // Smooth inter-arm exponential disc population (keeps lanes misty, never empty)
    const az = rng.range(0, Math.PI * 2);
    return {
      local: {
        x: r * Math.cos(az),
        y: gaussian(rng) * thick * R,
        z: r * Math.sin(az),
      },
      rNorm,
      azimuth: az,
      inBulge: false,
      inHalo: false,
      onArm: 0.15,
    };
  }

  // Organic spiral arm placement matching `galaxy-body.wgsl` phase:
  // `theta = pitch * log(max(rNorm, 0.045)) + armIdx * 2π / armCount`
  const armIdx = rng.int(0, recipe.armCount - 1);
  const armOffset = (armIdx * Math.PI * 2) / recipe.armCount;
  const ridgeTheta = recipe.spiralPitch * Math.log(Math.max(rNorm, 0.045)) + armOffset;
  const angularJitter = gaussian(rng) * (0.28 + recipe.armSpread * 0.55);
  const az = ridgeTheta + angularJitter;
  const onArm = Math.exp(-(angularJitter * angularJitter) / (2 * 0.35 * 0.35));

  return {
    local: {
      x: r * Math.cos(az),
      y: gaussian(rng) * thick * R * (0.85 + 0.4 * rNorm),
      z: r * Math.sin(az),
    },
    rNorm,
    azimuth: az,
    inBulge: false,
    inHalo: false,
    onArm,
  };
}

function recipeToShape(recipe: GalaxyRecipe): GalaxyShape {
  return {
    armCount: Math.max(2, recipe.armCount),
    armSweepRad: recipe.spiralPitch * Math.log(1 / 0.045),
    scaleLengthFraction: DISC_SCALE_LENGTH_FRACTION,
    winding: recipe.spiralPitch,
    bulgeFraction: recipe.bulgeDensity,
    bulgeRadiusFraction: recipe.bulgeRadius,
    bulgeFlattening: recipe.bulgeFlattening,
    barStrength: recipe.barStrength,
    haloFraction: recipe.haloFraction,
    dustDepth: recipe.dustOpacity,
    colourAge: 0.5,
  };
}

/**
 * Compute the galactic centre offset relative to the home star (`{0, 0, 0}`), in metres.
 * Home sits at ~0.55 R along the rotated disc plane so the disc band crosses the orrery sky.
 */
export function galaxyCentreOffsetV2(recipe: GalaxyRecipe): Vec3 {
  const homeLocal: Vec3 = { x: 0.55 * recipe.radiusM, y: 0, z: 0 };
  const worldHome = rotateGalaxyPoint(homeLocal, recipe.orientation);
  return { x: -worldHome.x, y: -worldHome.y, z: -worldHome.z };
}

export function generateGalaxyV2(seed: string, address: Address, tier: GalaxyTier): Galaxy {
  const obj = v2ObjectOf(address) ?? address;
  const recipe = galaxyRecipe(seed, obj);
  const counts = GALAXY_TIER_STARS[tier];
  const centre = galaxyCentreOffsetV2(recipe);
  const sectors = sectorCountForSize(Math.min(1, recipe.radiusM / GALAXY_RADIUS_MAX_M));

  const home: GalaxyStar = {
    address: obj,
    x: 0,
    y: 0,
    z: 0,
    brightness: 1,
    color: [1, 0.96, 0.9],
    size: 1.6,
    home: true,
  };

  const stars: GalaxyStar[] = [home];
  const localRng = createRng(fnv1a32(`${seed}|${formatAddress(obj)}|v2-local`));
  const discRng = createRng(fnv1a32(`${seed}|${formatAddress(obj)}|v2-disc`));

  // 1. Local field around home star (100 ly sphere)
  for (let i = 0; i < counts.local; i += 1) {
    const pos = sampleLocalStar(localRng);
    const nodeAddr = v2NodeAddress(obj, 0, i + 1);
    const base = Math.pow(localRng.next(), 2.2);
    const color = mixRgb(recipe.coreColor, recipe.outerArmColor, localRng.next() * 0.65);
    stars.push({
      address: nodeAddr,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      brightness: 0.14 + 0.86 * base,
      color,
      size: 0.6 + 0.9 * base,
      home: false,
    });
  }

  // 2. Disc / bulge / halo nodes matched to `GalaxyRecipe`
  const exclusion = LOCAL_RADIUS_M * 1.2;
  const includeSmbh = recipe.smbhEnabled && counts.disc > 0;
  const discLoopCount = includeSmbh ? counts.disc - 1 : counts.disc;

  if (includeSmbh) {
    // Grounded galactic-core SMBH: blends subtly into the bulge from afar, unmistakable up close.
    stars.push({
      address: v2SmbhAddress(obj),
      x: centre.x,
      y: centre.y,
      z: centre.z,
      brightness: 0.28,
      color: recipe.coreColor,
      size: 0.85,
      home: false,
    });
  }

  for (let i = 0; i < discLoopCount; i += 1) {
    const sample = sampleMorphologyPoint(discRng, recipe);
    const worldOffset = rotateGalaxyPoint(sample.local, recipe.orientation);
    let x = worldOffset.x + centre.x;
    let y = worldOffset.y + centre.y;
    let z = worldOffset.z + centre.z;

    const distFromHome = Math.hypot(x, y, z);
    if (distFromHome < exclusion) {
      const push = exclusion / Math.max(distFromHome, 1e-9);
      x *= push;
      y *= push;
      z *= push;
    }

    const sector = sectorIndexForAngle(sample.azimuth, sectors, 0);
    const nodeAddr = v2NodeAddress(obj, sector, counts.local + i + 1);
    const nodeKind = classifyNode(seed, nodeAddr);

    const uBright = discRng.next();
    let brightness = sample.inBulge
      ? 0.08 + 0.62 * Math.pow(uBright, 2.4)
      : 0.10 + 0.85 * Math.pow(uBright, 2.6);

    let color: Rgb;
    if (sample.inBulge) {
      color = mixRgb(recipe.coreColor, recipe.midDiskColor, discRng.range(0, 0.45));
    } else if (sample.inHalo) {
      color = mixRgb(recipe.midDiskColor, recipe.coreColor, 0.35);
      brightness *= 0.65;
    } else {
      color = mixRgb(recipe.midDiskColor, recipe.outerArmColor, Math.min(1, sample.onArm * 0.8 + sample.rNorm * 0.35));
    }

    let size = sample.inBulge ? 0.55 + 0.40 * uBright : 0.65 + 0.95 * uBright;

    // Subtle node-kind accents for non-star phenomena
    if (nodeKind === 'nebula') {
      color = mixRgb(color, recipe.hiiColor, 0.72);
      size = Math.min(1.65, size + 0.25);
    } else if (nodeKind === 'supernova') {
      color = [0.75, 0.88, 1.0];
      brightness = Math.min(1, brightness + 0.35);
      size = 1.45;
    } else if (nodeKind === 'rogue-star') {
      color = [0.85, 0.93, 1.0];
      size = Math.min(1.35, size + 0.1);
    } else if (nodeKind === 'rogue-planet') {
      color = [0.55, 0.62, 0.78];
      brightness = Math.max(0.12, brightness * 0.72);
    } else if (nodeKind === 'megastructure') {
      color = [0.45, 0.92, 1.0];
    } else if (nodeKind === 'black-hole') {
      color = [1.0, 0.78, 0.52];
    }

    stars.push({
      address: nodeAddr,
      x,
      y,
      z,
      brightness,
      color,
      size,
      home: false,
    });
  }

  return {
    version: V2_GALAXY_VERSION,
    tier,
    centre,
    radius: recipe.radiusM,
    shape: recipeToShape(recipe),
    stars,
  };
}
