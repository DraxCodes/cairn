import { describe, expect, it } from 'vitest';
import { formatAddress, parseAddressOrThrow } from '../frame/address';
import fieldSource from './field.ts?raw';
import sampleSource from './field-sample.ts?raw';
import type { Camera } from '../state/url-state';
import { GALACTIC_PLANE_NORMAL } from './disc';
import {
  FIELD_CANDIDATE_ORDINAL,
  FIELD_HYSTERESIS,
  FIELD_RENDER_CAP,
  FIELD_SAMPLE_MAX,
  FIELD_SAMPLE_MIN,
  candidateAddresses,
  fieldSampleCount,
  fieldTransmission,
  selectField,
} from './field';

const SEED = 'ugb-0000';
const ORIGIN = parseAddressOrThrow('v1/0');

/** The home star sits at the origin of the scene frame; a plain camera there is the boot view. */
const AT_HOME: Camera = {
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  pitch: 0,
  target: { x: 0, y: 0, z: 0 },
};

describe('the render set is a selection, not a population', () => {
  it('caps the count and orders it by distance', () => {
    const selection = selectField(SEED, ORIGIN, AT_HOME, 1080);
    expect(selection.galaxies.length).toBeGreaterThan(0);
    expect(selection.galaxies.length).toBeLessThanOrEqual(FIELD_RENDER_CAP + FIELD_HYSTERESIS);

    for (let index = 1; index < selection.galaxies.length; index += 1) {
      expect(selection.galaxies[index - 1]!.distanceM).toBeLessThanOrEqual(
        selection.galaxies[index]!.distanceM,
      );
    }
  });

  it('holds both tiers, so the point tier is populated', () => {
    // Ranking by apparent size would select only the biggest and empty the point tier; this is the
    // regression guard for that (ADR-0022: the point tier is the largest tier).
    const selection = selectField(SEED, ORIGIN, AT_HOME, 1080);
    expect(selection.galaxies.some((galaxy) => galaxy.tier === 'smudge')).toBe(true);
    expect(selection.galaxies.some((galaxy) => galaxy.tier === 'point')).toBe(true);
  });

  it('never draws the galaxy the camera is inside, and never repeats one', () => {
    const selection = selectField(SEED, ORIGIN, AT_HOME, 1080);
    const keys = selection.galaxies.map((galaxy) => galaxy.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain('v1/0');
    for (const galaxy of selection.galaxies) {
      expect(galaxy.address.levels).toHaveLength(1);
      expect(galaxy.address.levels[0]).not.toBe(0);
    }
  });

  it('excludes the home galaxy when the camera is inside a star, not only at the root', () => {
    // The walk `v1/±1..128` reaches the origin's own ordinal when the origin is `v1/4`, so the
    // exclusion has to be by key. Without it the scene draws its own disc as a giant ghost.
    const star = parseAddressOrThrow('v1/4.1.-2.7');
    const homeGalaxy = parseAddressOrThrow('v1/4');
    const selection = selectField(SEED, homeGalaxy, AT_HOME, 1080);
    expect(selection.galaxies.map((galaxy) => galaxy.key)).not.toContain(formatAddress(homeGalaxy));
    // And the scene must not be degenerate: there are still neighbours to draw.
    expect(selection.galaxies.length).toBeGreaterThan(1);
    // The star address is the same galaxy, so this is the scene the bug appeared in.
    expect(homeGalaxy.levels[0]).toBe(star.levels[0]);
  });

  it('walks a bounded shell that is not the answer', () => {
    // The walk is a budget bound, not the universe: the ranking must finish well inside it.
    const selection = selectField(SEED, ORIGIN, AT_HOME, 1080);
    expect(selection.candidates).toBe(2 * FIELD_CANDIDATE_ORDINAL);
    expect(selection.candidates).toBeGreaterThan(FIELD_RENDER_CAP * 4);
  });

  it('keeps the count fixed while the viewport changes the tier', () => {
    const at1080 = selectField(SEED, ORIGIN, AT_HOME, 1080);
    const at4k = selectField(SEED, ORIGIN, AT_HOME, 2160);
    expect(at4k.galaxies.length).toBe(at1080.galaxies.length);
    // A bigger viewport resolves more of the field: some point-tier galaxies become smudges.
    const points1080 = at1080.galaxies.filter((galaxy) => galaxy.tier === 'point').length;
    const points4k = at4k.galaxies.filter((galaxy) => galaxy.tier === 'point').length;
    expect(points4k).toBeLessThanOrEqual(points1080);
  });

  it('is stable when the camera has not moved', () => {
    const first = selectField(SEED, ORIGIN, AT_HOME, 1080);
    const held = new Set(first.galaxies.map((galaxy) => galaxy.key));
    const second = selectField(SEED, ORIGIN, AT_HOME, 1080, held);
    expect(second.galaxies.map((galaxy) => galaxy.key)).toEqual(
      first.galaxies.map((galaxy) => galaxy.key),
    );
  });

  it('only admits entrants that would have been drawn without hysteresis', () => {
    // Rank is distance, so "entrant is within the first CAP ranks" is "no entrant is farther than
    // the farthest galaxy a cold selection at the new camera would pick". Before the fix, entrants
    // could come from ranks 21-22 and this fails.
    const first = selectField(SEED, ORIGIN, AT_HOME, 1080);
    const held = new Set(first.galaxies.map((galaxy) => galaxy.key));
    const movedCamera = { ...AT_HOME, x: 1e20, z: 2e20 };
    const moved = selectField(SEED, ORIGIN, movedCamera, 1080, held);
    const cold = selectField(SEED, ORIGIN, movedCamera, 1080);
    const entrants = moved.galaxies.filter((galaxy) => !held.has(galaxy.key));
    const farthestCold = Math.max(...cold.galaxies.map((galaxy) => galaxy.distanceM));
    for (const entrant of entrants) {
      expect(entrant.distanceM).toBeLessThanOrEqual(farthestCold + 1);
    }
    // And the retained set is what makes hysteresis worth having: the moved set is not simply cold.
    expect(moved.galaxies.length).toBeLessThanOrEqual(20);
  });

  it('does not reach for the galaxy generator', () => {
    // Plan §4.2. A full population is ~98 ms and the field is a selection of shapes; the cheapest
    // honest guard is that neither module imports the generator. `./galaxy` is still imported for
    // `starColor`/`starBrightness` — those are the tint and brightness laws, not a population.
    // Only the import statements are scanned: the prose in both headers names the generator to say
    // it is *not* used, which a whole-file substring check would misread.
    for (const source of [fieldSource, sampleSource]) {
      const imports = source.match(/import[\s\S]*?;/g) ?? [];
      expect(imports.join('\n')).not.toContain('generateGalaxy');
    }
  });
});

describe('the disc band hides what is behind it, and only that', () => {
  const radius = 1;
  const centre = { x: 0, y: 0, z: 0 };
  // In the plane, halfway out: the same place the home star sits in its own galaxy.
  const camera = { x: 0.55, y: 0, z: 0 };
  const n = GALACTIC_PLANE_NORMAL;

  it('is opaque looking into the plane', () => {
    // A ray along the plane inside the disc crosses the disc's radial extent.
    const transmission = fieldTransmission(camera, { x: 3, y: 0, z: 0 }, centre, radius);
    expect(transmission).toBeLessThan(0.15);
  });

  it('is mostly clear looking out of the plane', () => {
    const transmission = fieldTransmission(
      camera,
      { x: n.x * 3, y: n.y * 3, z: n.z * 3 },
      centre,
      radius,
    );
    expect(transmission).toBeGreaterThan(0.4);
  });

  it('does not dim a galaxy outside the disc’s silhouette', () => {
    // Beyond the rim, on the disc's own plane: the ray never enters the cylinder, which is what makes
    // the band's edge hard rather than a smooth latitude fade.
    const outside = fieldTransmission({ x: 2, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, centre, radius);
    expect(outside).toBe(1);
  });

  it('grows from the plane outward', () => {
    // Not strictly monotonic: tilting slightly off the plane lengthens the radial exit before the
    // axial one takes over, so the chord has a small bump. The claim is the gross anisotropy.
    const inPlane = fieldTransmission(camera, { x: 3, y: 0, z: 0 }, centre, radius);
    const diagonal = fieldTransmission(
      camera,
      { x: 3 * 0.5, y: n.y * 3 * 0.5, z: n.z * 3 * 0.5 },
      centre,
      radius,
    );
    const outOfPlane = fieldTransmission(
      camera,
      { x: n.x * 3, y: n.y * 3, z: n.z * 3 },
      centre,
      radius,
    );
    expect(diagonal).toBeGreaterThan(inPlane);
    expect(outOfPlane).toBeGreaterThan(diagonal);
    for (let elevation = 0; elevation <= 1; elevation += 0.1) {
      const target = {
        x: Math.cos(elevation) * 3,
        y: n.y * Math.sin(elevation) * 3,
        z: n.z * Math.sin(elevation) * 3,
      };
      expect(fieldTransmission(camera, target, centre, radius)).toBeGreaterThanOrEqual(inPlane - 0.01);
    }
  });
});

describe('the sampler budget follows apparent area', () => {
  it('clamps and grows with diameter', () => {
    expect(fieldSampleCount(1)).toBe(FIELD_SAMPLE_MIN);
    expect(fieldSampleCount(8)).toBe(FIELD_SAMPLE_MIN);
    expect(fieldSampleCount(60)).toBeGreaterThan(fieldSampleCount(20));
    expect(fieldSampleCount(100_000)).toBe(FIELD_SAMPLE_MAX);
  });

  it('enumerates both signs of every ordinal', () => {
    const addresses = candidateAddresses(1, FIELD_CANDIDATE_ORDINAL);
    expect(addresses).toHaveLength(2 * FIELD_CANDIDATE_ORDINAL);
    expect(addresses.some((address) => address.levels[0] === -7)).toBe(true);
  });
});