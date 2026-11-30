/**
 * Turns a system plus a camera into the numbers the GPU needs, and nothing else.
 *
 * This is where the orrery distortion, the metre→display-unit conversion, focus scale relaxation,
 * moon placement, ring/comet geometry, and the ADR-0008 double-precision rule all meet.
 *
 * - **One display unit is the outermost major planet orbit.** Real metre values never reach the GPU.
 * - **Camera-relative subtraction happens here, in doubles**, on metre values, before dividing
 *   by the frame scale (`ADR-0008`).
 * - **Near plane adapts when focused on a body** (`<= NEAR_UNITS`) so close-up inspection of
 *   rings and moons never clips.
 */

import {
  cameraBasis,
  FOV_Y_RAD,
  multiply,
  reverseZProjection,
  viewFromBasis,
  type Vec3,
} from './camera';
import { fnv1a32 } from '../lib/hash';
import { createRng } from '../lib/random';
import { resolveStarMorphology } from '../gpu/star-morphology';
import type { Camera } from '../state/url-state';
import { LY_M } from '../universe/disc';
import {
  keplerPosition,
  rotateByAxialTiltX,
  sampleKeplerOrbit,
} from '../universe/kepler';
import {
  AU_M,
  BODY_SURFACE_CLASS_ID,
  bodyDisplayPosition,
  displayBodyRadius,
  displayOrbitRadius,
  mapOrbitRadiusUnits,
  nearestPlanetGapUnits,
  orbitalPeriodSeconds,
  type BodySurfaceClass,
  type MinorBodyBelt,
  type Moon,
  type OrbitScaleMode,
  type Planet,
  type RingSystem,
  type Star,
  type StarSystem,
} from '../universe/system';

/** Maximum distance at which an approached star system renders live before unresolved impostors take over. */
export const APPROACH_SYSTEM_MAX_DIST_M = 50 * LY_M;

/**
 * Shared orrery crossfade `lod` for a star system being approached in continuous flight:
 * 0 inside `15 * scaleM` (full planets + orbits + photosphere) smoothly rising to 1 at `400 * scaleM`.
 */
export function computeApproachSystemLod(distanceM: number, scaleM: number): number {
  const distUnits = distanceM / Math.max(scaleM, 1);
  if (distUnits <= 15) return 0;
  if (distUnits >= 400) return 1;
  const t = (Math.log(distUnits) - Math.log(15)) / (Math.log(400) - Math.log(15));
  return t * t * (3 - 2 * t);
}

/** Default near plane in display units (1 unit = outermost major planet orbit). 0.2% of the frame. */
export const NEAR_UNITS = 0.002;
/** The star's glare quad, in units. The visible photosphere is much smaller than this. */
export const STAR_DISPLAY_RADIUS = 0.28;
/** The star's minimum on-screen radius, in device pixels. */
export const STAR_MIN_PX = 3.4;
/** The opaque core's radius, in units — larger than every planet and strictly inside glare. */
export const STAR_CORE_RADIUS = 0.068;

/**
 * Effective opaque star-core radius (display units) for the active orbit mode, clamped inside the
 * innermost planet orbit so Mercury (or an ultra-close hot world) never sits inside the photosphere.
 */
export function computeStarCoreRadius(
  system: StarSystem,
  orbitScaleMode: OrbitScaleMode = 'orrery',
): number {
  const innermostOrbit = system.planets[0]
    ? displayOrbitRadius(system.planets[0], system, orbitScaleMode)
    : Infinity;
  const morph = resolveStarMorphology(system.star);
  const targetCore = STAR_CORE_RADIUS * morph.displayRadiusScale;
  if (orbitScaleMode === 'true') {
    return Math.min(targetCore, Math.max(0.0025, innermostOrbit * 0.48));
  }
  return Math.min(targetCore, Math.max(0.015, innermostOrbit * 0.65));
}

export type SceneBodyKind = 'planet' | 'dwarf' | 'moon' | 'comet' | 'asteroid';

export const BODY_MESH_KIND = Object.freeze({
  sphere: 0,
  asteroidA: 1,
  asteroidB: 2,
  asteroidC: 3,
  triaxial: 4,
  cometNucleus: 5,
} as const);

export const BODY_VISUAL_PROFILE = Object.freeze({
  default: 0,
  venusCloud: 1,
  earthOcean: 2,
  marsDesert: 3,
  jupiterStorm: 4,
  saturnBand: 5,
  uranusIceGiant: 6,
  neptuneIceGiant: 7,
  crateredSilicate: 8,
  cryoLineae: 9,
  volcanicSulfur: 10,
  titanHaze: 11,
  plutoTholin: 12,
  craggyAsteroid: 13,
  cometNucleus: 14,
} as const);

const SOL_PROFILE_BY_ID: Readonly<Record<string, number>> = Object.freeze({
  mercury: BODY_VISUAL_PROFILE.crateredSilicate,
  venus: BODY_VISUAL_PROFILE.venusCloud,
  earth: BODY_VISUAL_PROFILE.earthOcean,
  luna: BODY_VISUAL_PROFILE.crateredSilicate,
  mars: BODY_VISUAL_PROFILE.marsDesert,
  phobos: BODY_VISUAL_PROFILE.craggyAsteroid,
  deimos: BODY_VISUAL_PROFILE.craggyAsteroid,
  ceres: BODY_VISUAL_PROFILE.crateredSilicate,
  jupiter: BODY_VISUAL_PROFILE.jupiterStorm,
  io: BODY_VISUAL_PROFILE.volcanicSulfur,
  europa: BODY_VISUAL_PROFILE.cryoLineae,
  ganymede: BODY_VISUAL_PROFILE.cryoLineae,
  callisto: BODY_VISUAL_PROFILE.crateredSilicate,
  saturn: BODY_VISUAL_PROFILE.saturnBand,
  mimas: BODY_VISUAL_PROFILE.cryoLineae,
  enceladus: BODY_VISUAL_PROFILE.cryoLineae,
  tethys: BODY_VISUAL_PROFILE.cryoLineae,
  dione: BODY_VISUAL_PROFILE.cryoLineae,
  rhea: BODY_VISUAL_PROFILE.cryoLineae,
  titan: BODY_VISUAL_PROFILE.titanHaze,
  iapetus: BODY_VISUAL_PROFILE.crateredSilicate,
  uranus: BODY_VISUAL_PROFILE.uranusIceGiant,
  miranda: BODY_VISUAL_PROFILE.cryoLineae,
  ariel: BODY_VISUAL_PROFILE.cryoLineae,
  umbriel: BODY_VISUAL_PROFILE.crateredSilicate,
  titania: BODY_VISUAL_PROFILE.cryoLineae,
  oberon: BODY_VISUAL_PROFILE.crateredSilicate,
  neptune: BODY_VISUAL_PROFILE.neptuneIceGiant,
  proteus: BODY_VISUAL_PROFILE.craggyAsteroid,
  triton: BODY_VISUAL_PROFILE.cryoLineae,
  pluto: BODY_VISUAL_PROFILE.plutoTholin,
  charon: BODY_VISUAL_PROFILE.crateredSilicate,
  haumea: BODY_VISUAL_PROFILE.cryoLineae,
  makemake: BODY_VISUAL_PROFILE.cryoLineae,
  eris: BODY_VISUAL_PROFILE.cryoLineae,
});

const SOL_OBLATENESS_BY_ID: Readonly<Record<string, number>> = Object.freeze({
  jupiter: 0.935,
  saturn: 0.902,
  uranus: 0.977,
  neptune: 0.983,
});

const SOL_MESH_BY_ID: Readonly<Record<string, number>> = Object.freeze({
  phobos: BODY_MESH_KIND.asteroidA,
  deimos: BODY_MESH_KIND.asteroidB,
  proteus: BODY_MESH_KIND.asteroidC,
  haumea: BODY_MESH_KIND.triaxial,
  'main-asteroid-belt-rock-0': BODY_MESH_KIND.asteroidA,
  'jupiter-trojans-rock-0': BODY_MESH_KIND.asteroidB,
  'kuiper-belt-rock-0': BODY_MESH_KIND.asteroidC,
});

const SOL_COMET_SPIN_PERIOD_S: Readonly<Record<string, number>> = Object.freeze({
  '67p': 12.4 * 3600,
  halley: 52.8 * 3600,
  'hale-bopp': 11.46 * 3600,
});

function isAsteroidLike(body: { readonly bodyKind: SceneBodyKind; readonly surfaceClass: number }): boolean {
  return body.bodyKind === 'asteroid' || body.surfaceClass === BODY_SURFACE_CLASS_ID.asteroid;
}

/** True when a body should receive the translucent outer Rayleigh/Mie atmosphere shell pass. */
export function hasAtmosphereShell(body: {
  readonly atmosphere: number;
  readonly visualProfile: number;
}): boolean {
  return (
    body.atmosphere > 0.02 &&
    body.visualProfile !== BODY_VISUAL_PROFILE.cometNucleus &&
    body.visualProfile !== BODY_VISUAL_PROFILE.craggyAsteroid
  );
}

/** Map any Sol or procedural body to its GPU fragment shader surface/atmosphere profile. */
export function resolveBodyVisualProfile(body: {
  readonly id: string;
  readonly bodyKind: SceneBodyKind;
  readonly surfaceClass: number;
  readonly atmosphere: number;
  readonly hue?: number;
  readonly surfaceSeed: number;
}): number {
  const solProfile = SOL_PROFILE_BY_ID[body.id];
  if (solProfile !== undefined) return solProfile;

  if (body.bodyKind === 'comet') return BODY_VISUAL_PROFILE.cometNucleus;
  if (isAsteroidLike(body)) return BODY_VISUAL_PROFILE.craggyAsteroid;

  const hue = body.hue ?? 0.5;
  switch (body.surfaceClass) {
    case BODY_SURFACE_CLASS_ID.ocean:
      return BODY_VISUAL_PROFILE.earthOcean;
    case BODY_SURFACE_CLASS_ID.volcanic:
      return BODY_VISUAL_PROFILE.volcanicSulfur;
    case BODY_SURFACE_CLASS_ID.haze:
      return BODY_VISUAL_PROFILE.titanHaze;
    case BODY_SURFACE_CLASS_ID.gas:
      return body.surfaceSeed < 0.55
        ? BODY_VISUAL_PROFILE.jupiterStorm
        : BODY_VISUAL_PROFILE.saturnBand;
    case BODY_SURFACE_CLASS_ID.ice:
      if (body.bodyKind === 'planet' && body.atmosphere >= 0.45) {
        return hue < 0.45
          ? BODY_VISUAL_PROFILE.uranusIceGiant
          : BODY_VISUAL_PROFILE.neptuneIceGiant;
      }
      if (body.bodyKind === 'dwarf' && hue < 0.35) {
        return BODY_VISUAL_PROFILE.plutoTholin;
      }
      return BODY_VISUAL_PROFILE.cryoLineae;
    case BODY_SURFACE_CLASS_ID['super-earth']:
      if (body.atmosphere >= 0.8) return BODY_VISUAL_PROFILE.venusCloud;
      if (body.atmosphere >= 0.25 && hue >= 0.35) return BODY_VISUAL_PROFILE.earthOcean;
      if (body.atmosphere >= 0.1) return BODY_VISUAL_PROFILE.marsDesert;
      return BODY_VISUAL_PROFILE.crateredSilicate;
    default:
      if (body.atmosphere >= 0.8) return BODY_VISUAL_PROFILE.venusCloud;
      if (body.atmosphere >= 0.1 && hue < 0.38) return BODY_VISUAL_PROFILE.marsDesert;
      return BODY_VISUAL_PROFILE.crateredSilicate;
  }
}

/** Map any Sol or procedural body to its GPU 3D mesh buffer (`BODY_MESH_KIND`). */
export function resolveBodyMeshKind(body: {
  readonly id: string;
  readonly bodyKind: SceneBodyKind;
  readonly surfaceClass: number;
  readonly surfaceSeed: number;
}): number {
  const solMesh = SOL_MESH_BY_ID[body.id];
  if (solMesh !== undefined) return solMesh;
  if (body.bodyKind === 'comet') return BODY_MESH_KIND.cometNucleus;
  if (isAsteroidLike(body)) {
    const variant = Math.floor(body.surfaceSeed * 3) % 3;
    return BODY_MESH_KIND.asteroidA + variant;
  }
  return BODY_MESH_KIND.sphere;
}

/** Polar flattening ratio (`1.0` = sphere, `< 1.0` = oblate gas/ice giant). */
export function resolveBodyOblateness(body: {
  readonly id: string;
  readonly bodyKind: SceneBodyKind;
  readonly surfaceClass: number;
  readonly surfaceSeed: number;
}): number {
  const solOblate = SOL_OBLATENESS_BY_ID[body.id];
  if (solOblate !== undefined) return solOblate;
  if (body.surfaceClass === BODY_SURFACE_CLASS_ID.gas) {
    return 0.91 + 0.04 * body.surfaceSeed;
  }
  if (body.bodyKind === 'planet' && body.surfaceClass === BODY_SURFACE_CLASS_ID.ice) {
    return 0.975 + 0.01 * body.surfaceSeed;
  }
  return 1.0;
}

export interface SceneFrameOptions {
  readonly orbitScaleMode?: OrbitScaleMode;
  readonly focusedBodyId?: string | null;
  readonly focusBlend?: number;
  readonly beltAzimuthRad?: number | null;
}

export interface ScenePlanet {
  readonly id: string;
  readonly name: string;
  readonly bodyKind: SceneBodyKind;
  readonly parentId: string | null;
  /** Exact world position in the system frame (double-precision metres). */
  readonly worldPosM: Vec3;
  /** Camera-relative centre, display units. */
  readonly center: Vec3;
  /** Drawn radius, display units. */
  readonly radius: number;
  readonly color: readonly [number, number, number];
  readonly atmosphere: number;
  readonly tiltRad: number;
  /** Rotation angle at `t`, radians. */
  readonly spinRad: number;
  /** Per-planet noise seed, for the surface pattern. */
  readonly surfaceSeed: number;
  /** Surface class as the shader's ABI number (`BODY_SURFACE_CLASS_ID`). */
  readonly surfaceClass: number;
  /** Real values, for the HUD: not used by the GPU. */
  readonly realRadiusM: number;
  readonly semiMajorAxisM: number;
  readonly exaggeration: number;
  /** Ring shadow metadata for the planet shader (0 when unringed). */
  readonly ringInnerRatio: number;
  readonly ringOuterRatio: number;
  readonly ringOpacity: number;
  readonly ringSeed: number;
  readonly ringStyle: number;
  readonly visualProfile: number;
  readonly meshKind: number;
  readonly oblateness: number;
}

export interface SceneRing {
  readonly parentId: string;
  readonly center: Vec3;
  readonly outerRadius: number;
  readonly innerNorm: number;
  readonly planetRadius: number;
  readonly color: readonly [number, number, number];
  readonly opacity: number;
  readonly tiltRad: number;
  readonly seed: number;
  readonly style: number;
}

export interface SceneCometTail {
  readonly id: string;
  readonly center: Vec3;
  readonly tailDir: Vec3;
  readonly tailLength: number;
  readonly comaRadius: number;
  readonly tailTint: readonly [number, number, number];
  readonly dustTint: readonly [number, number, number];
  readonly intensity: number;
  readonly seed: number;
}

export interface SceneMoonOrbit {
  readonly moonId: string;
  readonly parentId: string;
  readonly parentCenter: Vec3;
  readonly orbitRadiusUnits: number;
  readonly points: readonly Vec3[];
  readonly focused: boolean;
}

export interface CompanionStarFrame {
  readonly id: string;
  readonly name: string;
  readonly star: Star;
  /** Camera-relative centre, display units. */
  readonly center: Vec3;
  readonly coreRadius: number;
  readonly glareRadius: number;
  readonly spinRad: number;
  readonly tidalBridge: boolean;
}

export interface SceneFrame {
  readonly viewProjection: Float32Array;
  /** Camera-relative star centre, display units. */
  readonly starCenter: Vec3;
  readonly starRadius: number;
  /** Radius of the opaque, depth-writing core. Everything behind it is occluded. */
  readonly starCoreRadius: number;
  readonly starColor: readonly [number, number, number];
  readonly starTemperatureK: number;
  readonly companionStar?: CompanionStarFrame | null;
  readonly primaryStarWorldOffsetM?: Vec3;
  /** Major planets only (length matches `system.planets`). */
  readonly planets: readonly ScenePlanet[];
  /** All rendered sphere bodies: major planets + dwarf planets + moons + comet nuclei. */
  readonly bodies: readonly ScenePlanet[];
  readonly rings: readonly SceneRing[];
  readonly comets: readonly SceneCometTail[];
  readonly moonOrbits: readonly SceneMoonOrbit[];
  /** Orbit radii in display units, one per major planet, outermost last. */
  readonly orbitRadii: readonly number[];
  readonly nearUnits: number;
  /**
   * The shared crossfade value (issue 04 D4). 0 is the orrery, 1 is the resolved galaxy.
   */
  readonly lod: number;
  readonly orbitScaleMode: OrbitScaleMode;
  readonly focusedBodyId: string | null;
}

export interface ResolvedWorldBody {
  readonly id: string;
  readonly name: string;
  readonly bodyKind: SceneBodyKind;
  readonly parentId: string | null;
  readonly worldPosM: Vec3;
  readonly radiusUnits: number;
  readonly realRadiusM: number;
  readonly semiMajorAxisM: number;
  readonly exaggeration: number;
  readonly color: readonly [number, number, number];
  readonly atmosphere: number;
  readonly tiltRad: number;
  readonly spinRad: number;
  readonly surfaceSeed: number;
  readonly surfaceClass: number;
  readonly hue?: number;
  readonly visualProfile: number;
  readonly meshKind: number;
  readonly oblateness: number;
  readonly rings: RingSystem | null;
  readonly moonOrbitRadiusUnits: number;
  readonly moonSource?: Moon;
  readonly parentTiltRad?: number;
}

/** Orbital angular velocity (rad/s) for a belt's co-orbiting anchor cluster. */
export function beltAngularRateRadPerS(belt: MinorBodyBelt, system: StarSystem): number {
  const host =
    belt.kind === 'trojan' && belt.hostPlanetIndex !== undefined
      ? system.planets[belt.hostPlanetIndex]
      : undefined;
  if (host) return (Math.PI * 2) / host.orbitalPeriodS;
  const midAu = 0.5 * (belt.innerAu + belt.outerAu);
  return (Math.PI * 2) / orbitalPeriodSeconds(Math.max(0.05, midAu) * AU_M);
}

/** World position (double-precision metres) of a belt's co-orbiting visit anchor. */
export function beltAnchorWorldPositionM(
  belt: MinorBodyBelt,
  system: StarSystem,
  timeSeconds: number,
  orbitScaleMode: OrbitScaleMode = 'orrery',
  customAzimuthAtEpochRad?: number | null,
): Vec3 {
  const outermost = system.planets[system.planets.length - 1];
  if (!outermost) return { x: 0, y: 0, z: 0 };
  const scaleM = outermost.semiMajorAxisM;
  const host =
    belt.kind === 'trojan' && belt.hostPlanetIndex !== undefined
      ? system.planets[belt.hostPlanetIndex]
      : undefined;

  const rM = host ? host.semiMajorAxisM : 0.5 * (belt.innerAu + belt.outerAu) * AU_M;
  const defaultEpochAzim = host
    ? host.phaseRad + Math.PI / 3
    : belt.kind === 'kuiper'
      ? 2.35
      : 0.65;
  const azim =
    (customAzimuthAtEpochRad ?? defaultEpochAzim) +
    beltAngularRateRadPerS(belt, system) * timeSeconds;
  const dispUnits = mapOrbitRadiusUnits(rM, scaleM, orbitScaleMode);
  const rDispM = dispUnits * scaleM;
  return {
    x: rDispM * Math.cos(azim),
    y: 0,
    z: rDispM * Math.sin(azim),
  };
}

function withVisualMetadata(
  base: Omit<ResolvedWorldBody, 'visualProfile' | 'meshKind' | 'oblateness'>,
): ResolvedWorldBody {
  return {
    ...base,
    visualProfile: resolveBodyVisualProfile(base),
    meshKind: resolveBodyMeshKind(base),
    oblateness: resolveBodyOblateness(base),
  };
}

function heroAsteroidName(belt: MinorBodyBelt): string {
  switch (belt.id) {
    case 'main-asteroid-belt':
      return '4 Vesta';
    case 'kuiper-belt':
      return '50000 Quaoar';
    case 'jupiter-trojans':
      return '624 Hektor';
    default:
      return `${belt.name} Alpha`;
  }
}

function resolveBeltCluster(
  belt: MinorBodyBelt,
  system: StarSystem,
  timeSeconds: number,
  orbitScaleMode: OrbitScaleMode,
  focusBlend: number,
  customAzimuthAtEpochRad?: number | null,
): ResolvedWorldBody[] {
  if (focusBlend <= 0.01) return [];
  const scaleM = displayScaleM(system);
  const anchor = beltAnchorWorldPositionM(
    belt,
    system,
    timeSeconds,
    orbitScaleMode,
    customAzimuthAtEpochRad,
  );
  const len = Math.hypot(anchor.x, anchor.z) || 1;
  const radX = anchor.x / len;
  const radZ = anchor.z / len;
  const tanX = -radZ;
  const tanZ = radX;

  const rng = createRng(fnv1a32(`local-cluster:${belt.id}`));
  const rocks: ResolvedWorldBody[] = [];
  const count = 16;
  for (let i = 0; i < count; i += 1) {
    const isHero = i === 0;
    const dr = isHero ? 0 : rng.range(-0.011, 0.011) * scaleM;
    const dt = isHero ? 0 : rng.range(-0.017, 0.017) * scaleM;
    const dy = isHero ? 0 : rng.range(-0.0045, 0.0045) * scaleM;
    const radiusUnits = (isHero ? 0.00165 : rng.range(0.00038, 0.00102)) * focusBlend;
    const realRadiusM = isHero ? 2.62e5 : rng.range(1.2e4, 1.1e5);
    const spinPeriodS = rng.range(4 * 3600, 28 * 3600) * (rng.chance(0.4) ? -1 : 1);
    const hue = rng.next();
    const surfaceClass =
      belt.kind === 'kuiper' && !isHero && rng.chance(0.55)
        ? BODY_SURFACE_CLASS_ID.ice
        : BODY_SURFACE_CLASS_ID.asteroid;

    rocks.push(
      withVisualMetadata({
        id: `${belt.id}-rock-${i}`,
        name: isHero ? heroAsteroidName(belt) : `${belt.name} #${i}`,
        bodyKind: 'asteroid',
        parentId: belt.id,
        worldPosM: {
          x: anchor.x + radX * dr + tanX * dt,
          y: anchor.y + dy,
          z: anchor.z + radZ * dr + tanZ * dt,
        },
        radiusUnits,
        realRadiusM,
        semiMajorAxisM: 0.5 * (belt.innerAu + belt.outerAu) * AU_M,
        exaggeration: (radiusUnits * scaleM) / realRadiusM,
        color:
          surfaceClass === BODY_SURFACE_CLASS_ID.ice
            ? bodyColor('ice', hue)
            : bodyColor('asteroid', hue),
        atmosphere: 0,
        tiltRad: rng.range(0, Math.PI),
        spinRad: (2 * Math.PI * timeSeconds) / spinPeriodS,
        surfaceSeed: rng.next(),
        surfaceClass,
        hue,
        rings: null,
        moonOrbitRadiusUnits: 0,
      }),
    );
  }
  return rocks;
}

/**
 * Metres → display units, given the system's outermost major planet orbit.
 */
export function displayScaleM(system: StarSystem): number {
  const outermost = system.planets[system.planets.length - 1];
  return outermost ? outermost.semiMajorAxisM : 5 * AU_M;
}

function resolveMoonsForParent(
  parent: {
    readonly id: string;
    readonly worldPosM: Vec3;
    readonly radiusUnits: number;
    readonly realRadiusM: number;
    readonly tiltRad: number;
    readonly rings: RingSystem | null;
    readonly moons: readonly Moon[];
    readonly nearestGapUnits: number;
  },
  scaleM: number,
  timeSeconds: number,
  focusBlendForParent: number,
): ResolvedWorldBody[] {
  if (parent.moons.length === 0) return [];

  const sorted = [...parent.moons].sort((a, b) => a.semiMajorAxisM - b.semiMajorAxisM);
  const minA = sorted[0]!.semiMajorAxisM;
  const maxA = sorted[sorted.length - 1]!.semiMajorAxisM;
  const logSpan = Math.max(1e-9, Math.log(maxA) - Math.log(minA));

  const rParent = parent.radiusUnits;
  const rClear = parent.rings
    ? rParent * (parent.rings.outerRadiusRatio + 0.22)
    : rParent * 1.55;
  const targetOuter = Math.max(
    rClear + rParent * 0.85,
    Math.min(rParent * 6.6, parent.nearestGapUnits * 0.48),
  );
  const effectiveOuter = rClear + (targetOuter - rClear) * (0.55 + 0.45 * focusBlendForParent);

  const out: ResolvedWorldBody[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const moon = sorted[i]!;
    const frac =
      sorted.length === 1
        ? 0.48
        : (Math.log(moon.semiMajorAxisM) - Math.log(minA)) / logSpan;
    const baseOrbitUnits =
      sorted.length === 1
        ? rClear + (effectiveOuter - rClear) * 0.45
        : rClear + (effectiveOuter - rClear) * (0.12 + 0.88 * frac);

    const ratio = moon.radiusM / Math.max(parent.realRadiusM, 1);
    const moonRadiusUnits =
      rParent * Math.min(0.45, Math.max(0.045, Math.pow(ratio, 0.55) * 0.45));
    // Guarantee periapsis clearance outside parent sphere and outer ring edge.
    const minSurface = parent.rings
      ? rParent * (parent.rings.outerRadiusRatio + 0.08)
      : rParent * 1.25;
    const minSafeSemiMajor =
      (minSurface + moonRadiusUnits) / Math.max(0.5, 1 - moon.eccentricity);
    const moonOrbitUnits = Math.max(baseOrbitUnits, minSafeSemiMajor);

    const realOffset = keplerPosition(moon, timeSeconds);
    const realDist = Math.hypot(realOffset.x, realOffset.y, realOffset.z);
    const eccFactor = moon.semiMajorAxisM > 0 && realDist > 0 ? realDist / moon.semiMajorAxisM : 1;
    const desiredM = moonOrbitUnits * eccFactor * scaleM;
    const dirScale = realDist > 0 ? desiredM / realDist : 0;
    const scaledOffset: Vec3 = {
      x: realOffset.x * dirScale,
      y: realOffset.y * dirScale,
      z: realOffset.z * dirScale,
    };
    const finalOffset = moon.eclipticReference
      ? scaledOffset
      : rotateByAxialTiltX(scaledOffset, parent.tiltRad);

    const drawnM = moonRadiusUnits * scaleM;
    out.push(
      withVisualMetadata({
        id: moon.id,
        name: moon.name,
        bodyKind: 'moon',
        parentId: parent.id,
        worldPosM: {
          x: parent.worldPosM.x + finalOffset.x,
          y: parent.worldPosM.y + finalOffset.y,
          z: parent.worldPosM.z + finalOffset.z,
        },
        radiusUnits: moonRadiusUnits,
        realRadiusM: moon.radiusM,
        semiMajorAxisM: moon.semiMajorAxisM,
        exaggeration: moon.radiusM > 0 ? drawnM / moon.radiusM : 0,
        color: bodyColor(moon.class, moon.hue),
        atmosphere: moon.atmosphere,
        tiltRad: moon.eclipticReference ? moon.tiltRad : parent.tiltRad + moon.tiltRad,
        spinRad: moon.spinPeriodS !== 0 ? (2 * Math.PI * timeSeconds) / moon.spinPeriodS : 0,
        surfaceSeed: moon.surfaceSeed,
        surfaceClass: BODY_SURFACE_CLASS_ID[moon.class],
        hue: moon.hue,
        rings: null,
        moonOrbitRadiusUnits: moonOrbitUnits,
        moonSource: moon,
        parentTiltRad: moon.eclipticReference ? 0 : parent.tiltRad,
      }),
    );
  }

  return out;
}

/**
 * Pure double-precision body state resolution shared by `buildSceneFrame` and camera focus
 * tracking so rendered geometry and camera targets agree to the last ULP.
 */
export function resolveBodyWorldState(
  system: StarSystem,
  timeSeconds: number,
  options: SceneFrameOptions = {},
): {
  readonly planets: readonly ResolvedWorldBody[];
  readonly bodies: readonly ResolvedWorldBody[];
  readonly comets: readonly {
    readonly id: string;
    readonly worldPosM: Vec3;
    readonly tailDir: Vec3;
    readonly tailLength: number;
    readonly comaRadius: number;
    readonly tailTint: readonly [number, number, number];
    readonly dustTint: readonly [number, number, number];
    readonly intensity: number;
    readonly seed: number;
  }[];
} {
  const scaleM = displayScaleM(system);
  const orbitScaleMode = options.orbitScaleMode ?? 'orrery';
  const focusedBodyId = options.focusedBodyId ?? null;
  const focusBlend =
    focusedBodyId !== null
      ? Math.min(1, Math.max(0, options.focusBlend ?? 1))
      : 0;

  let activeParentId: string | null = focusedBodyId;
  if (focusedBodyId !== null) {
    for (const p of system.planets) {
      if (p.id === focusedBodyId || p.moons.some((m) => m.id === focusedBodyId)) {
        activeParentId = p.id;
        break;
      }
    }
    for (const d of system.dwarfPlanets ?? []) {
      if (d.id === focusedBodyId || d.moons.some((m) => m.id === focusedBodyId)) {
        activeParentId = d.id;
        break;
      }
    }
  }

  const starCore = computeStarCoreRadius(system, orbitScaleMode);
  const maxAllowedBodyRadius = starCore * 0.42;
  let maxBasePlanetRadius = 0;
  for (const planet of system.planets) {
    maxBasePlanetRadius = Math.max(
      maxBasePlanetRadius,
      displayBodyRadius(planet, system, orbitScaleMode),
    );
  }
  const bodyScaleCap =
    maxBasePlanetRadius > maxAllowedBodyRadius ? maxAllowedBodyRadius / maxBasePlanetRadius : 1;

  const planetEntries: ResolvedWorldBody[] = [];
  const allBodies: ResolvedWorldBody[] = [];

  for (const planet of system.planets) {
    const worldPosM = bodyDisplayPosition(planet, system, timeSeconds, orbitScaleMode);
    const baseRadius = displayBodyRadius(planet, system, orbitScaleMode) * bodyScaleCap;
    const isParentFocused = activeParentId === planet.id;
    const parentBlend = isParentFocused ? focusBlend : 0;
    const radiusUnits = baseRadius * (1 - 0.66 * parentBlend);
    const exaggeration = planet.radiusM > 0 ? (radiusUnits * scaleM) / planet.radiusM : 0;

    const resolved = withVisualMetadata({
      id: planet.id,
      name: planet.name,
      bodyKind: 'planet',
      parentId: null,
      worldPosM,
      radiusUnits,
      realRadiusM: planet.radiusM,
      semiMajorAxisM: planet.semiMajorAxisM,
      exaggeration,
      color: planetColor(planet),
      atmosphere: planet.atmosphere,
      tiltRad: planet.tiltRad,
      spinRad: (2 * Math.PI * timeSeconds) / planet.spinPeriodS,
      surfaceSeed: planet.surfaceSeed,
      surfaceClass: BODY_SURFACE_CLASS_ID[planet.class],
      hue: planet.hue,
      rings: planet.rings ?? null,
      moonOrbitRadiusUnits: 0,
    });
    planetEntries.push(resolved);
    allBodies.push(resolved);

    const rawGap = nearestPlanetGapUnits(planet, system, orbitScaleMode);
    const moons = resolveMoonsForParent(
      {
        id: planet.id,
        worldPosM,
        radiusUnits,
        realRadiusM: planet.radiusM,
        tiltRad: planet.tiltRad,
        rings: planet.rings ?? null,
        moons: planet.moons,
        nearestGapUnits: Number.isFinite(rawGap) ? rawGap : 0.25,
      },
      scaleM,
      timeSeconds,
      parentBlend,
    );
    allBodies.push(...moons);
  }

  for (const dwarf of system.dwarfPlanets ?? []) {
    const worldPosM = bodyDisplayPosition(dwarf, system, timeSeconds, orbitScaleMode);
    const isParentFocused = activeParentId === dwarf.id;
    const parentBlend = isParentFocused ? focusBlend : 0;
    const radiusUnits = Math.min(dwarf.sizeFraction * bodyScaleCap, maxAllowedBodyRadius) * (1 - 0.45 * parentBlend);
    const drawnM = radiusUnits * scaleM;

    const resolved = withVisualMetadata({
      id: dwarf.id,
      name: dwarf.name,
      bodyKind: 'dwarf',
      parentId: null,
      worldPosM,
      radiusUnits,
      realRadiusM: dwarf.radiusM,
      semiMajorAxisM: dwarf.semiMajorAxisM,
      exaggeration: dwarf.radiusM > 0 ? drawnM / dwarf.radiusM : 0,
      color: bodyColor(dwarf.class, dwarf.hue),
      atmosphere: dwarf.atmosphere,
      tiltRad: dwarf.tiltRad,
      spinRad: (2 * Math.PI * timeSeconds) / dwarf.spinPeriodS,
      surfaceSeed: dwarf.surfaceSeed,
      surfaceClass: BODY_SURFACE_CLASS_ID[dwarf.class],
      hue: dwarf.hue,
      rings: dwarf.rings ?? null,
      moonOrbitRadiusUnits: 0,
    });
    allBodies.push(resolved);

    const moons = resolveMoonsForParent(
      {
        id: dwarf.id,
        worldPosM,
        radiusUnits,
        realRadiusM: dwarf.radiusM,
        tiltRad: dwarf.tiltRad,
        rings: dwarf.rings ?? null,
        moons: dwarf.moons,
        nearestGapUnits: 0.14,
      },
      scaleM,
      timeSeconds,
      parentBlend,
    );
    allBodies.push(...moons);
  }

  const cometTails: {
    id: string;
    worldPosM: Vec3;
    tailDir: Vec3;
    tailLength: number;
    comaRadius: number;
    tailTint: readonly [number, number, number];
    dustTint: readonly [number, number, number];
    intensity: number;
    seed: number;
  }[] = [];

  for (const comet of system.comets ?? []) {
    const worldPosM = bodyDisplayPosition(comet, system, timeSeconds, orbitScaleMode);
    const realPos = keplerPosition(comet, timeSeconds);
    const realDistAu = Math.hypot(realPos.x, realPos.y, realPos.z) / AU_M;
    const intensity = Math.min(
      1.0,
      Math.max(0.22, 1.28 - 0.18 * Math.log2(Math.max(0.25, realDistAu))),
    );
    const isFocused = focusedBodyId === comet.id;
    const cometFocus = isFocused ? focusBlend : 0;
    const nucleusRadius = Math.min(0.0028 * bodyScaleCap, maxAllowedBodyRadius * 0.5) * (1 - 0.45 * cometFocus);
    const tailLen = (0.045 + 0.14 * intensity) * (1 - 0.55 * cometFocus);
    const comaRadius = nucleusRadius * (2.6 + 2.0 * intensity);

    const len = Math.hypot(worldPosM.x, worldPosM.y, worldPosM.z) || 1;
    const tailDir: Vec3 = {
      x: worldPosM.x / len,
      y: worldPosM.y / len,
      z: worldPosM.z / len,
    };
    const cometSeed = fnv1a32(`comet:${comet.id}`) / 4294967296;
    const spinPeriodS = SOL_COMET_SPIN_PERIOD_S[comet.id] ?? (10 + 36 * cometSeed) * 3600;

    allBodies.push(
      withVisualMetadata({
        id: comet.id,
        name: comet.name,
        bodyKind: 'comet',
        parentId: null,
        worldPosM,
        radiusUnits: nucleusRadius,
        realRadiusM: comet.radiusM,
        semiMajorAxisM: comet.semiMajorAxisM,
        exaggeration: comet.radiusM > 0 ? (nucleusRadius * scaleM) / comet.radiusM : 0,
        color: [0.58, 0.64, 0.72],
        atmosphere: 0.28,
        tiltRad: 0.25 + cometSeed * 0.9,
        spinRad: (2 * Math.PI * timeSeconds) / spinPeriodS,
        surfaceSeed: cometSeed,
        surfaceClass: BODY_SURFACE_CLASS_ID.ice,
        hue: 0.5,
        rings: null,
        moonOrbitRadiusUnits: 0,
      }),
    );

    cometTails.push({
      id: comet.id,
      worldPosM,
      tailDir,
      tailLength: tailLen,
      comaRadius,
      tailTint: comet.tailTint,
      dustTint: comet.dustTint,
      intensity,
      seed: cometSeed,
    });
  }

  if (focusedBodyId !== null && focusBlend > 0.01) {
    const targetBelt = (system.belts ?? []).find(
      (b) => b.id === focusedBodyId || focusedBodyId.startsWith(`${b.id}-rock-`),
    );
    if (targetBelt) {
      allBodies.push(
        ...resolveBeltCluster(
          targetBelt,
          system,
          timeSeconds,
          orbitScaleMode,
          focusBlend,
          options.beltAzimuthRad,
        ),
      );
    }
  }

  return { planets: planetEntries, bodies: allBodies, comets: cometTails };
}

/**
 * Look up a body's current system-frame world position in metres (`'sun'` returns origin).
 */
export function focusedBodyWorldPositionM(
  system: StarSystem,
  bodyId: string,
  timeSeconds: number,
  options: SceneFrameOptions = {},
): Vec3 | null {
  if (bodyId === 'sun') return { x: 0, y: 0, z: 0 };
  const orbitScaleMode = options.orbitScaleMode ?? 'orrery';
  const targetBelt = (system.belts ?? []).find((b) => b.id === bodyId);
  if (targetBelt) {
    return beltAnchorWorldPositionM(
      targetBelt,
      system,
      timeSeconds,
      orbitScaleMode,
      options.beltAzimuthRad,
    );
  }
  const resolved = resolveBodyWorldState(system, timeSeconds, {
    ...options,
    focusedBodyId: bodyId,
    focusBlend: options.focusBlend ?? 1,
  });
  const hit = resolved.bodies.find((b) => b.id === bodyId);
  return hit ? hit.worldPosM : null;
}

/**
 * Ideal camera distance in metres to frame a selected body, its rings, and its moons cleanly.
 */
export function recommendedFocusDistanceM(
  system: StarSystem,
  bodyId: string,
  timeSeconds: number,
  options: SceneFrameOptions = {},
): number {
  const scaleM = displayScaleM(system);
  if (bodyId === 'sun') return 0.62 * scaleM;
  const orbitScaleMode = options.orbitScaleMode ?? 'orrery';
  const targetBelt = (system.belts ?? []).find((b) => b.id === bodyId);
  if (targetBelt) {
    const midR = 0.5 * (targetBelt.innerAu + targetBelt.outerAu) * AU_M;
    return orbitScaleMode === 'true' ? Math.min(0.018 * scaleM, midR * 0.14) : 0.018 * scaleM;
  }

  const resolved = resolveBodyWorldState(system, timeSeconds, {
    ...options,
    focusedBodyId: bodyId,
    focusBlend: 1,
  });
  const body = resolved.bodies.find((b) => b.id === bodyId);
  if (!body) return 0.52 * scaleM;

  const tanHalfFov = Math.tan(FOV_Y_RAD / 2);
  let framingRadiusUnits = body.radiusUnits * 4.0;
  if (body.rings) {
    framingRadiusUnits = Math.max(
      framingRadiusUnits,
      body.radiusUnits * body.rings.outerRadiusRatio * 1.45,
    );
  }
  const childMoons = resolved.bodies.filter((b) => b.parentId === body.id);
  if (childMoons.length > 0) {
    const maxMoonOrbit = Math.max(...childMoons.map((m) => m.moonOrbitRadiusUnits));
    framingRadiusUnits = Math.max(framingRadiusUnits, maxMoonOrbit * 0.72);
  }
  if (body.bodyKind === 'moon' || body.bodyKind === 'asteroid') {
    framingRadiusUnits = body.radiusUnits * 5.2;
  }

  const distUnits = framingRadiusUnits / Math.max(0.32 * tanHalfFov, 1e-4);
  return Math.max(distUnits, body.radiusUnits * 2.6) * scaleM;
}

/**
 * Minimum legal wheel-zoom distance in metres for the active focus state.
 */
export function minimumFocusDistanceM(
  system: StarSystem,
  focusedBodyId: string | null,
  timeSeconds: number,
  options: SceneFrameOptions = {},
): number {
  const scaleM = displayScaleM(system);
  if (!focusedBodyId) return 0.12 * scaleM;
  if (focusedBodyId === 'sun') return 0.14 * scaleM;
  if ((system.belts ?? []).some((b) => b.id === focusedBodyId)) return 0.0011 * scaleM;

  const resolved = resolveBodyWorldState(system, timeSeconds, {
    ...options,
    focusedBodyId,
    focusBlend: 1,
  });
  const body = resolved.bodies.find((b) => b.id === focusedBodyId);
  if (!body) return 0.08 * scaleM;
  const minClear = body.rings
    ? body.radiusUnits * Math.max(1.55, body.rings.outerRadiusRatio * 0.92)
    : body.radiusUnits * 1.55;
  return Math.max(minClear * scaleM, 1e-5 * scaleM);
}

export function buildSceneFrame(
  system: StarSystem,
  camera: Camera,
  timeSeconds: number,
  aspect: number,
  viewportHeightPx = 1080,
  lod = 0,
  options: SceneFrameOptions = {},
): SceneFrame {
  const scale = displayScaleM(system);
  const orbitScaleMode = options.orbitScaleMode ?? 'orrery';
  const focusedBodyId = options.focusedBodyId ?? null;

  const resolved = resolveBodyWorldState(system, timeSeconds, options);

  // Adaptive near plane when zoomed tight onto a planet, ring, moon, or belt cluster.
  let nearUnits = NEAR_UNITS;
  if (focusedBodyId !== null) {
    const focusedPos = focusedBodyWorldPositionM(system, focusedBodyId, timeSeconds, options);
    if (focusedPos) {
      const distUnits =
        Math.hypot(
          focusedPos.x - camera.x,
          focusedPos.y - camera.y,
          focusedPos.z - camera.z,
        ) / scale;
      nearUnits = Math.min(NEAR_UNITS, Math.max(1e-6, distUnits * 0.03));
    }
  }

  const basis = cameraBasis(camera.yaw, camera.pitch);
  const viewProjection = multiply(reverseZProjection(aspect, nearUnits), viewFromBasis(basis));

  const focalPx = viewportHeightPx / (2 * Math.tan(FOV_Y_RAD / 2));
  const cameraDistanceUnits = Math.hypot(camera.x, camera.y, camera.z) / scale;
  const starCoreRadius = computeStarCoreRadius(system, orbitScaleMode);
  const scaledGlare = starCoreRadius * (STAR_DISPLAY_RADIUS / STAR_CORE_RADIUS);
  const baseStarGlare =
    orbitScaleMode === 'true'
      ? Math.min(STAR_DISPLAY_RADIUS, scaledGlare)
      : Math.max(STAR_DISPLAY_RADIUS, scaledGlare);
  const starRadius = Math.max(
    baseStarGlare,
    (STAR_MIN_PX * cameraDistanceUnits) / focalPx,
  );

  // Double-precision camera-relative subtraction BEFORE dividing by `scale` (ADR-0008).
  const relative = (wx: number, wy: number, wz: number): Vec3 => ({
    x: (wx - camera.x) / scale,
    y: (wy - camera.y) / scale,
    z: (wz - camera.z) / scale,
  });

  let primaryStarWorldOffsetM: Vec3 = { x: 0, y: 0, z: 0 };
  let companionStar: CompanionStarFrame | null = null;
  if (system.companion) {
    const comp = system.companion;
    const compMorph = resolveStarMorphology(comp.star);
    const innermostOrbit = system.planets[0]
      ? displayOrbitRadius(system.planets[0], system, orbitScaleMode)
      : Infinity;
    const compBaseCore = STAR_CORE_RADIUS * compMorph.displayRadiusScale;
    const compCoreRadius =
      orbitScaleMode === 'true'
        ? Math.min(compBaseCore, starCoreRadius * 0.85)
        : Math.min(compBaseCore, Math.max(0.015, innermostOrbit * 0.55));
    const compBaseGlare =
      orbitScaleMode === 'true'
        ? Math.min(STAR_DISPLAY_RADIUS, compCoreRadius * (STAR_DISPLAY_RADIUS / STAR_CORE_RADIUS))
        : Math.max(STAR_DISPLAY_RADIUS * 0.72, compCoreRadius * (STAR_DISPLAY_RADIUS / STAR_CORE_RADIUS));
    const compGlareRadius = Math.max(compBaseGlare, (STAR_MIN_PX * cameraDistanceUnits) / focalPx);

    const theta = comp.phaseRad + (2 * Math.PI * timeSeconds) / Math.max(comp.orbitalPeriodS, 1);
    let sepUnits: number;
    if (comp.tidalBridge) {
      sepUnits = (starCoreRadius + compCoreRadius) * 1.72;
    } else {
      const minSep = starCoreRadius + compCoreRadius * 1.55;
      const maxSafe = Number.isFinite(innermostOrbit) ? innermostOrbit * 0.68 : 0.42;
      const maxSep = Math.max(starCoreRadius + compCoreRadius * 1.65, maxSafe);
      sepUnits = Math.max(minSep, Math.min(maxSep, Math.max(starCoreRadius + compCoreRadius * 1.75, 0.24)));
    }
    const dirX = Math.cos(theta);
    const dirY = Math.sin(theta) * Math.sin(comp.inclinationRad);
    const dirZ = Math.sin(theta) * Math.cos(comp.inclinationRad);
    const primOffUnits = -comp.massFraction * sepUnits;
    const compOffUnits = (1 - comp.massFraction) * sepUnits;

    primaryStarWorldOffsetM = {
      x: dirX * primOffUnits * scale,
      y: dirY * primOffUnits * scale,
      z: dirZ * primOffUnits * scale,
    };
    companionStar = {
      id: comp.id,
      name: comp.name,
      star: comp.star,
      center: relative(dirX * compOffUnits * scale, dirY * compOffUnits * scale, dirZ * compOffUnits * scale),
      coreRadius: compCoreRadius,
      glareRadius: compGlareRadius,
      spinRad: ((timeSeconds * 0.28) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2),
      tidalBridge: Boolean(comp.tidalBridge),
    };
  }

  const toScenePlanet = (b: ResolvedWorldBody): ScenePlanet => ({
    id: b.id,
    name: b.name,
    bodyKind: b.bodyKind,
    parentId: b.parentId,
    worldPosM: b.worldPosM,
    center: relative(b.worldPosM.x, b.worldPosM.y, b.worldPosM.z),
    radius: b.radiusUnits,
    color: b.color,
    atmosphere: b.atmosphere,
    tiltRad: b.tiltRad,
    spinRad: b.spinRad,
    surfaceSeed: b.surfaceSeed,
    surfaceClass: b.surfaceClass,
    realRadiusM: b.realRadiusM,
    semiMajorAxisM: b.semiMajorAxisM,
    exaggeration: b.exaggeration,
    ringInnerRatio: b.rings ? b.rings.innerRadiusRatio : 0,
    ringOuterRatio: b.rings ? b.rings.outerRadiusRatio : 0,
    ringOpacity: b.rings ? b.rings.opacity : 0,
    ringSeed: b.rings ? b.rings.seed : 0,
    ringStyle: b.rings ? b.rings.style : 0,
    visualProfile: b.visualProfile,
    meshKind: b.meshKind,
    oblateness: b.oblateness,
  });

  const planets = resolved.planets.map(toScenePlanet);
  const bodies = resolved.bodies.map(toScenePlanet);

  const rings: SceneRing[] = [];
  for (const b of resolved.bodies) {
    if (!b.rings) continue;
    rings.push({
      parentId: b.id,
      center: relative(b.worldPosM.x, b.worldPosM.y, b.worldPosM.z),
      outerRadius: b.radiusUnits * b.rings.outerRadiusRatio,
      innerNorm: b.rings.innerRadiusRatio / b.rings.outerRadiusRatio,
      planetRadius: b.radiusUnits,
      color: b.rings.color,
      opacity: b.rings.opacity,
      tiltRad: b.tiltRad,
      seed: b.rings.seed,
      style: b.rings.style,
    });
  }

  const comets: SceneCometTail[] = resolved.comets.map((c) => ({
    id: c.id,
    center: relative(c.worldPosM.x, c.worldPosM.y, c.worldPosM.z),
    tailDir: c.tailDir,
    tailLength: c.tailLength,
    comaRadius: c.comaRadius,
    tailTint: c.tailTint,
    dustTint: c.dustTint,
    intensity: c.intensity,
    seed: c.seed,
  }));

  // Build moon orbit rings for the focused parent (or any parent the camera is zoomed near).
  const activeParents = new Set<string>();
  if (focusedBodyId) {
    const focused = resolved.bodies.find((b) => b.id === focusedBodyId);
    if (focused) {
      activeParents.add(focused.parentId ?? focused.id);
    }
  }
  for (const b of resolved.bodies) {
    if (b.bodyKind !== 'planet' && b.bodyKind !== 'dwarf') continue;
    const distUnits =
      Math.hypot(b.worldPosM.x - camera.x, b.worldPosM.y - camera.y, b.worldPosM.z - camera.z) /
      scale;
    if (distUnits < b.radiusUnits * 14) {
      activeParents.add(b.id);
    }
  }

  const moonOrbits: SceneMoonOrbit[] = [];
  if (activeParents.size > 0) {
    for (const b of resolved.bodies) {
      if (b.bodyKind !== 'moon' || !b.parentId || !activeParents.has(b.parentId)) continue;
      if (!b.moonSource) continue;
      const parent = resolved.bodies.find((p) => p.id === b.parentId);
      if (!parent) continue;
      const parentCenter = relative(parent.worldPosM.x, parent.worldPosM.y, parent.worldPosM.z);
      const pts = sampleKeplerOrbit(b.moonSource, 72, (realDist) =>
        b.moonSource!.semiMajorAxisM > 0
          ? (realDist / b.moonSource!.semiMajorAxisM) * b.moonOrbitRadiusUnits
          : b.moonOrbitRadiusUnits,
      ).map((pt) =>
        b.parentTiltRad ? rotateByAxialTiltX(pt, b.parentTiltRad) : pt,
      );
      moonOrbits.push({
        moonId: b.id,
        parentId: b.parentId,
        parentCenter,
        orbitRadiusUnits: b.moonOrbitRadiusUnits,
        points: pts,
        focused: focusedBodyId === b.id,
      });
    }
  }

  return {
    viewProjection,
    starCenter: relative(
      primaryStarWorldOffsetM.x,
      primaryStarWorldOffsetM.y,
      primaryStarWorldOffsetM.z,
    ),
    starRadius,
    starCoreRadius,
    starColor: system.star.color,
    starTemperatureK: system.star.temperatureK,
    companionStar,
    primaryStarWorldOffsetM,
    planets,
    bodies,
    rings,
    comets,
    moonOrbits,
    orbitRadii: system.planets.map((planet) => displayOrbitRadius(planet, system, orbitScaleMode)),
    nearUnits,
    lod,
    orbitScaleMode,
    focusedBodyId,
  };
}

const CLASS_PALETTE: Readonly<Record<BodySurfaceClass, readonly [number, number]>> = Object.freeze({
  gas: [0.045, 0.115],
  ice: [0.50, 0.60],
  ocean: [0.33, 0.40],
  rock: [0.015, 0.075],
  'super-earth': [0.055, 0.125],
  volcanic: [0.085, 0.145],
  haze: [0.065, 0.11],
  asteroid: [0.04, 0.10],
});

export function bodyColor(surfaceClass: BodySurfaceClass, hue: number): [number, number, number] {
  const band = CLASS_PALETTE[surfaceClass];
  if (surfaceClass === 'gas' && hue > 0.84) return hueToRgb(0.54 + (hue - 0.84) * 0.5);
  return hueToRgb(band[0] + (band[1] - band[0]) * hue);
}

export function planetColor(planet: Planet): [number, number, number] {
  return bodyColor(planet.class, planet.hue);
}

export function hueToRgb(hue: number): [number, number, number] {
  const h = ((hue % 1) + 1) % 1;
  const sector = h * 6;
  const fraction = sector - Math.floor(sector);
  const value = 0.55;
  const saturation = 0.45;
  const p = value * (1 - saturation);
  const q = value * (1 - saturation * fraction);
  const t = value * (1 - saturation * (1 - fraction));

  switch (Math.floor(sector) % 6) {
    case 0:
      return [value, t, p];
    case 1:
      return [q, value, p];
    case 2:
      return [p, value, t];
    case 3:
      return [p, q, value];
    case 4:
      return [t, p, value];
    default:
      return [value, p, q];
  }
}

/** Default framing: high enough to see all expanded orbits clearly, close enough that the star dominates. */
export function defaultSystemCamera(system: StarSystem): Camera {
  const scale = displayScaleM(system);
  return {
    x: 0,
    y: 1.48 * scale,
    z: 2.00 * scale,
    yaw: 0,
    pitch: -Math.atan2(1.48, 2.00),
    target: { x: 0, y: 0, z: 0 },
  };
}
