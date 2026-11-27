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
import { CATALOG_NODE_INDEX_MIN, DEFAULT_CATALOG_REGISTRY } from '../catalog';
import {
  DISC_SCALE_LENGTH_FRACTION,
  DISC_THICKNESS_FRACTION,
  LOCAL_RADIUS_M,
  LY_M,
  type GalaxyShape,
  type Vec3,
} from '../disc';
import {
  V2_GALAXY_TIER_STARS,
  type Galaxy,
  type GalaxyStar,
  type GalaxyTier,
} from '../galaxy';
import { sectorCountForSize, sectorIndexForAngle } from '../levels';
import {
  ACTIVE_WORLD_CACHE,
  packCatalogNodeKey,
  resolveEntityNodeOffsetM,
  unpackStarIsLandmark,
} from '../persistence';
import { GALAXY_RADIUS_MAX_M } from '../../render/scale';
import { v2NodeAddress, v2ObjectOf, v2SmbhAddress } from './address';
import {
  galaxyDiscBasis,
  rotateGalaxyPoint,
  type GalaxyDiscBasis,
} from './galaxy-motion';
import { galaxyRecipe, type GalaxyRecipe, type Rgb } from './recipes';
import { classifyNode, type NodeKind } from './taxonomy';

export const V2_GALAXY_VERSION = 2;

/** Minimum clear radius (550 ly) around home star for procedural nebulae and supernovae, modeling the Local Bubble. */
export const LOCAL_BUBBLE_RADIUS_M = 550 * LY_M;

function applyLocalBubbleExclusion(
  x: number,
  y: number,
  z: number,
  nodeKind: NodeKind,
  saltIndex: number,
): Vec3 {
  if (nodeKind !== 'nebula' && nodeKind !== 'supernova') {
    return { x, y, z };
  }
  const dist = Math.hypot(x, y, z);
  if (dist >= LOCAL_BUBBLE_RADIUS_M) {
    return { x, y, z };
  }
  // Pure hash of the deterministic loop index so we never perturb `localRng` or `discRng`.
  const frac = (((saltIndex + 1) * 2654435761) >>> 0) / 4294967296;
  const targetDist = LOCAL_BUBBLE_RADIUS_M + frac * 1850 * LY_M;
  if (dist > 1e-9) {
    const scale = targetDist / dist;
    return { x: x * scale, y: y * scale, z: z * scale };
  }
  return { x: targetDist, y: 0, z: 0 };
}

export { galaxyDiscBasis, rotateGalaxyPoint, type GalaxyDiscBasis };

function gaussian(rng: Rng): number {
  const u1 = Math.max(1e-9, rng.next());
  const u2 = rng.next();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (Math.abs(span) < 1e-12) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / span));
  return t * t * (3 - 2 * t);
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
    const rNorm = Math.min(1.45, 0.24 * Math.pow(-Math.log(1 - rng.next() * 0.985), 1.25));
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
      const rNorm = recipe.bulgeRadius * 1.15 * Math.pow(rng.next(), 1.65);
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
  const bulgeProb = recipe.morphology === 'lenticular' ? 0.34 : 0.20;
  const barProb = recipe.barStrength > 0.2 ? 0.18 * recipe.barStrength : 0;
  const haloProb = recipe.haloFraction;
  const u = rng.next();

  if (u < bulgeProb) {
    // Centrally peaked Sérsic bulge so the galactic core glows densely instead of forming a hollow ring.
    const rNorm = recipe.bulgeRadius * 1.18 * Math.pow(rng.next(), 1.65);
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
    const halfLen = (0.20 + recipe.barLength * 0.42) * R;
    const x = gaussian(rng) * halfLen * 0.52;
    const z = gaussian(rng) * halfLen * 0.14;
    const y = gaussian(rng) * thick * 1.35 * R;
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
    const rNorm = Math.min(1.48, 0.18 + Math.pow(rng.next(), 1.55) * 1.30);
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

  if (recipe.morphology === 'lenticular' || recipe.armCount < 2 || rng.chance(0.24)) {
    // Smooth inter-arm exponential disc population (recedes softly inward instead of piling at r = 1.0)
    const rawInter = -0.25 * Math.log(1 - rng.next() * 0.985);
    const rNorm = rawInter > 0.92 ? 0.12 + 0.80 * rng.next() : 0.03 + rawInter;
    const r = rNorm * R;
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
  // For 4-arm barred spirals, bias density onto the two major arms anchored at the bar ends.
  let armIdx: number;
  let isMinorArm = false;
  if (recipe.armCount === 4 && recipe.barStrength > 0.35) {
    const major = rng.chance(0.66);
    armIdx = major ? (rng.chance(0.5) ? 0 : 2) : rng.chance(0.5) ? 1 : 3;
    isMinorArm = !major;
  } else {
    armIdx = rng.int(0, recipe.armCount - 1);
  }
  const maxArmR = isMinorArm ? 1.18 : 1.38;
  const rawArm = -0.33 * Math.log(1 - rng.next() * 0.988);
  const rNorm = rawArm > maxArmR - 0.04 ? 0.18 + (maxArmR - 0.22) * rng.next() : 0.04 + rawArm;
  const r = rNorm * R;
  const armOffset = (armIdx * Math.PI * 2) / recipe.armCount;
  const wave = 0.12 * Math.sin(rNorm * 10.5 + armIdx * 2.1);
  const ridgeTheta = recipe.spiralPitch * Math.log(Math.max(rNorm, 0.045)) + armOffset + wave;
  const spreadScale = isMinorArm ? 1.18 : recipe.barStrength > 0.35 ? 0.80 : 1.0;
  const angularJitter = gaussian(rng) * (0.20 + recipe.armSpread * 0.50) * spreadScale;
  const az = ridgeTheta + angularJitter;
  const onArm = Math.exp(-(angularJitter * angularJitter) / (2 * 0.32 * 0.32)) * (isMinorArm ? 0.78 : 1.0);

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
  const counts = V2_GALAXY_TIER_STARS[tier];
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
    const localKind = classifyNode(seed, nodeAddr);
    const placed = applyLocalBubbleExclusion(pos.x, pos.y, pos.z, localKind, i);
    const base = Math.pow(localRng.next(), 2.2);
    const color = mixRgb(recipe.coreColor, recipe.outerArmColor, localRng.next() * 0.65);
    stars.push({
      address: nodeAddr,
      x: placed.x,
      y: placed.y,
      z: placed.z,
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
    const adjusted = applyLocalBubbleExclusion(x, y, z, nodeKind, counts.local + i);
    x = adjusted.x;
    y = adjusted.y;
    z = adjusted.z;

    const uBright = discRng.next();
    let brightness = sample.inBulge
      ? 0.10 + 0.65 * Math.pow(uBright, 2.2) + (sample.rNorm < 0.08 ? 0.18 : 0)
      : 0.08 + 0.88 * Math.pow(uBright, 2.6);

    let color: Rgb;
    if (sample.inBulge) {
      color = mixRgb(recipe.coreColor, recipe.midDiskColor, discRng.range(0, 0.38));
    } else if (sample.inHalo) {
      color = mixRgb(recipe.midDiskColor, recipe.coreColor, 0.35);
      brightness *= 0.52;
    } else {
      color = mixRgb(
        recipe.midDiskColor,
        recipe.outerArmColor,
        Math.min(1, sample.onArm * 0.72 + sample.rNorm * 0.30),
      );
      if (sample.onArm > 0.55) {
        if (discRng.chance(0.06)) {
          color = mixRgb(color, recipe.hiiColor, 0.72);
        } else {
          color = mixRgb(color, [0.95, 0.97, 1.0], 0.52 * uBright);
        }
      } else if (sample.onArm < 0.2) {
        brightness *= 0.65;
      }
    }

    const sizePow = Math.pow(uBright, 1.75);
    let size = sample.inBulge ? 0.30 + 0.48 * sizePow : 0.34 + 0.88 * sizePow;

    let outerFade = 1;
    if (sample.inHalo || recipe.morphology === 'elliptical') {
      outerFade = smoothstep(1.45, 0.22, sample.rNorm);
    } else if (!sample.inBulge) {
      const outerEdge = 0.72 + sample.onArm * 0.56;
      outerFade = smoothstep(outerEdge * 1.12, outerEdge * 0.36, sample.rNorm);
    }
    brightness = Math.max(0.015, brightness * (0.08 + 0.92 * outerFade));
    size *= 0.52 + 0.48 * outerFade;

    // Subtle node-kind accents (never inflated into outer confetti polka-dots)
    if (nodeKind === 'nebula') {
      if (sample.onArm > 0.35) {
        color = mixRgb(color, recipe.hiiColor, 0.42 * sample.onArm * outerFade);
        size = Math.min(1.15, size + 0.06 * sample.onArm);
      }
    } else if (nodeKind === 'supernova') {
      color = mixRgb(color, [0.78, 0.90, 1.0], 0.65);
      brightness = Math.min(1, brightness + 0.14 * outerFade);
      size = Math.min(1.10, size + 0.08);
    } else if (nodeKind === 'rogue-star') {
      color = [0.85, 0.93, 1.0];
      size = Math.min(1.10, size + 0.04);
    } else if (nodeKind === 'rogue-planet') {
      color = [0.55, 0.62, 0.78];
      brightness = Math.max(0.08, brightness * 0.72);
    } else if (nodeKind === 'megastructure') {
      color = [0.45, 0.92, 1.0];
      size = Math.min(1.10, size);
    } else if (nodeKind === 'black-hole') {
      color = [1.0, 0.78, 0.52];
      size = Math.min(1.10, size);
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

/**
 * Merge Layer 1 (real-world astronomical catalog) and Layer 2 (persistent authored entities)
 * for `galaxyAddress` into an already-generated `Galaxy` in `O(N_external)` time once per
 * galaxy entry, supporting both additive landmark bands and sparse overrides of procedural stars.
 */
export function mergeGalaxyExternalNodes(
  galaxy: Galaxy,
  galaxyAddress: Address,
  seed: string = 'ugb-0',
): Galaxy {
  const obj = v2ObjectOf(galaxyAddress) ?? galaxyAddress;
  const packedStars = ACTIVE_WORLD_CACHE.catalogStarsInGalaxy(obj);
  const catalogNodes = DEFAULT_CATALOG_REGISTRY.nodesInGalaxy(obj);
  const authoredNodes = ACTIVE_WORLD_CACHE.nodesInGalaxy(obj);
  if (!packedStars && catalogNodes.length === 0 && authoredNodes.length === 0) return galaxy;

  const recipe = galaxyRecipe(seed, obj);
  const stars = [...galaxy.stars];

  let needsProcOverride = false;
  for (let i = 0; i < catalogNodes.length; i += 1) {
    if (catalogNodes[i]!.entry.nodeIndex < CATALOG_NODE_INDEX_MIN) {
      needsProcOverride = true;
      break;
    }
  }
  if (!needsProcOverride && authoredNodes.length > 0) {
    for (let i = 0; i < authoredNodes.length; i += 1) {
      const levels = authoredNodes[i]!.address.replace(/^v\d+\//, '').split('.');
      const nodeIdx = Number(levels[5] ?? NaN);
      if (!Number.isFinite(nodeIdx) || nodeIdx < CATALOG_NODE_INDEX_MIN) {
        needsProcOverride = true;
        break;
      }
    }
  }

  const indexByKey = new Map<number, number>();
  const addressKey = (addr: Address): number | null =>
    addr.levels.length >= 6 ? packCatalogNodeKey(addr.levels[4]!, addr.levels[5]!) : null;

  if (needsProcOverride) {
    for (let i = 0; i < stars.length; i += 1) {
      const k = addressKey(stars[i]!.address);
      if (k !== null) indexByKey.set(k, i);
    }
  }

  const upsertStar = (star: GalaxyStar): void => {
    const k = addressKey(star.address);
    const existingIdx = k !== null ? indexByKey.get(k) : undefined;
    if (existingIdx !== undefined) {
      stars[existingIdx] = star;
    } else {
      if (k !== null) indexByKey.set(k, stars.length);
      stars.push(star);
    }
  };

  // Precedence order: bulk Layer 1.5 binary stars -> Layer 1 catalog JSON -> Layer 2 authored entities.
  if (packedStars) {
    const inv255 = 1 / 255;
    for (let i = 0; i < packedStars.count; i += 1) {
      const sec = packedStars.sector[i]!;
      const nodeIdx = packedStars.nodeIndex[i]!;
      const addr = v2NodeAddress(obj, sec, nodeIdx);
      const cBase = i * 3;
      const star: GalaxyStar = {
        address: addr,
        x: packedStars.x[i]!,
        y: packedStars.y[i]!,
        z: packedStars.z[i]!,
        brightness: packedStars.brightness[i]!,
        color: [
          packedStars.colorRgb[cBase + 0]! * inv255,
          packedStars.colorRgb[cBase + 1]! * inv255,
          packedStars.colorRgb[cBase + 2]! * inv255,
        ],
        size: packedStars.size[i]!,
        home: false,
        landmark: unpackStarIsLandmark(packedStars.flags[i]!),
        catalogBulk: true,
      };
      if (catalogNodes.length > 0 || authoredNodes.length > 0 || needsProcOverride) {
        upsertStar(star);
      } else {
        stars.push(star);
      }
    }
  }

  for (const cat of catalogNodes) {
    upsertStar({
      address: cat.address,
      x: cat.offsetM.x,
      y: cat.offsetM.y,
      z: cat.offsetM.z,
      brightness: cat.brightness,
      color: cat.color,
      size: cat.size,
      home: false,
      landmark: true,
    });
  }

  for (const auth of authoredNodes) {
    const parts = auth.address.replace(/^v\d+\//, '').split('.').map(Number);
    if (parts.length < 6 || parts.some((n) => !Number.isFinite(n))) continue;
    const addr: Address = { version: 2, levels: parts };
    const offset = resolveEntityNodeOffsetM(auth, recipe.orientation);
    const payload = (auth.payload ?? {}) as {
      readonly color?: Rgb;
      readonly brightness?: number;
      readonly size?: number;
    };
    const defaultCol: Rgb =
      auth.kind === 'megastructure'
        ? [0.42, 0.94, 1.0]
        : auth.kind === 'nebula'
          ? [1.0, 0.45, 0.65]
          : auth.kind === 'black-hole'
            ? [1.0, 0.8, 0.52]
            : [0.98, 0.94, 0.86];
    upsertStar({
      address: addr,
      x: offset.x,
      y: offset.y,
      z: offset.z,
      brightness: payload.brightness ?? 0.96,
      color: payload.color ?? defaultCol,
      size: payload.size ?? 1.5,
      home: false,
      landmark: true,
    });
  }

  const hasBulkCatalog =
    Boolean(packedStars && packedStars.count >= 1000) || Boolean(galaxy.hasBulkCatalog);
  return { ...galaxy, hasBulkCatalog, stars };
}
