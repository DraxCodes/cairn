import { describe, expect, it } from 'vitest';
import { parseAddressOrThrow } from '../../frame/address';
import { planTravel, rootPosition, type TravelMethod } from '../travel';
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

  it('recommends impulse between two bodies of the same v2 system', () => {
    const from = parseAddressOrThrow('v2/0.0.0.0.0.0.1');
    const to = parseAddressOrThrow('v2/0.0.0.0.0.0.3');
    const plan = planTravel('ugb-0', from, to);
    expect(plan.reason).toBeNull();
    expect(plan.method).toBe('impulse');
    expect(plan.distanceM).not.toBeNull();
    expect(plan.elapsedS).not.toBeNull();
  });

  it('refuses the v2 root and cross-version pairs cleanly', () => {
    const root = parseAddressOrThrow('v2/');
    const galaxy = parseAddressOrThrow('v2/0.0.0.0');

    for (const plan of [
      planTravel('ugb-0', root, galaxy),
      planTravel('ugb-0', galaxy, root),
    ]) {
      expect(plan.reason).not.toBeNull();
      expect(plan.distanceM).toBeNull();
      expect(plan.elapsedS).toBeNull();
    }

    const crossVersion = planTravel('ugb-0', parseAddressOrThrow('v1/0'), galaxy);
    expect(crossVersion.reason).not.toBeNull();
    expect(crossVersion.reason).toMatch(/version/i);
    expect(crossVersion.distanceM).toBeNull();
    expect(crossVersion.elapsedS).toBeNull();
  });

  it('accepts every explicit method for an intergalactic v2 crossing', () => {
    const from = V2_HOME_GALAXY_ADDRESS;
    const to = v2ObjectAddress(2, -1, 3, 0);
    const methods: readonly TravelMethod[] = [
      'impulse',
      'warp',
      'transwarp',
      'hyperspace',
      'wormhole',
    ];

    for (const method of methods) {
      const plan = planTravel('ugb-0', from, to, method);
      expect(plan.reason).toBeNull();
      expect(plan.method).toBe(method);
      expect(plan.distanceM).not.toBeNull();
      expect(plan.distanceM!).toBeGreaterThan(0);
      expect(plan.elapsedS).not.toBeNull();
      expect(plan.elapsedS!).toBeGreaterThan(0);
    }
  });
});
