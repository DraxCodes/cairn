/**
 * Pure deterministic magnetic active-region dynamics for Living Stars.
 *
 * Models 12 bipolar magnetic regions across the star's active latitude belts that emerge,
 * drift via latitude-dependent differential rotation, shear, collide/merge, flare, and
 * launch eruptive volumetric prominences deterministically as a function of simulation time `t`.
 */

import { fnv1a32 } from '../lib/hash';
import { createRng } from '../lib/random';
import { defaultMorphologyForTemp, type StarMorphologyParams } from './star-morphology';

export const MAX_STAR_ACTIVE_REGIONS = 12;
export const STAR_ACTIVITY_HEADER_FLOATS = 16;
export const STAR_ACTIVITY_REGION_FLOATS = 16;
export const STAR_ACTIVITY_FLOATS =
  STAR_ACTIVITY_HEADER_FLOATS + MAX_STAR_ACTIVE_REGIONS * STAR_ACTIVITY_REGION_FLOATS;
export const STAR_ACTIVITY_BYTES = STAR_ACTIVITY_FLOATS * 4;

/** Solar sidereal equatorial rotation period (~25.05 days in seconds). */
export const SOLAR_SIDEREAL_PERIOD_S = 25.05 * 86_400;
/** Physical solar equatorial angular rotation rate (~2.90307e-6 rad/s). */
export const SOLAR_OMEGA_EQ_RAD_PER_S = (Math.PI * 2) / SOLAR_SIDEREAL_PERIOD_S;
const TAU = Math.PI * 2;

export interface StarActiveRegion {
  readonly id: number;
  /** Unit normal of positive magnetic polarity pole on star sphere. */
  readonly poleA: readonly [number, number, number];
  /** Unit normal of negative magnetic polarity pole on star sphere. */
  readonly poleB: readonly [number, number, number];
  /** Signed magnetic flux intensity (>= 0). */
  readonly fluxStrength: number;
  /** Umbra+penumbra angular radius in radians. */
  readonly spotRadiusRad: number;
  /** Peak prominence/loop apex altitude in units of stellar radii. */
  readonly archHeight: number;
  /** Magnetic helicity / loop twist in radians. */
  readonly archTwist: number;
  /** Eruption liftoff progress in `[0, 1]`. */
  readonly eruptionPhase: number;
  /** Reconnection flare intensity boost (`0..2.5`). */
  readonly flareIntensity: number;
  /** Unit tangent direction along the neutral line (orthogonal to radial midpoint & pole delta). */
  readonly sheetAxis: readonly [number, number, number];
  /** Filament mass-loading density factor. */
  readonly filamentDensity: number;
}

export interface StarActivitySnapshot {
  readonly seed: number;
  readonly tempK: number;
  readonly activityTimeS: number;
  readonly spiculeHeight: number;
  readonly coronaScale: number;
  readonly flareGlobal: number;
  readonly eruptionCount: number;
  readonly morphology: StarMorphologyParams;
  readonly regions: readonly StarActiveRegion[];
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (Math.abs(span) < 1e-12) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / span);
  return t * t * (3 - 2 * t);
}

function normalize3(x: number, y: number, z: number): readonly [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (len < 1e-8) return [0, 1, 0];
  const inv = 1 / len;
  return [x * inv, y * inv, z * inv];
}

function unitFromLatLon(latRad: number, lonRad: number): readonly [number, number, number] {
  const cl = Math.cos(latRad);
  return [cl * Math.cos(lonRad), Math.sin(latRad), cl * Math.sin(lonRad)];
}

/**
 * Physical star rotation rate multiplier from simulation `timeScale`:
 * exact up to 1d/s (86,400x -> ~25 s per full solar rotation), then smoothly
 * logarithmically compressed at 1wk/s..1yr/s so high orbital warps never strobe.
 */
export function computeStarRotationRateScale(timeScale: number): number {
  if (!Number.isFinite(timeScale) || timeScale <= 0) return 0;
  if (timeScale <= 86_400) return timeScale;
  return 86_400 * (1 + Math.log10(timeScale / 86_400) * 0.72);
}

/**
 * Computes rigid equatorial rotation angle wrapped cleanly into `[0, 2*pi)` in f64
 * to prevent f32 precision jitter at large epoch timestamps.
 */
export function computeStarRotationAngleRad(rotTimeS: number, seed: number): number {
  const safeTime = Number.isFinite(rotTimeS) ? rotTimeS : 0;
  const safeSeed = Number.isFinite(seed) ? seed : 0;
  const raw = safeTime * SOLAR_OMEGA_EQ_RAD_PER_S + safeSeed * TAU;
  return ((raw % TAU) + TAU) % TAU;
}

/**
 * Evaluate deterministic bipolar magnetic regions, differential rotation shear, mergers, and
 * active eruptions at simulation rotation time `activityTimeS` and fluid plasma time `fluidTimeS`.
 */
export function evaluateStarActivity(
  seed: number,
  tempK: number,
  activityTimeS: number,
  fluidTimeS: number = activityTimeS,
  morphology?: StarMorphologyParams,
): StarActivitySnapshot {
  const safeSeed = Number.isFinite(seed) ? seed : 0;
  const safeTemp = Number.isFinite(tempK) ? Math.max(1800, Math.min(50000, tempK)) : 5778;
  const resolvedMorph = morphology ?? defaultMorphologyForTemp(safeTemp);
  const safeTime = Number.isFinite(activityTimeS) ? activityTimeS : 0;
  const safeFluidTime = Number.isFinite(fluidTimeS) ? fluidTimeS : safeTime;
  const seedKey = Math.round(safeSeed * 1e6);

  // Cooler K/M stars exhibit stronger magnetic dynamo/flaring; hotter A/B/O stars have
  // weaker cool umbrae and stronger radiative wind/prominence lift.
  const coolFactor = clamp01((6800 - safeTemp) / 3600);
  const hotFactor = clamp01((safeTemp - 6800) / 8000);
  const activityScale = 0.85 + 0.35 * coolFactor - 0.15 * hotFactor;

  const regions: StarActiveRegion[] = [];
  let flareGlobal = 0;
  let eruptionCount = 0;

  const starLonRng = createRng(fnv1a32(`star-lon|${seedKey}`));
  const starLonOff = starLonRng.range(0, Math.PI * 2);

  for (let i = 0; i < MAX_STAR_ACTIVE_REGIONS; i += 1) {
    const slotRng = createRng(fnv1a32(`star-slot|${seedKey}|${i}`));
    // Realistic 16-30 solar day active-region lifetimes (anchored over minutes at 1x,
    // visibly emerging/merging/decaying over ~16-30 s at 1d/s).
    const lifeS = slotRng.range(16 * 86_400, 30 * 86_400);
    const phaseOffset =
      i === 0
        ? lifeS * 0.48
        : i === 1
          ? lifeS * 0.56
          : i === 2
            ? lifeS * 0.46
            : slotRng.range(0, lifeS);

    const shifted = safeTime + phaseOffset;
    const gen = Math.floor(shifted / lifeS);
    const age = clamp01((shifted - gen * lifeS) / lifeS);

    const rng = createRng(fnv1a32(`star-gen|${seedKey}|${i}|${gen}`));
    const hemisphere = i === 2 ? 1 : i % 2 === 0 ? 1 : -1;
    const isHero = i < 3;

    let baseLatDeg = isHero ? (i === 0 || i === 2 ? rng.range(14, 19) : rng.range(12, 26)) : rng.range(8, 38);
    let baseLonRad =
      starLonOff +
      (i === 0
        ? 0.42 + rng.range(-0.08, 0.08)
        : i === 2
          ? 0.62 + rng.range(-0.08, 0.08)
          : i === 1
            ? 2.38 + rng.range(-0.18, 0.18)
            : ((i + rng.range(0.15, 0.85)) / MAX_STAR_ACTIVE_REGIONS) * Math.PI * 2);

    // Interacting hero pair (slots 0 & 2) drift into a true physical collision/merger & reconnection flare.
    let mergerBoost = 0;
    if (i === 0 || i === 2) {
      const mergeApproach = smoothstep(0.15, 0.60, age) * 0.10;
      baseLatDeg += i === 0 ? mergeApproach * 6 : -mergeApproach * 6;
      baseLonRad += i === 0 ? mergeApproach : -mergeApproach;
      mergerBoost = smoothstep(0.32, 0.55, age) * (1 - smoothstep(0.62, 0.88, age));
    }

    const baseLatRad = (baseLatDeg * hemisphere * Math.PI) / 180;
    const sinLat = Math.sin(baseLatRad);
    // Relative solar differential shear against equatorial rigid rotation:
    // relOmega(lat) = -Omega_eq * 0.30 * sin^2(lat).
    const relOmega = -SOLAR_OMEGA_EQ_RAD_PER_S * 0.30 * sinLat * sinLat;
    const driftLon = baseLonRad + (age - 0.5) * lifeS * relOmega;

    // Lifecycle envelope: smooth emergence and decay so generations never pop.
    const lifecycle = smoothstep(0.0, 0.14, age) * smoothstep(1.0, 0.84, age);

    // Bipolar Joy's Law tilt + separation (shears and tightens before reconnection).
    const sepBase = isHero ? rng.range(0.14, 0.24) : rng.range(0.09, 0.19);
    const convergence = 1 - 0.38 * smoothstep(0.28, 0.65, age);
    const sepHalf = sepBase * 0.5 * convergence;
    const tiltRad = hemisphere * rng.range(0.08, 0.28) + (age - 0.5) * 0.45 * sinLat;
    const dLat = Math.sin(tiltRad) * sepHalf;
    const dLon = (Math.cos(tiltRad) * sepHalf) / Math.max(0.35, Math.cos(baseLatRad));

    const poleA = unitFromLatLon(baseLatRad + dLat, driftLon - dLon);
    const poleB = unitFromLatLon(baseLatRad - dLat, driftLon + dLon);

    const mid = normalize3(
      poleA[0] + poleB[0],
      poleA[1] + poleB[1],
      poleA[2] + poleB[2],
    );
    const diffX = poleB[0] - poleA[0];
    const diffY = poleB[1] - poleA[1];
    const diffZ = poleB[2] - poleA[2];
    const rawTanX = mid[1] * diffZ - mid[2] * diffY;
    const rawTanY = mid[2] * diffX - mid[0] * diffZ;
    const rawTanZ = mid[0] * diffY - mid[1] * diffX;
    const sheetAxis = normalize3(rawTanX, rawTanY, rawTanZ);

    // Dynamic eruption pulse & flare breathing driven by fluid plasma clock while spots stay anchored.
    const eruptWindow = smoothstep(0.26, 0.46, age) * smoothstep(0.92, 0.62, age);
    const stormRipple = 0.5 + 0.5 * Math.sin(safeFluidTime * (isHero ? 0.14 : 0.085) + i * 2.1);
    const eruptionPhase = clamp01(
      (isHero ? 0.38 + 0.62 * eruptWindow : eruptWindow * 0.82) *
        (0.68 + 0.32 * stormRipple) *
        lifecycle,
    );
    const flareIntensity =
      lifecycle *
      activityScale *
      (mergerBoost * 1.45 + Math.pow(eruptWindow, 1.6) * (isHero ? 1.15 : 0.65)) *
      (0.75 + 0.45 * stormRipple);

    if (eruptionPhase > 0.35) {
      eruptionCount += 1;
    }
    flareGlobal = Math.max(flareGlobal, flareIntensity);

    const fluxBase = (isHero ? rng.range(0.95, 1.35) : rng.range(0.45, 0.95)) * activityScale;
    const fluxStrength = fluxBase * lifecycle;
    const spotRadiusRad =
      (isHero ? rng.range(0.038, 0.066) : rng.range(0.020, 0.042)) * (0.45 + 0.55 * lifecycle);
    const archBase = isHero ? rng.range(0.10, 0.16) : rng.range(0.04, 0.09);
    const archHeight = (archBase + eruptionPhase * (isHero ? 0.13 : 0.06)) * lifecycle;
    const archTwist = (hemisphere * rng.range(0.45, 1.35) + age * 0.65) * (isHero ? 1.15 : 0.85);
    const filamentDensity =
      (isHero ? rng.range(0.85, 1.35) : rng.range(0.45, 0.95)) * lifecycle * (0.85 + 0.3 * coolFactor);

    regions.push({
      id: i,
      poleA,
      poleB,
      fluxStrength,
      spotRadiusRad,
      archHeight,
      archTwist,
      eruptionPhase,
      flareIntensity,
      sheetAxis,
      filamentDensity,
    });
  }

  return {
    seed: safeSeed,
    tempK: safeTemp,
    activityTimeS: safeTime,
    spiculeHeight: 0.022 + 0.008 * clamp01(activityScale - 0.5),
    coronaScale: 0.9 + 0.25 * clamp01(flareGlobal),
    flareGlobal,
    eruptionCount,
    morphology: resolvedMorph,
    regions,
  };
}

export function packStarActivityUniform(out: Float32Array, snapshot: StarActivitySnapshot): void {
  if (out.length < STAR_ACTIVITY_FLOATS) {
    throw new Error(`Expected at least ${STAR_ACTIVITY_FLOATS} floats, got ${out.length}`);
  }
  const regionCount = Math.min(snapshot.regions.length, MAX_STAR_ACTIVE_REGIONS);
  out[0] = regionCount;
  out[1] = snapshot.tempK;
  out[2] = snapshot.activityTimeS;
  out[3] = snapshot.seed;

  out[4] = snapshot.spiculeHeight;
  out[5] = snapshot.coronaScale;
  out[6] = snapshot.flareGlobal;
  out[7] = snapshot.eruptionCount;

  out[8] = snapshot.morphology.granuleFreq;
  out[9] = snapshot.morphology.convectionContrast;
  out[10] = snapshot.morphology.spotSuppression;
  out[11] = snapshot.morphology.limbSoftness;

  out[12] = snapshot.morphology.windStyle;
  out[13] = snapshot.morphology.prominenceMode;
  out[14] = snapshot.morphology.oblateness;
  out[15] = snapshot.morphology.exoticMode;

  for (let i = 0; i < MAX_STAR_ACTIVE_REGIONS; i += 1) {
    const base = STAR_ACTIVITY_HEADER_FLOATS + i * STAR_ACTIVITY_REGION_FLOATS;
    const r = snapshot.regions[i];
    if (!r) {
      out.fill(0, base, base + STAR_ACTIVITY_REGION_FLOATS);
      continue;
    }
    out[base + 0] = r.poleA[0];
    out[base + 1] = r.poleA[1];
    out[base + 2] = r.poleA[2];
    out[base + 3] = r.fluxStrength;

    out[base + 4] = r.poleB[0];
    out[base + 5] = r.poleB[1];
    out[base + 6] = r.poleB[2];
    out[base + 7] = r.spotRadiusRad;

    out[base + 8] = r.archHeight;
    out[base + 9] = r.archTwist;
    out[base + 10] = r.eruptionPhase;
    out[base + 11] = r.flareIntensity;

    out[base + 12] = r.sheetAxis[0];
    out[base + 13] = r.sheetAxis[1];
    out[base + 14] = r.sheetAxis[2];
    out[base + 15] = r.filamentDensity;
  }
}
