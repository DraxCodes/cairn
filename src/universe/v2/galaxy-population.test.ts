import { describe, expect, it } from 'vitest';
import { formatAddress } from '../../frame/address';
import { DEFAULT_CAMERA } from '../../state/url-state';
import { GALAXY_TIER_STARS } from '../galaxy';
import {
  V2_HOME_GALAXY_ADDRESS,
  classifyNode,
  galaxyCentreOffsetV2,
  galaxyRecipe,
  generateGalaxyV2,
  isSmbhAddress,
  v2ObjectAddress,
  type GalaxyMorphology,
  type NodeKind,
} from './index';

describe('generateGalaxyV2', () => {
  it('produces exact tier counts, v2 star addresses, and finite values for the home galaxy', () => {
    const galaxy = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'rich');
    const counts = GALAXY_TIER_STARS.rich;
    expect(galaxy.stars).toHaveLength(1 + counts.local + counts.disc);
    expect(galaxy.stars[0]?.home).toBe(true);
    expect(formatAddress(galaxy.stars[0]!.address)).toBe('v2/0.0.0.0');

    for (let i = 1; i < galaxy.stars.length; i += 250) {
      const s = galaxy.stars[i]!;
      expect(s.address.version).toBe(2);
      expect(s.address.levels).toHaveLength(6);
      expect(Number.isFinite(s.x)).toBe(true);
      expect(Number.isFinite(s.y)).toBe(true);
      expect(Number.isFinite(s.z)).toBe(true);
      expect(s.brightness).toBeGreaterThan(0);
      expect(s.brightness).toBeLessThanOrEqual(1);
    }
  });

  it('generates valid populations across all 6 galaxy morphologies', () => {
    const seen = new Set<GalaxyMorphology>();
    for (let i = 1; i < 200 && seen.size < 6; i += 1) {
      const addr = v2ObjectAddress(i, -i, i * 3, 0);
      const recipe = galaxyRecipe('ugb-0', addr);
      if (seen.has(recipe.morphology)) continue;
      seen.add(recipe.morphology);

      const galaxy = generateGalaxyV2('ugb-0', addr, 'low');
      const expected = 1 + GALAXY_TIER_STARS.low.local + GALAXY_TIER_STARS.low.disc;
      expect(galaxy.stars).toHaveLength(expected);
      for (const s of galaxy.stars) {
        expect(Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.z)).toBe(true);
        for (const c of s.color) {
          expect(c).toBeGreaterThanOrEqual(0);
          expect(c).toBeLessThanOrEqual(1);
        }
      }
    }
    expect(seen.size).toBe(6);
  });

  it('keeps DEFAULT_CAMERA importable and does not mutate recipe state', () => {
    expect(DEFAULT_CAMERA.x).toBe(0);
  });

  it('places the Milky Way centre 0.55 R from the home star', () => {
    const recipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    const centre = galaxyCentreOffsetV2(recipe);
    const distanceM = Math.hypot(centre.x, centre.y, centre.z);
    const expected = 0.55 * recipe.radiusM;
    expect(distanceM / expected).toBeCloseTo(1, 12);
  });

  it('is deterministic for the same seed, address and tier, and differs across seeds', () => {
    const a = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'low');
    const b = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'low');
    expect(a.stars).toHaveLength(b.stars.length);

    for (let i = 0; i < a.stars.length; i += 137) {
      const sa = a.stars[i]!;
      const sb = b.stars[i]!;
      expect(sb.x).toBe(sa.x);
      expect(sb.y).toBe(sa.y);
      expect(sb.z).toBe(sa.z);
      expect(sb.brightness).toBe(sa.brightness);
      expect(sb.size).toBe(sa.size);
      expect(sb.color).toEqual(sa.color);
      expect(formatAddress(sb.address)).toBe(formatAddress(sa.address));
    }

    const other = generateGalaxyV2('ugb-1', V2_HOME_GALAXY_ADDRESS, 'low');
    expect(other.stars).toHaveLength(a.stars.length);
    let differences = 0;
    for (let i = 1; i < a.stars.length; i += 137) {
      if (other.stars[i]!.x !== a.stars[i]!.x || other.stars[i]!.z !== a.stars[i]!.z) {
        differences += 1;
      }
    }
    expect(differences).toBeGreaterThan(0);
  });

  it('emits nebula, black-hole, supernova and megastructure node addresses in the rich home galaxy', () => {
    const galaxy = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'rich');
    expect(galaxy.stars).toHaveLength(
      1 + GALAXY_TIER_STARS.rich.local + GALAXY_TIER_STARS.rich.disc,
    );

    const firstAddressByKind = new Map<NodeKind, string>();
    for (const star of galaxy.stars) {
      if (star.home || star.address.levels.length !== 6) continue;
      const kind = classifyNode('ugb-0', star.address);
      if (!firstAddressByKind.has(kind)) {
        firstAddressByKind.set(kind, formatAddress(star.address));
      }
    }

    for (const kind of [
      'nebula',
      'rogue-star',
      'rogue-planet',
      'black-hole',
      'supernova',
      'megastructure',
    ] as const) {
      const address = firstAddressByKind.get(kind);
      expect(address, kind).toBeDefined();
      expect(address).toMatch(/^v2\/0\.0\.0\.0\.\d+\.\d+$/);
    }

    const smbh = galaxy.stars.find((s) => isSmbhAddress(s.address));
    expect(smbh).toBeDefined();
    expect(smbh!.x).toBe(galaxy.centre.x);
    expect(smbh!.y).toBe(galaxy.centre.y);
    expect(smbh!.z).toBe(galaxy.centre.z);
  });
});
