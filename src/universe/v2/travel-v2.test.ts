import { describe, expect, it } from 'vitest';
import { planTravel, rootPosition } from '../travel';
import {
  V2_HOME_GALAXY_ADDRESS,
  V2_SOL_ADDRESS,
  v2NodeAddress,
  v2ObjectAddress,
} from './index';

describe('v2 travel planning', () => {
  it('computes real root positions and recommends hyperspace between v2 galaxies', () => {
    const otherGalaxy = v2ObjectAddress(2, -1, 3, 0);
    expect(rootPosition('ugb-0', V2_HOME_GALAXY_ADDRESS)).toEqual({ x: 0, y: 0, z: 0 });
    expect(rootPosition('ugb-0', otherGalaxy)).not.toBeNull();

    const plan = planTravel('ugb-0', V2_HOME_GALAXY_ADDRESS, otherGalaxy);
    expect(plan.reason).toBeNull();
    expect(plan.method).toBe('hyperspace');
    expect(plan.distanceM).toBeGreaterThan(1e22);
    expect(plan.elapsedS).toBeGreaterThan(0);
  });

  it('recommends warp between nodes inside the same v2 galaxy', () => {
    const otherNode = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 2, 150);
    const plan = planTravel('ugb-0', V2_SOL_ADDRESS, otherNode);
    expect(plan.reason).toBeNull();
    expect(plan.method).toBe('warp');
    expect(plan.distanceM).toBeGreaterThan(1e18);
    expect(plan.elapsedS).toBeGreaterThan(0);
  });
});
