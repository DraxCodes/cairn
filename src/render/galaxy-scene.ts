/**
 * Turns one galaxy plus a camera into camera-relative float32 impostors, and decides **when the
 * galaxy is legible**.
 *
 * Two rules meet here, and both are load-bearing:
 *
 * - **ADR-0008**: absolute star positions are doubles; the camera is subtracted in doubles and
 *   only the small, camera-relative result is rounded to float32. This module never uploads a
 *   home-relative or galaxy-relative position, so a local star's parallax survives at 10²¹ m.
 * - **Issue 04 D4**: the system→galaxy handoff is triggered by whether the galaxy's **arm
 *   contrast is readable**, not by the system's on-screen radius. A system-first trigger produces
 *   the astrolabe frame the council named. The `lod` below is the envelope in which the arm
 *   modulation resolves: the disc has to be seen as a compact object rather than an unbounded
 *   band, the arm band has to be wider than a few pixels, and the disc has to be inclined enough
 *   that the arms are not collapsed to a line.
 *
 * The population itself lives in `src/universe/galaxy.ts`; this file only packs it.
 */

import {
  cameraBasis,
  FOV_Y_RAD,
  multiply,
  reverseZProjection,
  viewFromBasis,
  type Vec3,
} from './camera';
import type { Camera } from '../state/url-state';
import { GALAXY_RADIUS_M } from './scale';
import { formatAddress, type Address } from '../frame/address';
import { fieldFocalPx, type FieldInstance } from '../universe/field';
import {
  GALACTIC_PLANE_NORMAL,
  GALAXY_TIER_STARS,
  LOCAL_RADIUS_M,
  V2_GALAXY_TIER_STARS,
  hasSuppressedSyntheticLocal,
  toDiscFrame,
  type Galaxy,
  type GalaxyTier,
} from '../universe/galaxy';
import { LY_M } from '../universe/disc';

/**
 * The furthest the wheel may retreat for a galaxy of radius `radius`, metres.
 *
 * Twelve radii frames the whole disc with the home star inside it and leaves room to look at the
 * surroundings. It follows the galaxy's own size: a 0.5e20 galaxy and a 9e20 one cannot share a
 * ceiling, or the small one's ceiling is a meaningless four decades beyond anything it can show and
 * the large one's is inside its own disc.
 */
export function galaxyMaxDistanceM(radius: number): number {
  return radius * 12;
}

/**
 * The reference ceiling, for callers that have no galaxy (a test, a default). One galaxy's own
 * limit is `galaxyMaxDistanceM(galaxy.radius)`; use that wherever the galaxy is known.
 */
export const GALAXY_MAX_DISTANCE_M = galaxyMaxDistanceM(GALAXY_RADIUS_M);

/**
 * The impostor's screen footprint, in device pixels **at 1080p**.
 *
 * The footprint is constant in pixels because a star is a point source: its apparent size is the
 * optics' PSF, not its distance. What must *not* be constant is the number of stars a pixel holds —
 * that falls as `1/distance²`, which is what makes approaching resolve the field instead of merely
 * enlarging it.
 *
 * Earlier values (`4.65`–`5.05`) came from issue 04 D6, which measured *grain* on the whole-frame
 * image and concluded "footprint, not count, controls stipple". That was right about stipple and
 * wrong about what the eye was being asked to see: a 9.7 px diameter soft sprite at every distance
 * tiles the disc into a continuous carpet at the gated 2.6 R framing (median visible blob 400 px
 * across, 6% of peaks with real contrast), so there is no "star" anywhere in the picture to resolve
 * into. The owner's reference field measures a 2 px median peak with 90% of the disc black.
 *
 * The spread matters as much as the span: `MIN` is a dim star, `MAX` a bright one, and the gap
 * between them is the per-star size cue the iteration-4 gate asked for (flaw F1). It is scaled by
 * `viewportHeightPx / 1080` so 4K keeps the same covered fraction instead of becoming sparse.
 *
 * **Both footprints exist, and `resolve` chooses.** `GALAXY_BOOT_*` is the old 9.7 px sprite: at
 * the orrery the disc is an unresolved dust band behind the system, its stars overlap ~19×, and
 * the wide sprite is what makes that a smooth band instead of a belt of points (ADR-0015 pins that
 * frame). `GALAXY_STAR_*` is the resolved field. Interpolating by `resolve` keeps Layer 2's boot
 * frame exactly as it was while the approach resolves — which is also the physical reading: the
 * same population is unresolved when far and resolved when near.
 *
 * Not `lod`: `lod` also falls when the camera enters the disc, which would revert a deep view to
 * the boot blob. See `GALAXY_SPRITE_RESOLVE_START_R`.
 */
export const GALAXY_STAR_MIN_PX = 1.10;
/** The largest a bright impostor gets. See `GALAXY_STAR_MIN_PX` for why the span is wide. */
export const GALAXY_STAR_MAX_PX = 3.10;
/** The boot/orrery footprint: the pre-resolve sprite, kept so Layer 2's dust band does not change. */
export const GALAXY_BOOT_STAR_MIN_PX = 4.65;
/** The largest boot impostor. See `GALAXY_BOOT_STAR_MIN_PX`. */
export const GALAXY_BOOT_STAR_MAX_PX = 5.05;
/**
 * Overall additive gain **at `resolve` 0** (the orrery), unchanged from the gated baseline.
 *
 * A star's total light is `amplitude · gain · ∫shape · (2·footprintPx)²`. Every other gain is
 * derived from this one by holding that product constant (`galaxyGain`), so moving the footprint
 * — or the fragment profile — redistributes the same flux instead of dimming or lifting the disc.
 * The arithmetic and its measured effect are in `docs/notes/galaxy-never-resolves-on-approach.md`.
 */
export const GALAXY_GAIN = 0.194;

/**
 * Where the sprite stops being the orrery's dust band and starts being a resolved star, in
 * multiples of the **galaxy radius** from the home star.
 *
 * This is deliberately *not* `lod`. `lod` answers "is the galaxy legible as a spiral" — it is a
 * property of the disc's silhouette against the frame, and it correctly falls to 0 both at the
 * orrery and when the camera is inside the disc. Keying the sprite on it therefore meant that
 * flying *into* the disc silently put every star back to the 9.7 px boot blob, and the last leg of
 * the approach collapsed into undifferentiated grain (the iteration-5 gate's binding flaw).
 *
 * "Has the camera left the system?" is the question the sprite actually depends on, and it has a
 * clean seven-decade margin on this population: the orrery orbits the home star at ~7e12 m, which
 * is 1.4e-8 R, while the closest a galaxy view reaches is ~0.5 R. The ramp is 1e-4 R → 1e-3 R:
 * ~7,000× (four decades) above the orrery and ~500× (under three decades) below the nearest
 * resolved view, so no legitimate framing sits inside the ramp. It is monotonic along both zoom
 * paths — out of the system, and in through the disc — so there is exactly one crossing and no
 * reversal to pop.
 *
 * ADR-0015 pins the orrery frame as a smooth dust band: `resolve` is 0 there, so the wide sprite,
 * the wide footprint, the boot gain and the boot reveal window are all still selected, and that
 * frame is byte-identical.
 */
export const GALAXY_SPRITE_RESOLVE_START_R = 1e-4;
/** Full resolution distance, in galaxy radii. See `GALAXY_SPRITE_RESOLVE_START_R`. */
export const GALAXY_SPRITE_RESOLVE_FULL_R = 1e-3;

/**
 * How resolved the field is, 0 at the orrery and 1 once the camera is a thousandth of the galaxy's
 * radius from home (the whole disc, and anything inside it, is 1).
 *
 * `cameraToHomeM` — not the distance to the galactic centre — because home sits at 0.55 R from the
 * centre and is the orbit target: the two views that must be told apart, the orrery and a deep
 * zoom, are the *same* point in the disc's frame and differ only in how far the eye has travelled.
 */
export function galaxyResolve(radius: number, cameraToHomeM: number): number {
  return smoothstep(
    GALAXY_SPRITE_RESOLVE_START_R * radius,
    GALAXY_SPRITE_RESOLVE_FULL_R * radius,
    cameraToHomeM,
  );
}

const BOOT_MEAN_PX = (GALAXY_BOOT_STAR_MIN_PX + GALAXY_BOOT_STAR_MAX_PX) / 2;
const RESOLVED_MEAN_PX = (GALAXY_STAR_MIN_PX + GALAXY_STAR_MAX_PX) / 2;
/** `∫shape` over the unit quad for the boot profile (`0.72·core + 0.28·w`), Simpson 1e6. */
const BOOT_PROFILE_INTEGRAL = 0.690718;
/** `∫shape` for the resolved profile (`0.93·core + 0.07·w²`), Simpson 1e6. */
const RESOLVED_PROFILE_INTEGRAL = 0.343501;

/** The impostor footprint's lower bound at this `resolve`, in device px at 1080p. */
export function galaxyFootprintMinPx(resolve: number): number {
  return GALAXY_BOOT_STAR_MIN_PX + (GALAXY_STAR_MIN_PX - GALAXY_BOOT_STAR_MIN_PX) * resolve;
}

/** The impostor footprint's upper bound at this `resolve`, in device px at 1080p. */
export function galaxyFootprintMaxPx(resolve: number): number {
  return GALAXY_BOOT_STAR_MAX_PX + (GALAXY_STAR_MAX_PX - GALAXY_BOOT_STAR_MAX_PX) * resolve;
}

/**
 * The additive gain that keeps each star's flux constant as the footprint and profile move with
 * `resolve`. Linear in neither term — it is `1 / r²` — so it is computed rather than interpolated.
 */
export function galaxyGain(resolve: number): number {
  const meanPx = BOOT_MEAN_PX + (RESOLVED_MEAN_PX - BOOT_MEAN_PX) * resolve;
  const integral =
    BOOT_PROFILE_INTEGRAL + (RESOLVED_PROFILE_INTEGRAL - BOOT_PROFILE_INTEGRAL) * resolve;
  return GALAXY_GAIN * (BOOT_MEAN_PX / meanPx) ** 2 * (BOOT_PROFILE_INTEGRAL / integral);
}

/**
 * The local field's collapse window, in projected pixels. Five thousand stars sit inside 100 ly
 * of home, and at galaxy distances that whole sphere projects inside a single pixel — every
 * impostor at its full footprint, stacked on the same spot, saturating into a hard-edged white
 * disc larger than the home star's own glare. The local field is the system's side of the
 * handoff (issue 04 D4), so it fades out as it converges and the orrery's star is the point that
 * survives. The window is in pixels, not distance, so it tracks the frame rather than the camera.
 */
export const LOCAL_CONVERGENCE_MIN_PX = 36;
export const LOCAL_CONVERGENCE_FULL_PX = 180;

/**
 * A clear gap in the disc population around the home star, in pixels at 1080p, measured *out
 * from the star's glare*, not from its centre. `STAR_MIN_PX` gives the corona a 3.4 px radius, so
 * a 3 px gap sits inside the glare and clears nothing; the empty ring has to start outside it.
 * The disc's own 100 ly exclusion sphere projects to under a pixel at galaxy distance, which is
 * why the field otherwise touches the star and its 0.99 luminance ties with it.
 */
export const HOME_GAP_PX = 8.0;
/**
 * The gap is fully clear inside this fraction of the gap's **current** outer edge, closing to
 * nothing at that edge.
 *
 * Both edges must scale together, from `homeGapPx`. An earlier version derived the inner edge from
 * the constant `HOME_GAP_PX` while the outer edge was `HOME_GAP_PX * lod`, so once `lod` fell below
 * this fraction the inner edge was *larger* than the outer one. `smoothstep(edge0 > edge1, …)`
 * inverts rather than saturating: it keeps what is inside the ring and culls everything outside,
 * so the entire galaxy was erased at every intermediate legibility — the pitch sweep and the zoom
 * toward the system both lost the field from ~lod 0.68 down, and it returned only when the block
 * was skipped at lod 0 or the disc left the frustum. Keep them proportional and it cannot invert.
 */
const HOME_GAP_INNER = 0.7;

/** Extra instance budget reserved for dynamically attached nebula interior stars, catalog landmarks, and authored nodes. */
export const GALAXY_EXTRA_STAR_HEADROOM = 4096;

/** Per instance: camera-relative position (3), world-space quad radius (1), rgb+alpha (4). */
export const GALAXY_INSTANCE_FLOATS = 8;
/** The rich tier's local + disc stars plus extra headroom for nebula interior populations. */
export const GALAXY_MAX_INSTANCES =
  Math.max(
    GALAXY_TIER_STARS.rich.local + GALAXY_TIER_STARS.rich.disc,
    V2_GALAXY_TIER_STARS.rich.local + V2_GALAXY_TIER_STARS.rich.disc,
  ) + GALAXY_EXTRA_STAR_HEADROOM;

/** The near plane must match `system-scene`'s, or the two passes disagree about depth. */
const NEAR_UNITS = 0.002;

/**
 * The measured arm-contrast normaliser, per arm count.
 *
 * The measurement is a DFT at the galaxy's **own** arm count (`m = armCount`), which is what makes
 * a three- or four-armed galaxy measurable at all: the old code measured `cos(2·azimuth)`, so a
 * four-armed field reported the beat between its two pairs (near zero) and the HUD called a
 * perfectly legible galaxy unresolvable. The normaliser has to move with it, because the same star
 * budget spread over more arms fills more azimuth uniformly and measures lower at any fixed bin
 * count.
 *
 * These are **measured**, 12 seeds × 12 galaxies per arm count, on the shipped population. The
 * harness is `src/render/arm-measure.test.ts`, opt-in via `UGB_MEASURE=1`; rerun it after any
 * disc-law change. The table is indexed by arm count and falls back to the two-arm value.
 *
 * Last measured after the sweep fix (75 / 34 / 35 galaxies): m=2 mean 0.4116, m=3 0.4060,
 * m=4 0.3889, all with p10 above 0.369. The values below are those means rounded.
 *
 * The three numbers are close together on purpose. Before the arm profile was tied to the arm
 * *spacing* (see `armStrength`), a four-armed galaxy measured 0.11 and a three-armed one 0.02 — a
 * perfectly readable galaxy that the HUD called unresolvable. With one lobe per arm at half the
 * spacing, all three counts measure the same field strength, so this calibrates *strength* rather
 * than fudging a shape.
 */
const ARM_CONTRAST_FULL_BY_ARMS: Readonly<Record<number, number>> = Object.freeze({
  2: 0.412,
  3: 0.406,
  4: 0.389,
});

function armContrastFull(armCount: number): number {
  return ARM_CONTRAST_FULL_BY_ARMS[armCount] ?? ARM_CONTRAST_FULL_BY_ARMS[2]!;
}

/** An arm band narrower than this many pixels cannot be read; wider than the second is full. */
const ARM_RESOLVED_MIN_PX = 5;
const ARM_RESOLVED_FULL_PX = 18;

/**
 * Legibility is measured from the **galactic centre**, not the home star: home sits at 0.55 R, so
 * using its distance would declare the camera "inside the disc" while it is already well outside
 * it (and vice versa on the far side).
 *
 * - Below `DISC_OUTSIDE_START` the camera is at or inside the edge: the "galaxy" is an all-sky
 *   band, i.e. a texture, and must not count.
 * - Above `DISC_OUTSIDE_FULL` the disc is clearly a compact object.
 * - `DISC_OVERFILL_START/END` cap the other end: at 1.02 R the disc's angular radius is ~78° and
 *   a wall of stars is not a spiral either, so the score only reaches 1 once the edge is inside
 *   roughly a frame.
 */
const DISC_OUTSIDE_START = 1.02;
const DISC_OUTSIDE_FULL = 1.5;
const DISC_OVERFILL_START = 0.55;
const DISC_OVERFILL_END = 0.95;

export interface GalaxyLegibility {
  /** 0 at the orrery, 1 once the galaxy is framed and its arms resolve. Drives every pipeline. */
  readonly lod: number;
  /** The observable arm contrast: legibility with the measured population modulation applied. */
  readonly contrast: number;
  /** 1 when the eye is outside the disc and it is not overfilling the frame. */
  readonly fit: number;
  /** 1 when an arm is at least a few pixels wide. */
  readonly resolved: number;
  /** 1 when the disc is inclined enough that two arms are two arms. */
  readonly inclination: number;
  /** The population's measured m=2 modulation, normalised to 0..1. */
  readonly modulation: number;
}

export interface GalaxyFrame {
  readonly instances: Float32Array;
  readonly count: number;
  readonly lod: number;
  readonly contrast: number;
  /**
   * How much of the frame the galaxy owns, ignoring which way the disc is turned: `fit × resolved`.
   *
   * `lod` folds in `inclination`, which is right for the arms - an edge-on disc has no arms to
   * read - but wrong for *identity*. The tilted disc makes a straight zoom-out from the default
   * view edge-on, and `lod` then sits at ~0.02 while the whole galaxy fills the frame. The HUD's
   * scene row has to say "one galaxy" there without claiming the arms resolved, so it reads this
   * instead of `lod`.
   */
  readonly identity: number;
  /** Per-seed apparent-area exposure factor (`1.0` at `lod === 0` so Layer 2 is untouched). */
  readonly exposure: number;
  /**
   * The additive gain for this frame's `resolve`, derived so each star emits the same flux while
   * its footprint and profile blend from the boot sprite to the resolved one.
   */
  readonly gain: number;
  /**
   * How resolved the field is, 0 at the orrery and 1 in any galaxy view. Distinct from `lod`: this
   * one never falls when the camera enters the disc. It is what the sprite, the profile blend and
   * the gain key on. See `galaxyResolve`.
   */
  readonly resolve: number;
  /** The same reverse-Z projection the orrery uses, so the two passes share one camera. */
  readonly viewProjection: Float32Array;
  readonly cameraRight: Vec3;
  readonly cameraUp: Vec3;
}

/**
 * The static, measured arm modulation: the Fourier amplitude of the disc's azimuthal density at
 * the galaxy's **own** arm count, around the galactic centre. This is read off the actual
 * population, not a constant, so a seed whose arms are weak says so; it is computed once per
 * galaxy.
 */
const modulationCache = new WeakMap<Galaxy, number>();

export function armModulation(galaxy: Galaxy): number {
  const cached = modulationCache.get(galaxy);
  if (cached !== undefined) return cached;

  // The spiral winds with radius, so one DFT over the whole annulus would cancel its own arms.
  // Measure per radial slice and average, weighted by how many stars each slice holds.
  //
  // The harmonic is the galaxy's own arm count. Measuring m=2 on a four-armed field reports the
  // beat between the two pairs, which is near zero for a good galaxy — the failure the ticket
  // names ("the reported contrast and the trigger both go false").
  const m = Math.max(2, Math.round(galaxy.shape.armCount));
  const bins = 20;
  const inner = 0.2 * galaxy.radius;
  const outer = 1.0 * galaxy.radius;
  const cosine = new Float64Array(bins);
  const sine = new Float64Array(bins);
  const counts = new Float64Array(bins);

  for (const star of galaxy.stars) {
    // The local field is a small sphere around home, not the disc; including it would put one
    // hot cell in the middle of the annulus and measure nothing useful.
    if (Math.hypot(star.x, star.y, star.z) < LOCAL_RADIUS_M * 1.5) continue;

    // The disc's own frame: radius and azimuth are defined in the plane, which the layer-3
    // orientation has inclined away from world `x`/`z`.
    const relative = toDiscFrame(galaxy, star);
    const radius = Math.hypot(relative.x, relative.y, relative.z);
    if (radius < inner || radius > outer) continue;

    const bin = Math.min(bins - 1, Math.floor(((radius - inner) / (outer - inner)) * bins));
    const azimuth = Math.atan2(relative.z, relative.x);
    cosine[bin]! += Math.cos(m * azimuth);
    sine[bin]! += Math.sin(m * azimuth);
    counts[bin]! += 1;
  }

  let weighted = 0;
  let total = 0;
  for (let bin = 0; bin < bins; bin += 1) {
    const n = counts[bin]!;
    if (n === 0) continue;
    weighted += (Math.hypot(cosine[bin]!, sine[bin]!) / n) * n;
    total += n;
  }

  const value = total > 0 ? weighted / total : 0;
  modulationCache.set(galaxy, value);
  return value;
}

/**
 * Where the crossfade is, and why. Pure and GPU-free, so the trigger can be tested without a
 * frame: the two failure modes (a system-first ramp and a pop) are both test failures here.
 */
export function galaxyLegibility(
  galaxy: Galaxy,
  camera: Camera,
  viewportHeightPx: number,
  discNormal: Vec3 = GALACTIC_PLANE_NORMAL,
): GalaxyLegibility {
  const basis = cameraBasis(camera.yaw, camera.pitch);
  const focalPx = viewportHeightPx / (2 * Math.tan(FOV_Y_RAD / 2));

  // Face-on is legible; edge-on collapses the arms into a line and must not count. Measured
  // against the disc's own axis: after the galactic plane is inclined, world `+y` is no longer
  // the disc's normal and `forward.y` would score an identical view differently.
  const facing = Math.abs(
    basis.forward.x * discNormal.x +
      basis.forward.y * discNormal.y +
      basis.forward.z * discNormal.z,
  );
  const inclination = smoothstep(0.1, 0.3, facing);

  // Distance from the eye to the **disc centre**, in doubles: the home star is not the centre.
  const toCentre = {
    x: galaxy.centre.x - camera.x,
    y: galaxy.centre.y - camera.y,
    z: galaxy.centre.z - camera.z,
  };
  const centreDistance = Math.hypot(toCentre.x, toCentre.y, toCentre.z);
  const radius = galaxy.radius;

  // The disc has to be outside the eye (a compact object in front) and not so close that it
  // overfills the frame into a wall of stars. Both edges are multiples of **this** galaxy's
  // radius: a small galaxy becomes a compact object much sooner than a large one, and one
  // threshold for the population would call a 0.5e20 galaxy a wall while a 9e20 one is still a
  // speck.
  const outside = smoothstep(
    DISC_OUTSIDE_START * radius,
    DISC_OUTSIDE_FULL * radius,
    centreDistance,
  );
  const angularRadius = centreDistance > 0 ? radius / centreDistance : Number.POSITIVE_INFINITY;
  const notOverfilled = 1 - smoothstep(DISC_OVERFILL_START, DISC_OVERFILL_END, angularRadius);
  const fit = outside * notOverfilled;

  // An arm's linear width is roughly half the radius it sits at; below a few pixels the
  // modulation survives in the population but not in the image.
  const armBandPx =
    centreDistance > 0 ? 0.5 * (radius / centreDistance) * focalPx : Number.POSITIVE_INFINITY;
  const resolved = smoothstep(ARM_RESOLVED_MIN_PX, ARM_RESOLVED_FULL_PX, armBandPx);

  const modulation = clamp01(armModulation(galaxy) / armContrastFull(galaxy.shape.armCount));
  const lod = clamp01(fit * resolved * inclination);
  const contrast = clamp01(lod * modulation);

  return { lod, contrast, fit, resolved, inclination, modulation };
}

export function galaxyLod(galaxy: Galaxy, camera: Camera, viewportHeightPx: number): number {
  return galaxyLegibility(galaxy, camera, viewportHeightPx).lod;
}

/**
 * Pack the tier's stars into `out` as camera-relative impostors.
 *
 * The whole population is recomputed from its double positions each time the camera moves, for
 * two reasons: the local field needs real parallax (an f32 bake cannot hold AU-scale motion at
 * 10²¹ m), and one camera-relative path is simpler and more precise than a second, baked buffer.
 * The tier is a prefix of the generation stream, so a quality drop only cuts the tail.
 */
export function writeGalaxyFrame(
  out: Float32Array,
  galaxy: Galaxy,
  tier: GalaxyTier,
  camera: Camera,
  scaleM: number,
  viewportHeightPx: number,
  aspect: number,
  legibility: GalaxyLegibility = galaxyLegibility(galaxy, camera, viewportHeightPx),
): GalaxyFrame {
  const isV2 = galaxy.version === 2;
  const tierTable = isV2 ? V2_GALAXY_TIER_STARS : GALAXY_TIER_STARS;
  const counts = tierTable[tier];
  const focalPx = viewportHeightPx / (2 * Math.tan(FOV_Y_RAD / 2));
  const basis = cameraBasis(camera.yaw, camera.pitch);
  const viewProjection = multiply(reverseZProjection(aspect, NEAR_UNITS), viewFromBasis(basis));

  // How resolved the sprite is. `lod` says whether the galaxy reads as a spiral *object* and is 0
  // both at the orrery and inside the disc; this says whether the camera has left the system, and
  // is 1 everywhere the galaxy is the subject. Everything about drawing a *star* keys on this, so
  // flying into the disc resolves the field instead of reverting it to the boot dust band. See
  // `galaxyResolve` for why the threshold has seven decades of margin.
  const cameraToHomeM = Math.hypot(camera.x, camera.y, camera.z);
  const resolve = isV2 ? 1 : galaxyResolve(galaxy.radius, cameraToHomeM);

  // The faint population fills in behind the bright arm tracers as the field resolves. The
  // threshold moves smoothly with `resolve`, so there is no brightness class that appears at once —
  // and its window closes to zero at full resolution, or the dimmest third of the disc would stay
  // suppressed in the finished galaxy and the field would read as stipple.
  //
  // `0.06` is calibrated against the population, not picked: disc brightness is
  // `0.10 + 0.90·u³`, so the *median* disc star is ≈0.21. At 0.34 (gate iteration 1's value) more
  // than half the in-frame boot stars were withheld — and since only ≈750 of 40 000 disc
  // impostors fall in the orrery's 50°×80° FOV, that withheld majority was the whole band. With
  // the threshold down at 0.06 the plane's faint stripe is drawn instead of culled.
  const threshold = 0.06 * (1 - resolve);
  // No floor: the window has to close to exactly zero at resolve 1, or the dimmest stars stay
  // partly suppressed in the finished galaxy. With a `max(0.02, …)` floor a nucleus star at 0.004
  // brightness (dim bulge times the nucleus gradient) sat inside a 0.02-wide window and never
  // reached full reveal — 1650 of 40 000 disc stars were held back at full legibility.
  const revealWidth = 0.24 * (1 - resolve);

  // How many pixels the whole local field spans around home. Its stars all project inside this
  // radius, so once it is a couple of pixels they are one saturated dot on top of the star.
  const localFieldPx = (LOCAL_RADIUS_M * focalPx) / Math.max(cameraToHomeM, 1e-9);
  const localConvergence = smoothstep(
    LOCAL_CONVERGENCE_MIN_PX,
    LOCAL_CONVERGENCE_FULL_PX,
    localFieldPx,
  );

  let write = 0;
  const invScaleM = 1 / scaleM;
  const invFocalPx = 1 / focalPx;
  const heightScale = viewportHeightPx / 1080;
  const camX = camera.x;
  const camY = camera.y;
  const camZ = camera.z;
  const fwdX = basis.forward.x;
  const fwdY = basis.forward.y;
  const fwdZ = basis.forward.z;

  // Home is the frame origin, so its camera-relative position is the negated camera. Hoisted:
  // every star measures its angular separation from this one point.
  const homeRelX = -camX * invScaleM;
  const homeRelY = -camY * invScaleM;
  const homeRelZ = -camZ * invScaleM;
  const homeDistance = Math.sqrt(homeRelX * homeRelX + homeRelY * homeRelY + homeRelZ * homeRelZ);
  // The gap only exists once the fields share a frame; at resolve 0 the galaxy is a band behind
  // the orrery and carving a hole in it would be a change to Layer 2's frame for no reason. It
  // follows `resolve` rather than `lod` so the home star stays findable in the deep field, where
  // `lod` has fallen but the field is at its most resolved.
  const homeGapPx = HOME_GAP_PX * resolve;
  const doHomeGap = !isV2 && homeGapPx > 0 && homeDistance > 0;
  const homeGapInnerPx = homeGapPx * HOME_GAP_INNER;
  const invHomeGapSpan = homeGapPx > homeGapInnerPx ? 1 / (homeGapPx - homeGapInnerPx) : 0;
  const homeGapScale = focalPx / Math.max(homeDistance, 1e-12);

  // Balance apparent surface brightness across galaxies whose centres sit at slightly different
  // distances from the camera. The reference framing distance is `2.6 R` **of this galaxy**, so a
  // large and a small galaxy are both compared against the distance that frames them; using the
  // old global radius would drive a small galaxy's exposure to its ceiling and a large one's to
  // its floor for no visual reason. Blended in by `legibility.lod` so Layer 2 / boot-frame
  // `exposure` stays exactly 1.0.
  const cdx = galaxy.centre.x - camX;
  const cdy = galaxy.centre.y - camY;
  const cdz = galaxy.centre.z - camZ;
  const centreDistance = Math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz);
  const distRatio = centreDistance / (2.6 * galaxy.radius);
  const rawExposure = Math.min(1.55, Math.max(0.80, Math.pow(Math.max(distRatio, 0.35), -0.40)));
  // Exposure stays on `lod`, deliberately. It normalises apparent surface brightness *between
  // galaxies at the framing distance*, which only means something while the disc is being compared
  // as a whole object. Inside the disc the ratio collapses toward zero and the formula would
  // over-brighten every star by 50% for no viewer-legible reason, so `lod`'s 0 there (exposure 1)
  // is the correct answer and this is the one term that must not follow `resolve`.
  const exposure = 1 + (rawExposure - 1) * legibility.lod;
  const sizeBias = isV2 ? 0 : 0.15 * resolve;
  const outsideBlend = isV2 ? smoothstep(0.95 * galaxy.radius, 2.2 * galaxy.radius, centreDistance) * resolve : 0;
  const apparentDiscFrac = (2 * galaxy.radius * focalPx) / Math.max(centreDistance * viewportHeightPx, 1e-9);
  const compactSizeScale = Math.max(0.50, Math.min(0.92, 0.40 + apparentDiscFrac * 0.62));
  const v2SizeScale = 1 + (compactSizeScale - 1) * outsideBlend;
  const v2MacroDamp = 1 - 0.52 * outsideBlend;

  // At resolve 0 (boot/orrery view), the disc forms the faint sky dust band behind the isotropic
  // local field. Compensate for the denser 55k disc and wider impostor PSF there so the dust band
  // keeps its anisotropy behind the orrery (axisRatio >= 2.2), blending cleanly to 1.0 as the
  // field resolves. Following `resolve` keeps the compensation tied to the wide sprite it exists
  // for: once the sprite is tight the extra dimming would be unmotivated.
  const discBootLift = 1 - 0.12 * (1 - resolve);

  const minPx = isV2 ? 0.72 : galaxyFootprintMinPx(resolve);
  const spanPx = isV2 ? 2.35 - 0.72 : galaxyFootprintMaxPx(resolve) - minPx;
  const invRevealWidth = revealWidth > 0 ? 1 / revealWidth : 0;
  const stars = galaxy.stars;
  const starLen = stars.length;
  const maxInstances = Math.floor(out.length / GALAXY_INSTANCE_FLOATS);

  const packRange = (
    start: number,
    end: number,
    fieldReveal: number,
    emissionScale: number,
    checkMax: boolean,
    applyCatalogLod: boolean = false,
  ): void => {
    const limit = end < starLen ? end : starLen;
    for (let index = start; index < limit; index += 1) {
      if (checkMax && write >= maxInstances) break;
      const star = stars[index]!;
      if (star.home) continue;

      const x = (star.x - camX) * invScaleM;
      const y = (star.y - camY) * invScaleM;
      const z = (star.z - camZ) * invScaleM;
      const distance = Math.sqrt(x * x + y * y + z * z);

      let adjustedSize = (star.size - 0.55) / 1.1;
      if (adjustedSize < 0) adjustedSize = 0;
      else if (adjustedSize > 1) adjustedSize = 1;
      adjustedSize += sizeBias;
      if (adjustedSize > 1) adjustedSize = 1;
      if (applyCatalogLod && !star.catalogBulk && star.landmark && outsideBlend > 0) {
        adjustedSize *= 1 - 0.65 * outsideBlend;
      }

      const footprintPx = (minPx + spanPx * adjustedSize) * heightScale * v2SizeScale;
      const rad = footprintPx * distance * invFocalPx;
      const radius = rad > 1e-12 ? rad : 1e-12;

      let reveal = fieldReveal;
      if (invRevealWidth > 0) {
        let rt = (star.brightness - threshold) * invRevealWidth;
        if (rt < 0) rt = 0;
        else if (rt > 1) rt = 1;
        reveal *= rt * rt * (3 - 2 * rt);
      } else if (star.brightness <= threshold) {
        reveal = 0;
      }

      if (doHomeGap) {
        const sx = homeRelX - x;
        const sy = homeRelY - y;
        const sz = homeRelZ - z;
        const along = sx * fwdX + sy * fwdY + sz * fwdZ;
        const px = sx - along * fwdX;
        const py = sy - along * fwdY;
        const pz = sz - along * fwdZ;
        const gapPx = Math.sqrt(px * px + py * py + pz * pz) * homeGapScale;
        if (gapPx <= homeGapInnerPx) {
          reveal = 0;
        } else if (gapPx < homeGapPx) {
          const gt = (gapPx - homeGapInnerPx) * invHomeGapSpan;
          reveal *= gt * gt * (3 - 2 * gt);
        }
      }

      let bright = star.brightness;
      if (bright < 0) bright = 0;
      else if (bright > 1) bright = 1;
      let starEmissionScale = emissionScale;

      if (applyCatalogLod && star.catalogBulk) {
        const starDistLy = (distance * scaleM) / LY_M;
        const lum = Math.pow(bright, 2.4);
        const visHorizonLy = star.landmark ? 2400 + lum * 7600 : 650 + lum * 2600;
        const catFade = 1 - smoothstep(visHorizonLy * 0.40, visHorizonLy, starDistLy);
        const macroFade = star.landmark
          ? 1 - smoothstep(2800 * LY_M, 13000 * LY_M, cameraToHomeM)
          : 1 - smoothstep(900 * LY_M, 6500 * LY_M, cameraToHomeM);
        const localNearOverride = 1 - smoothstep(350, 1400, starDistLy);
        reveal *= catFade * Math.max(macroFade, localNearOverride);
        if (reveal <= 0.002) continue;
        bright = Math.pow(bright, 1.45) * (star.landmark ? 0.95 : 0.78);
      } else if (applyCatalogLod && !star.catalogBulk && star.landmark && outsideBlend > 0) {
        starEmissionScale *= 1 - 0.82 * outsideBlend;
      }

      const amplitude = bright * starEmissionScale;
      const base = write * GALAXY_INSTANCE_FLOATS;
      out[base + 0] = x;
      out[base + 1] = y;
      out[base + 2] = z;
      out[base + 3] = radius;
      out[base + 4] = star.color[0] * amplitude;
      out[base + 5] = star.color[1] * amplitude;
      out[base + 6] = star.color[2] * amplitude;
      out[base + 7] = reveal;
      write += 1;
    }
  };

  // Home is index 0; each field is a prefix of its own stream. The **layout** is the tier the
  // galaxy object was generated at, not the tier being drawn: the watchdog may ask for fewer
  // stars than were generated, so the disc block always starts after the generated local block.
  const layout = tierTable[galaxy.tier];
  const localEnd = 1 + Math.min(counts.local, layout.local);
  const discStart = 1 + layout.local;
  const discEnd = discStart + Math.min(counts.disc, layout.disc);
  if (!hasSuppressedSyntheticLocal(galaxy)) {
    packRange(1, localEnd, localConvergence, v2MacroDamp, false);
  }
  packRange(discStart, discEnd, 1, discBootLift * v2MacroDamp, false);
  const extraStart = 1 + layout.local + layout.disc;
  packRange(extraStart, starLen, 1, discBootLift * v2MacroDamp, true, isV2);

  // Smoothly hand off the v2 home star from `fs_star` (which fades out over 22..50 ly)
  // to the galaxy impostor pass across 20..45 ly so zooming past 50 ly never pops it out.
  const homeStar = stars[0];
  if (isV2 && homeStar?.home && cameraToHomeM >= 20 * LY_M && write < maxInstances) {
    const hx = (homeStar.x - camX) * invScaleM;
    const hy = (homeStar.y - camY) * invScaleM;
    const hz = (homeStar.z - camZ) * invScaleM;
    const hDist = Math.sqrt(hx * hx + hy * hy + hz * hz);
    let hSize = (homeStar.size - 0.55) / 1.1;
    if (hSize < 0) hSize = 0;
    else if (hSize > 1) hSize = 1;
    const hFootprintPx = (minPx + spanPx * hSize) * heightScale * v2SizeScale;
    const hRadius = Math.max(1e-12, hFootprintPx * hDist * invFocalPx);
    const homeReveal = smoothstep(20 * LY_M, 45 * LY_M, cameraToHomeM);
    const amp = Math.min(1, Math.max(0, homeStar.brightness)) * discBootLift * v2MacroDamp;
    const base = write * GALAXY_INSTANCE_FLOATS;
    out[base + 0] = hx;
    out[base + 1] = hy;
    out[base + 2] = hz;
    out[base + 3] = hRadius;
    out[base + 4] = homeStar.color[0] * amp;
    out[base + 5] = homeStar.color[1] * amp;
    out[base + 6] = homeStar.color[2] * amp;
    out[base + 7] = homeReveal;
    write += 1;
  }

  return {
    instances: out,
    count: write,
    lod: legibility.lod,
    contrast: legibility.contrast,
    identity: legibility.fit * legibility.resolved,
    exposure,
    gain: galaxyGain(resolve),
    resolve,
    viewProjection,
    cameraRight: basis.right,
    cameraUp: basis.up,
  };
}

/**
 * What the field actually drew, for evidence.
 *
 * Not a second source of truth: `drawn` is the count that was uploaded and `perGalaxy` is the
 * selection that produced it, so a capture can state the field's numbers without re-deriving them.
 */
export interface FieldReport {
  /** Instances uploaded to the GPU. */
  readonly drawn: number;
  readonly galaxies: number;
  readonly points: number;
  readonly smudges: number;
  readonly samples: number;
  readonly candidates: number;
  readonly entries: readonly {
    readonly key: string;
    readonly apparentDiameterPx: number;
    readonly tier: 'point' | 'smudge';
    readonly samples: number;
    readonly transmission: number;
    readonly distanceM: number;
  }[];
}

/**
 * One hover target, in device pixels. Derived from the **packed instances**, never from the selection.
 *
 * `address` is read off an instance that was actually written to the buffer, so the popup cannot name
 * a galaxy whose light is not the one under the pointer. That invariant is the whole reason the field
 * carries an address per instance (council §8.4; ADR-0011).
 */
export interface FieldHit {
  readonly address: Address;
  readonly screenX: number;
  readonly screenY: number;
  readonly radiusPx: number;
  /**
   * Whether this hit may be named on hover.
   *
   * Only a **smudge** is interactive: ADR-0022 makes the point tier deliberately indistinguishable
   * from a star, and naming a point would answer the ambiguity the tier exists to create. The test is
   * "more than one sample survived the frustum", which is exactly "it is drawn as a patch, not a
   * point" — a smudge reduced to one sample on screen is a point, and behaves like one.
   */
  readonly interactive: boolean;
}

export interface FieldFrame {
  readonly instances: Float32Array;
  readonly count: number;
  readonly hits: readonly FieldHit[];
  /** The same reverse-Z projection the home galaxy and the orrery use. */
  readonly viewProjection: Float32Array;
  readonly cameraRight: Vec3;
  readonly cameraUp: Vec3;
}

/** Hover targets smaller than this are hard to hit; the smudge as a whole is the target. */
export const FIELD_HOVER_MIN_PX = 6;

/**
 * Pack the field's lights into `out`, camera-relative, and return the hover targets they imply.
 *
 * The arithmetic is the home galaxy's packer's: subtract the camera in doubles, divide by the display
 * scale, and size each quad by the pixel footprint it should cover at its distance. Nothing new is
 * uploaded — the eight-float record is unchanged, so `galaxy.wgsl` and its pipeline are untouched.
 *
 * Instances behind the camera are dropped before upload: their quads would project through the eye and
 * cost fill for nothing, and a screen-space hover target behind the eye is meaningless.
 *
 * A hit is the **bounds of the sample centres** that survived, widened to `FIELD_HOVER_MIN_PX` so a
 * small target is still hittable. It is not the sprite radius and not a second projection of the
 * selection: the address is read off the instance that was packed, so a label can only ever name a
 * galaxy whose light was uploaded in this frame.
 */
export function writeFieldFrame(
  out: Float32Array,
  instances: readonly FieldInstance[],
  camera: Camera,
  scaleM: number,
  viewportWidthPx: number,
  viewportHeightPx: number,
): FieldFrame {
  const focalPx = fieldFocalPx(viewportHeightPx);
  const basis = cameraBasis(camera.yaw, camera.pitch);
  const tanHalf = Math.tan(FOV_Y_RAD / 2);
  const aspect = viewportWidthPx / Math.max(1, viewportHeightPx);
  const viewProjection = multiply(
    reverseZProjection(aspect, NEAR_UNITS),
    viewFromBasis(basis),
  );

  interface Box {
    readonly address: Address;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    /** How many instances of this galaxy reach the screen; more than one means a patch. */
    samples: number;
  }
  const boxes = new Map<string, Box>();
  let write = 0;

  for (const instance of instances) {
    const x = (instance.x - camera.x) / scaleM;
    const y = (instance.y - camera.y) / scaleM;
    const z = (instance.z - camera.z) / scaleM;
    const depth = x * basis.forward.x + y * basis.forward.y + z * basis.forward.z;
    if (!(depth > 0)) continue;

    const distance = Math.hypot(x, y, z);
    // A world-space radius that projects to the intended footprint. Never zero.
    const radius = Math.max((instance.footprintPx * distance) / focalPx, 1e-12);

    const base = write * GALAXY_INSTANCE_FLOATS;
    out[base + 0] = x;
    out[base + 1] = y;
    out[base + 2] = z;
    out[base + 3] = radius;
    // Amplitude folded into the colour exactly as the home galaxy's packer does, so brightness is
    // luminosity rather than a second, independent gain.
    out[base + 4] = instance.rgb[0] * instance.amplitude;
    out[base + 5] = instance.rgb[1] * instance.amplitude;
    out[base + 6] = instance.rgb[2] * instance.amplitude;
    out[base + 7] = instance.alpha;
    write += 1;

    // Screen-space target for hover. Same projection as `reverseZProjection` + `viewFromBasis`,
    // computed in doubles here so a root-distance centre does not lose its sub-pixel position.
    const right = x * basis.right.x + y * basis.right.y + z * basis.right.z;
    const up = x * basis.up.x + y * basis.up.y + z * basis.up.z;
    const ndcX = right / depth / (tanHalf * aspect);
    const ndcY = up / depth / tanHalf;
    const screenX = (ndcX + 1) * 0.5 * viewportWidthPx;
    const screenY = (1 - ndcY) * 0.5 * viewportHeightPx;

    const key = formatAddress(instance.address);
    const box = boxes.get(key);
    if (box) {
      box.minX = Math.min(box.minX, screenX);
      box.maxX = Math.max(box.maxX, screenX);
      box.minY = Math.min(box.minY, screenY);
      box.maxY = Math.max(box.maxY, screenY);
      box.samples += 1;
    } else {
      boxes.set(key, {
        address: instance.address,
        minX: screenX,
        maxX: screenX,
        minY: screenY,
        maxY: screenY,
        samples: 1,
      });
    }
  }

  const hits: FieldHit[] = [];
  for (const box of boxes.values()) {
    const width = box.maxX - box.minX;
    const height = box.maxY - box.minY;
    const radiusPx = Math.max(FIELD_HOVER_MIN_PX, Math.hypot(width, height) * 0.5);
    hits.push({
      address: box.address,
      screenX: (box.minX + box.maxX) * 0.5,
      screenY: (box.minY + box.maxY) * 0.5,
      radiusPx,
      interactive: box.samples > 1,
    });
  }

  return {
    instances: out,
    count: write,
    hits,
    viewProjection,
    cameraRight: basis.right,
    cameraUp: basis.up,
  };
}

/**
 * The frame-time watchdog's decision, as a pure function so the drop is testable without a GPU.
 * A sustained frame over 40 ms (25 fps) costs the rich tier; the count cut is cheap because the
 * tiers are prefixes. This is issue 04 D6's "drop a tier, do not stall into a TDR".
 */
export const WATCHDOG_FRAME_MS = 40;
export const WATCHDOG_SUSTAINED_FRAMES = 60;

export function nextQualityTier(
  tier: GalaxyTier,
  frameMsEma: number,
  sustainedFrames: number,
): GalaxyTier | null {
  if (!(frameMsEma > WATCHDOG_FRAME_MS) || sustainedFrames < WATCHDOG_SUSTAINED_FRAMES) return null;
  if (tier === 'rich') return 'medium';
  if (tier === 'medium') return 'low';
  return null;
}

/**
 * One double's quantum at a given magnitude. Used by the precision test: the crossfade has to
 * complete while a nearby star's separation is still thousands of these, or the galaxy pass
 * reintroduces the lock-to-centre the camera-relative path exists to prevent.
 */
export function f64Ulp(value: number): number {
  const magnitude = Math.abs(value);
  if (!(magnitude > 0) || !Number.isFinite(magnitude)) return 0;
  return 2 ** (Math.floor(Math.log2(magnitude)) - 52);
}

/** One float32's quantum at a given magnitude, for the upload side of the same bound. */
export function f32Ulp(value: number): number {
  const magnitude = Math.abs(value);
  if (!(magnitude > 0) || !Number.isFinite(magnitude)) return 0;
  return 2 ** (Math.floor(Math.log2(magnitude)) - 23);
}

export function galaxyTransitionWeights(
  distNorm: number,
  axialNorm: number,
  isElliptical: boolean,
): { readonly homeBodyOpacity: number; readonly bandIntensity: number } {
  const radialIn = 1 - smoothstep(0.58, 1.88, distNorm);
  const heightIn = 1 - smoothstep(0.10, 0.62, axialNorm);
  const interior = radialIn * heightIn;
  const homeBodyOpacity = 1.05 * (1 - smoothstep(0.16, 0.90, interior));
  const bandIntensity = smoothstep(0.02, 0.68, interior) * (isElliptical ? 0.4 : 1);
  return { homeBodyOpacity, bandIntensity };
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}