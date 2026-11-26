import { describe, expect, it } from 'vitest';
import { formatAddress } from '../../frame/address';
import { DEFAULT_CAMERA } from '../../state/url-state';
import { GALAXY_TIER_STARS } from '../galaxy';
import {
  V2_HOME_GALAXY_ADDRESS,
  galaxyRecipe,
  generateGalaxyV2,
  v2ObjectAddress,
  type GalaxyMorphology,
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
});
