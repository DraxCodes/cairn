/**
 * The coarse sampler: what a neighbour galaxy looks like when it is a few dozen pixels across.
 *
 * It is **the frozen disc law at low resolution**, not a second appearance law. Every sample is
 * `sampleDiscStar` — the same function the 60k population uses — and every colour is `starColor`, the
 * same tint law the generator calls. That is deliberate: a smudge that did not come from the disc law
 * would drift from the galaxy it claims to be, and ADR-0011 would be satisfied by an address while the
 * picture disagreed.
 *
 * Nothing here calls `generateGalaxy`. A full population is ~98 ms; a galaxy's shape is ~0.014 ms.
 * The field is a selection of twenty shapes, sampled, never twenty populations.
 *
 * **Why the count is not "a few hundred always".** Sample count follows apparent area, so surface
 * brightness is constant as a galaxy grows and total flux is proportional to how big it looks ("big
 * and faint"). A constant per-sample amplitude then falls out: the number of samples and the area they
 * cover grow together. The floor keeps an 8 px smudge from sparkling; the cap keeps a 4K giant off
 * the frame budget.
 */

import { fnv1a32 } from '../lib/hash';
import { createRng } from '../lib/random';
import { formatAddress } from '../frame/address';
import { galaxyFrame, sampleDiscStar } from './disc';
import { starBrightness, starColor } from './galaxy';
import type { FieldGalaxy, FieldInstance } from './field';
import { GALAXY_STAR_MAX_PX, GALAXY_STAR_MIN_PX } from '../render/galaxy-scene';

/**
 * Flux of one smudge sample, before the tone curve.
 *
 * Start value; the balance between "big and faint" and "visible at all" is what the first capture
 * decides. It is a feel constant, not a measurement, and does not re-roll any content stream.
 */
export const FIELD_SURFACE_AMPLITUDE = 0.3;

/**
 * Flux of the single sprite that stands in for a point-tier galaxy.
 *
 * Constant, not surface-brightness-scaled: an unresolved object is a point source, and the point tier
 * is *deliberately indistinguishable from a star* (ADR-0022). Scaling with area would make a 7 px
 * galaxy 40× a 1 px one, which is a size cue no star has.
 */
export const FIELD_POINT_AMPLITUDE = 0.6;

/**
 * The brightness a point-tier galaxy is tinted and sized at: an ordinary mid-bright star.
 *
 * Named because it is the same number in three places (tint, radial fraction and footprint), and a
 * bare `0.6` three times in one call reads as three independent magic numbers.
 */
const POINT_TIER_BRIGHTNESS = 0.6;

/**
 * The sampler's own stream tag.
 *
 * This is **not** a content version. It keys the field's sample draws only, so it cannot re-roll a
 * galaxy's shape or population; changing it re-draws the field's samples and nothing else. It is
 * separate from `GALAXY_STREAM_VERSION` / `GALAXY_SHAPE_VERSION` on purpose, per
 * `docs/notes/galaxy-field-cost-and-apparent-size.md`.
 */
export const FIELD_SAMPLE_STREAM = 'field|v1';

export function fieldSampleKey(seed: string, address: FieldGalaxy['address']): string {
  return `${seed}|${formatAddress(address)}|${FIELD_SAMPLE_STREAM}`;
}

/** The resolved star's pixel footprint at the reference height, used for a smudge sample. */
function sampleFootprintPx(brightness: number, viewportHeightPx: number): number {
  const fraction = Math.min(1, Math.max(0, brightness));
  const px = GALAXY_STAR_MIN_PX + (GALAXY_STAR_MAX_PX - GALAXY_STAR_MIN_PX) * fraction;
  // The home packer scales a star's footprint by `height / 1080` so a 4K frame keeps the same
  // covered fraction rather than going sparse. A smudge is made of those same stars, so it must
  // scale with the same law or it would look sparser than the disc it claims to be.
  return px * (Math.max(1, viewportHeightPx) / 1080);
}

/**
 * Sample one visible galaxy.
 *
 * Positions come back in the root frame **relative to the scene's home star**, metres — the same frame
 * `FieldGalaxy.position` uses, so the packer has one subtraction to do and one scale to apply.
 *
 * `viewportHeightPx` only scales the sample footprints (the 1080p reference is the default); it never
 * changes how many samples a galaxy gets, because the count is the selection's promise, not a
 * rendering detail.
 */
export function sampleFieldGalaxy(
  seed: string,
  galaxy: FieldGalaxy,
  viewportHeightPx = 1080,
): readonly FieldInstance[] {
  const frame = galaxyFrame(seed, galaxy.address);
  const rng = createRng(fnv1a32(fieldSampleKey(seed, galaxy.address)));
  const alpha = Math.min(1, Math.max(0, galaxy.transmission));
  const instances: FieldInstance[] = [];

  // Point tier: one impostor at the galaxy's centre, star-sized, at star-brightness. The tier is the
  // data (one instance), not a shader branch.
  if (galaxy.tier === 'point') {
    const rgb = starColor(POINT_TIER_BRIGHTNESS, rng, 0, false, false, 0.5, galaxy.shape);
    instances.push({
      x: galaxy.position.x + frame.centre.x,
      y: galaxy.position.y + frame.centre.y,
      z: galaxy.position.z + frame.centre.z,
      // A point is an ordinary star, so it gets the ordinary star's footprint — not the galaxy's
      // diameter, which is already a live-viewport number and would double-count the 4K scale.
      footprintPx: sampleFootprintPx(POINT_TIER_BRIGHTNESS, viewportHeightPx),
      rgb,
      amplitude: FIELD_POINT_AMPLITUDE,
      alpha,
      address: galaxy.address,
    });
    return instances;
  }

  // Smudge tier: the disc law at low resolution. The draw order is the generator's — sample, then
  // brightness, then colour — so a sample is a star that *could* have been in the population.
  for (let index = 0; index < galaxy.sampleCount; index += 1) {
    const sample = sampleDiscStar(rng, frame);
    const brightness = starBrightness(rng);
    const radialFrac = frame.radius > 0 ? sample.fromCentre / frame.radius : 0;
    const rgb = starColor(
      brightness,
      rng,
      sample.armMix,
      sample.inBulge,
      sample.inHalo,
      radialFrac,
      galaxy.shape,
    );
    instances.push({
      x: galaxy.position.x + sample.x,
      y: galaxy.position.y + sample.y,
      z: galaxy.position.z + sample.z,
      footprintPx: sampleFootprintPx(brightness, viewportHeightPx),
      rgb,
      amplitude: FIELD_SURFACE_AMPLITUDE,
      alpha,
      address: galaxy.address,
    });
  }

  return instances;
}
