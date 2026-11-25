/**
 * The field: which other galaxies are drawn, how big they look, what tier they get, and how much
 * the home disc hides them. Pure and GPU-free.
 *
 * ADR-0022 makes a neighbour a real addressed object at a real distance, not a texture. ADR-0015
 * makes it visible because it is **big and faint**, which is why this module never ranks by
 * brightness: a brightness ranking would select exactly the objects the tone ceiling suppresses, and
 * omit the large dim ones that carry the read (council §8.3).
 *
 * **It ranks by distance, not by apparent size** — and that is a correction found by testing the
 * first cut. Ranking by diameter selects the *largest* galaxies, which are all 8–35 px smudges, so the
 * point tier is empty; ADR-0022 needs the point tier to be the largest one. The nearest N by distance
 * holds both: a 95 kly galaxy at 2 Mpc is a 35 px smudge and a 5 kly one at 3 Mpc is a 2 px point, and
 * the **size spread is the magnitude sequence** the sky is supposed to read as. Apparent diameter then
 * chooses the tier, not membership.
 *
 * **Cost is why the split exists.** A full population is ~98 ms (`generateGalaxy`); a galaxy's shape
 * and radius are ~0.014 ms. This module never calls the generator, and neither does the sampler. A
 * field of twenty galaxies costs twenty shape draws, not twenty populations.
 *
 * The tier boundary is a *pixel* size, not a distance: a galaxy is a smudge when it is big enough on
 * screen to be one, at this viewport. That keeps the look honest at 4K (more galaxies cross the
 * boundary, and the count stays fixed) and means the same galaxy is a point at 1080p and a smudge on
 * a larger display — which is what resolution means.
 */

import { FOV_Y_RAD } from '../render/camera';
import type { Camera } from '../state/url-state';
import { formatAddress, type Address } from '../frame/address';
import {
  DISC_THICKNESS_FRACTION,
  GALACTIC_PLANE_NORMAL,
  galaxyFrame,
  galaxyRadiusM,
  galaxyShape,
  type GalaxyShape,
  type Vec3,
} from './disc';
import { galaxyPosition, type RootPosition } from './layout';

/** How many galaxies the field draws, before the hysteresis buffer. */
export const FIELD_RENDER_CAP = 20;
/**
 * Extra slots kept for galaxies already in the set. A galaxy that was drawn keeps its place while it
 * is within `CAP + HYSTERESIS` in the ranking, so a slow pan does not swap neighbours at the edge.
 * The extra two are the faintest in the set by construction and cost almost nothing to draw.
 */
export const FIELD_HYSTERESIS = 2;
/** Below this apparent diameter a galaxy is a point; at or above it, a smudge. Device pixels. */
export const FIELD_SMUDGE_MIN_PX = 8;
/** Smudge sample density, samples per apparent square pixel. Constant surface brightness follows. */
export const FIELD_SAMPLES_PER_PX2 = 0.6;
/** A smudge is never sampled more sparsely than this, or an 8 px one sparkles. */
export const FIELD_SAMPLE_MIN = 200;
/** Nor more densely, so a 4K giant cannot run away with the frame. */
export const FIELD_SAMPLE_MAX = 1200;
/**
 * How far out the candidate shells are walked, as a galaxy ordinal (`v1/±1..±N`).
 *
 * The layout puts galaxy `g` at `~2 Mpc · cbrt(|g|)`, so 128 reaches ~10 Mpc. It is a bound on the
 * selection walk, not on the universe: the render set is the top of a ranking, and a test asserts the
 * twentieth-ranked galaxy is well inside the shell so the walk is not truncating the answer.
 */
export const FIELD_CANDIDATE_ORDINAL = 128;
/**
 * Disc optical depth at a full-chord crossing, normalised by the home disc's radius.
 *
 * The geometry (below) is what makes the anisotropy: a ray into the plane crosses the disc for ~R,
 * a ray out of it crosses only the disc's thickness. The number is a **feel** constant tuned against
 * the band's measured silhouette, not a measurement; see `docs/notes/galaxy-field-cost-and-apparent-size.md`
 * for why a calibration pass, not an assertion, owns it.
 */
export const FIELD_TAU = 6;

/** The focal length in pixels for a viewport height. Same optics as the orrery and the galaxy. */
export function fieldFocalPx(viewportHeightPx: number): number {
  return viewportHeightPx / (2 * Math.tan(FOV_Y_RAD / 2));
}

export interface FieldGalaxy {
  readonly address: Address;
  /** Formatted address, the hysteresis key and the identity key. */
  readonly key: string;
  /** Position relative to the scene's home star, metres (root frame, rebased on the origin). */
  readonly position: RootPosition;
  readonly radiusM: number;
  readonly shape: GalaxyShape;
  /** Apparent diameter at this camera and viewport, device pixels. */
  readonly apparentDiameterPx: number;
  readonly tier: 'point' | 'smudge';
  /** One for the point tier; 200..1200 for a smudge. */
  readonly sampleCount: number;
  /** How much of this galaxy's light survives the home disc, 0..1. */
  readonly transmission: number;
  /** Distance from the camera to the galaxy's centre, metres. */
  readonly distanceM: number;
}

export interface FieldSelection {
  /** Ordered by distance, nearest first. */
  readonly galaxies: readonly FieldGalaxy[];
  /** How many candidate addresses were ranked (for the HUD/probe, and a truncation test). */
  readonly candidates: number;
}

/**
 * One packed light of the field, before it becomes an impostor.
 *
 * Position is **root frame, relative to the scene's home star**, metres — the same frame the home
 * galaxy's stars use once their `position` is added. The renderer subtracts the camera in doubles and
 * divides by the display scale; this record never holds a camera-relative value.
 *
 * `address` is the ADR-0011 invariant and is not optional: the hover hit target must read the same
 * packed array the GPU draws, or a smudge can name a galaxy that is not the one behind it.
 */
export interface FieldInstance {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** The impostor's intended screen footprint, device pixels at the current viewport. */
  readonly footprintPx: number;
  readonly rgb: readonly [number, number, number];
  /** Folded into `rgb` by the packer; carried separately so a test can sum the flux. */
  readonly amplitude: number;
  /** 0..1, the home disc's transmission. */
  readonly alpha: number;
  readonly address: Address;
}

const EMPTY: FieldSelection = Object.freeze({ galaxies: Object.freeze([]), candidates: 0 });

/**
 * The addresses the selection walk considers, in a deterministic order.
 *
 * Both signs exist because the layout keys each ordinal's jitter on the signed level: `v1/7` and
 * `v1/-7` sit on the same shell radius and are different galaxies.
 */
export function candidateAddresses(version: number, bound: number): Address[] {
  const addresses: Address[] = [];
  for (let ordinal = 1; ordinal <= bound; ordinal += 1) {
    addresses.push({ version, levels: [ordinal] });
    addresses.push({ version, levels: [-ordinal] });
  }
  return addresses;
}

/**
 * Transmittance through the home disc for a light behind it, 0..1.
 *
 * The home disc is modelled as a **finite cylinder**: radius `discRadiusM`, half-height
 * `3 · DISC_THICKNESS_FRACTION · discRadiusM`, axis `GALACTIC_PLANE_NORMAL`, centred on the galactic
 * centre. A ray from the camera to `target` is clipped to the cylinder; the chord it spends inside is
 * the path length through the disc.
 *
 * That is the anisotropy ADR-0022 asks for, and it is geometry, not a slider: into the plane the
 * chord approaches the disc's diameter; out of it the ray leaves through the thin side almost
 * immediately; a ray that grazes the silhouette crosses a short chord and is barely dimmed, which is
 * the hard edge a smooth `cos(latitude)` fade cannot produce.
 *
 * `target` is the offset from the camera to the far galaxy, so `t` runs 0..1 along the line of sight
 * and an occluder beyond the target is correctly not counted.
 */
export function fieldTransmission(
  camera: Vec3,
  target: Vec3,
  discCentre: Vec3,
  discRadiusM: number,
  tau: number = FIELD_TAU,
): number {
  if (!(discRadiusM > 0)) return 1;
  const halfHeight = 3 * DISC_THICKNESS_FRACTION * discRadiusM;

  // Everything in the disc's own axis frame: `n` is the plane normal, so the axial component is the
  // height above the plane and the remainder is the radial one.
  const n = GALACTIC_PLANE_NORMAL;
  const px = camera.x - discCentre.x;
  const py = camera.y - discCentre.y;
  const pz = camera.z - discCentre.z;
  const pn = px * n.x + py * n.y + pz * n.z;
  const pr = { x: px - pn * n.x, y: py - pn * n.y, z: pz - pn * n.z };

  const dn = target.x * n.x + target.y * n.y + target.z * n.z;
  const dr = {
    x: target.x - dn * n.x,
    y: target.y - dn * n.y,
    z: target.z - dn * n.z,
  };

  // Clip the segment t ∈ [0, 1] to the cylinder's radial wall.
  let t0 = 0;
  let t1 = 1;
  const a = dr.x * dr.x + dr.y * dr.y + dr.z * dr.z;
  const b = pr.x * dr.x + pr.y * dr.y + pr.z * dr.z;
  const c = pr.x * pr.x + pr.y * pr.y + pr.z * pr.z - discRadiusM * discRadiusM;

  if (a < 1e-30) {
    // Parallel to the axis: inside the wall or not at all, no radial exit.
    if (c > 0) return 1;
  } else {
    const discriminant = b * b - a * c;
    if (discriminant <= 0) return 1;
    const root = Math.sqrt(discriminant);
    const enter = (-b - root) / a;
    const exit = (-b + root) / a;
    t0 = Math.max(t0, enter);
    t1 = Math.min(t1, exit);
  }

  // Clip to the disc's thickness.
  if (Math.abs(dn) < 1e-30) {
    if (Math.abs(pn) > halfHeight) return 1;
  } else {
    const first = (-halfHeight - pn) / dn;
    const second = (halfHeight - pn) / dn;
    t0 = Math.max(t0, Math.min(first, second));
    t1 = Math.min(t1, Math.max(first, second));
  }

  if (!(t1 > t0)) return 1;

  const length = Math.hypot(target.x, target.y, target.z);
  const chord = (t1 - t0) * length;
  return Math.exp(-tau * (chord / discRadiusM));
}

/** Sample count for a smudge of `diameterPx`, per apparent area, floored and capped. */
export function fieldSampleCount(diameterPx: number): number {
  const area = Math.PI * (diameterPx / 2) ** 2;
  const raw = Math.round(FIELD_SAMPLES_PER_PX2 * area);
  return Math.min(FIELD_SAMPLE_MAX, Math.max(FIELD_SAMPLE_MIN, raw));
}

/**
 * What the field actually drew, for evidence.
 *
 * Not a second source of truth: `drawn` is the count that was uploaded and the rest is the selection
 * that produced it, so a capture can state the field's numbers without re-deriving them.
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

/** Summarise a selection and how many instances it uploaded. Pure, so the renderer holds no maths. */
export function summarizeField(selection: FieldSelection, drawn: number): FieldReport {
  let points = 0;
  let samples = 0;
  for (const galaxy of selection.galaxies) {
    if (galaxy.tier === 'point') points += 1;
    samples += galaxy.sampleCount;
  }
  return {
    drawn,
    galaxies: selection.galaxies.length,
    points,
    smudges: selection.galaxies.length - points,
    samples,
    candidates: selection.candidates,
    entries: selection.galaxies.map((galaxy) => ({
      key: galaxy.key,
      apparentDiameterPx: galaxy.apparentDiameterPx,
      tier: galaxy.tier,
      samples: galaxy.sampleCount,
      transmission: galaxy.transmission,
      distanceM: galaxy.distanceM,
    })),
  };
}

interface Ranked {
  readonly address: Address;
  readonly key: string;
  readonly position: RootPosition;
  readonly radiusM: number;
  readonly distanceM: number;
}

/**
 * Pick the render set: the nearest galaxies, with hysteresis.
 *
 * `previous` is the formatted addresses of the last selection; a galaxy in it keeps its slot while it
 * ranks within `CAP + HYSTERESIS`. Membership is by distance, so the set is "what is around me"; the
 * apparent diameter then decides which of those are smudges and which are points (ADR-0022's
 * magnitude sequence). Because entrants are the farthest at the time, they arrive at a few pixels and
 * a pan adds them without a visible pop (council T5).
 */
export function selectField(
  seed: string,
  origin: Address,
  camera: Camera,
  viewportHeightPx: number,
  previous: ReadonlySet<string> = new Set<string>(),
): FieldSelection {
  const homePosition = galaxyPosition(seed, origin);
  if (!homePosition) return EMPTY;
  const home = galaxyFrame(seed, origin);
  const focalPx = fieldFocalPx(viewportHeightPx);

  // The camera is relative to the scene's home star; everything below is relative to the same point.
  const cameraRoot: Vec3 = {
    x: homePosition.x + camera.x,
    y: homePosition.y + camera.y,
    z: homePosition.z + camera.z,
  };
  const discCentre: Vec3 = {
    x: homePosition.x + home.centre.x,
    y: homePosition.y + home.centre.y,
    z: homePosition.z + home.centre.z,
  };

  const ranked: Ranked[] = [];
  // The galaxy the camera is inside is not a neighbour. At the root `origin` is `v1/0` and the walk
  // starts at `v1/1`, but from a star inside `v1/4` the walk reaches `v1/4` itself — which is the
  // scene's own disc, drawn a second time as a 2,500 px ghost. Exclude by key, not by luck of the
  // enumeration.
  const homeKey = formatAddress(origin);
  for (const address of candidateAddresses(origin.version, FIELD_CANDIDATE_ORDINAL)) {
    const key = formatAddress(address);
    if (key === homeKey) continue;
    const position = galaxyPosition(seed, address);
    if (!position) continue;
    const rel: RootPosition = {
      x: position.x - homePosition.x,
      y: position.y - homePosition.y,
      z: position.z - homePosition.z,
    };
    const distance = Math.hypot(rel.x - camera.x, rel.y - camera.y, rel.z - camera.z);
    if (!(distance > 0)) continue;
    const radiusM = galaxyRadiusM(seed, address);
    ranked.push({
      address,
      key,
      position: rel,
      radiusM,
      distanceM: distance,
    });
  }

  ranked.sort((left, right) => {
    if (right.distanceM !== left.distanceM) return left.distanceM - right.distanceM;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });

  // Hysteresis: everything already held inside the buffer keeps its slot; new galaxies fill the
  // remaining slots and may only enter from the first `FIELD_RENDER_CAP` ranks, so an entrant is
  // always a galaxy that would have been drawn anyway. The result is still ordered by distance.
  const pool = ranked.slice(0, FIELD_RENDER_CAP + FIELD_HYSTERESIS);
  const chosen: Ranked[] = [];
  for (const item of pool) {
    if (previous.has(item.key)) chosen.push(item);
  }
  for (const item of ranked.slice(0, FIELD_RENDER_CAP)) {
    if (chosen.length >= FIELD_RENDER_CAP) break;
    if (!previous.has(item.key)) chosen.push(item);
  }
  chosen.sort((left, right) => {
    if (right.distanceM !== left.distanceM) return left.distanceM - right.distanceM;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });

  const galaxies: FieldGalaxy[] = [];
  for (const item of chosen) {
    const frame = galaxyFrame(seed, item.address);
    const centreRel: RootPosition = {
      x: item.position.x + frame.centre.x,
      y: item.position.y + frame.centre.y,
      z: item.position.z + frame.centre.z,
    };
    const toCentre: Vec3 = {
      x: centreRel.x - camera.x,
      y: centreRel.y - camera.y,
      z: centreRel.z - camera.z,
    };
    const distance = Math.hypot(toCentre.x, toCentre.y, toCentre.z);
    const angularDiameter = distance > 0 ? 2 * Math.atan(item.radiusM / distance) : Math.PI;
    const apparentDiameterPx = angularDiameter * focalPx;
    const tier = apparentDiameterPx < FIELD_SMUDGE_MIN_PX ? 'point' : 'smudge';
    galaxies.push({
      address: item.address,
      key: item.key,
      position: item.position,
      radiusM: item.radiusM,
      shape: galaxyShape(seed, item.address),
      apparentDiameterPx,
      tier,
      sampleCount: tier === 'point' ? 1 : fieldSampleCount(apparentDiameterPx),
      transmission: fieldTransmission(cameraRoot, toCentre, discCentre, home.radius),
      distanceM: distance,
    });
  }

  return { galaxies, candidates: ranked.length };
}
