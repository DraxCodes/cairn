/**
 * Turns a system plus a camera into the numbers the GPU needs, and nothing else.
 *
 * This is where the orrery distortion, the metre→display-unit conversion, and the ADR-0008 rule
 * all meet. It is deliberately pure so each of those can be tested without a GPU:
 *
 * - **One display unit is the outermost orbit.** At 13 AU across, a planet is 10⁻⁵ of a unit, so
 *   float32 has metres to spare at the near end. The real metre values never reach the GPU.
 * - **Camera-relative subtraction happens here, in doubles**, on metre values, before the divide
 *   by the frame scale. That ordering is the whole of ADR-0008.
 * - **Near plane is a fraction of a unit**, not of the scene's real size, because reverse-Z wants
 *   near/far in the units the vertices are in.
 */

import { cameraBasis, FOV_Y_RAD, multiply, reverseZProjection, viewFromBasis, type Vec3 } from './camera';
import type { Camera } from '../state/url-state';
import { LY_M } from '../universe/disc';
import {
  PLANET_CLASS_ID,
  displayBodyRadius,
  displayOrbitRadius,
  displayPosition,
  exaggerationFactor,
  type Planet,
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

/** Near plane in display units (1 unit = outermost orbit). 0.2% of the frame. */
export const NEAR_UNITS = 0.002;
/** The star's glare quad, in units. The visible photosphere is much smaller than this. */
export const STAR_DISPLAY_RADIUS = 0.135;
/**
 * The star's minimum on-screen radius, in device pixels. Past the crossfade the glare quad would
 * otherwise shrink below a pixel and vanish; this is what keeps the home star findable at 1:1
 * through the handoff (issue 04 D5). It never enlarges the star at orrery scale. Sized to read as
 * the brightest single point in its neighbourhood once the disc resolves, not merely as one more
 * impostor: the galaxy pass fades its own local field out, so this quad is the whole of the mark.
 */
export const STAR_MIN_PX = 3.4;
/**
 * The opaque core's radius, in units — the disc that writes depth and occludes. It is held
 * **absolute** (0.075 × 0.55, the size verified against planets crossing the sun) rather than as
 * a fraction of the glare: the glare was later widened to 0.135 for the corona's tail, and the
 * occluder must not grow with it.
 */
export const STAR_CORE_RADIUS = 0.075 * 0.55;

export interface ScenePlanet {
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
  /** Surface class as the shader's ABI number (`PLANET_CLASS_ID`). */
  readonly surfaceClass: number;
  /** Real values, for the HUD: not used by the GPU. */
  readonly realRadiusM: number;
  readonly semiMajorAxisM: number;
  readonly exaggeration: number;
}

export interface SceneFrame {
  readonly viewProjection: Float32Array;
  /** Camera-relative star centre, display units. */
  readonly starCenter: Vec3;
  readonly starRadius: number;
  /** Radius of the opaque, depth-writing core. Everything behind it is occluded. */
  readonly starCoreRadius: number;
  readonly starColor: readonly [number, number, number];
  readonly planets: readonly ScenePlanet[];
  /** Orbit radii in display units, one per planet, outermost last. */
  readonly orbitRadii: readonly number[];
  readonly nearUnits: number;
  /**
   * The shared crossfade value (issue 04 D4). 0 is the orrery, 1 is the resolved galaxy. Every
   * pipeline consumes this one number; there is no per-pipeline threshold and no CPU mode switch.
   */
  readonly lod: number;
}

/** Metres → display units, given the system's outermost orbit. */
export function displayScaleM(system: StarSystem): number {
  const outermost = system.planets[system.planets.length - 1];
  return outermost ? outermost.semiMajorAxisM : 1;
}

export function buildSceneFrame(
  system: StarSystem,
  camera: Camera,
  timeSeconds: number,
  aspect: number,
  viewportHeightPx = 1080,
  lod = 0,
): SceneFrame {
  const scale = displayScaleM(system);
  const basis = cameraBasis(camera.yaw, camera.pitch);
  const viewProjection = multiply(reverseZProjection(aspect, NEAR_UNITS), viewFromBasis(basis));

  // Pixels per display unit at distance 1. The star's glare keeps a minimum footprint so it is
  // still a point the eye can find when the orrery is one dot inside the galaxy.
  const focalPx = viewportHeightPx / (2 * Math.tan(FOV_Y_RAD / 2));
  const cameraDistanceUnits = Math.hypot(camera.x, camera.y, camera.z) / scale;
  const starRadius = Math.max(
    STAR_DISPLAY_RADIUS,
    (STAR_MIN_PX * cameraDistanceUnits) / focalPx,
  );

  // The camera is at (camera.x, camera.y, camera.z) in metres; every object is expressed as
  // `(objectMetres - cameraMetres) / scale`. Both subtractions are doubles, so the result is
  // small even when the camera is 10¹¹ m from the origin.
  const relative = (wx: number, wy: number, wz: number): Vec3 => ({
    x: (wx - camera.x) / scale,
    y: (wy - camera.y) / scale,
    z: (wz - camera.z) / scale,
  });

  const planets = system.planets.map((planet) => {
    const world = displayPosition(planet, system, timeSeconds);
    return {
      center: relative(world.x, world.y, world.z),
      radius: displayBodyRadius(planet, system),
      color: planetColor(planet),
      atmosphere: planet.atmosphere,
      tiltRad: planet.tiltRad,
      spinRad: (2 * Math.PI * timeSeconds) / planet.spinPeriodS,
      surfaceSeed: planet.surfaceSeed,
      surfaceClass: PLANET_CLASS_ID[planet.class],
      realRadiusM: planet.radiusM,
      semiMajorAxisM: planet.semiMajorAxisM,
      exaggeration: exaggerationFactor(planet, system),
    } satisfies ScenePlanet;
  });

  return {
    viewProjection,
    starCenter: relative(0, 0, 0),
    starRadius,
    starCoreRadius: STAR_CORE_RADIUS,
    starColor: system.star.color,
    planets,
    orbitRadii: system.planets.map((planet) => displayOrbitRadius(planet, system)),
    nearUnits: NEAR_UNITS,
    lod,
  };
}

/**
 * Hue → a damped, slightly desaturated RGB. Planet surfaces are muted on purpose: saturated
 * spheres read as billiard balls rather than worlds, and the star is the only saturated thing.
 */
/**
 * Surface colour is chosen **by class**, not from the whole hue wheel. A random hue gives candy
 * planets — a green gas giant, a magenta ice world — and the eye reads "wrong" before it can say
 * why. Real bodies cluster: gas giants amber and cream, ice worlds pale blue, rock rust and grey,
 * oceans blue-green. `planet.hue` is the variation *within* that band, so the generator stays
 * honest and the palette stays presentation.
 */
const CLASS_PALETTE: Readonly<Record<Planet['class'], readonly [number, number]>> = Object.freeze({
  gas: [0.045, 0.115],
  ice: [0.50, 0.60],
  ocean: [0.33, 0.40],
  rock: [0.015, 0.075],
  'super-earth': [0.055, 0.125],
});

export function planetColor(planet: Planet): [number, number, number] {
  const band = CLASS_PALETTE[planet.class];
  // One gas giant in six is a cold blue world, which is the exception that keeps the family from
  // looking like a single planet recoloured.
  if (planet.class === 'gas' && planet.hue > 0.84) return hueToRgb(0.54 + (planet.hue - 0.84) * 0.5);
  return hueToRgb(band[0] + (band[1] - band[0]) * planet.hue);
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

/** Default framing: high enough to see the orbits, close enough that the star has presence. */
export function defaultSystemCamera(system: StarSystem): Camera {
  const scale = displayScaleM(system);
  // Tuned against the near edge of the outermost orbit, which is the part that clips first.
  // With the eye at (0, 1.33, 1.79)·scale and pitch aimed at the origin, that edge projects to
  // |ndc.y| ≈ 0.90 at 16:9 — the ring fills the frame without touching it. A test pins this.
  return {
    x: 0,
    y: 1.33 * scale,
    z: 1.79 * scale,
    yaw: 0,
    pitch: -Math.atan2(1.33, 1.79),
    // The star is the frame origin, so the opening view orbits it, not a panned point.
    target: { x: 0, y: 0, z: 0 },
  };
}