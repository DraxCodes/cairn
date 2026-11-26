import { describe, expect, it } from 'vitest';
import {
  NodeExtensionRegistry,
  V2_HOME_GALAXY_ADDRESS,
  galacticAngularVelocity,
  rotateGalacticPosition,
  v2NodeAddress,
} from './index';

describe('galactic differential motion and extensible node state', () => {
  it('rotates inner radii measurably faster than outer spiral arms', () => {
    const omegaCore = galacticAngularVelocity(0.08);
    const omegaMid = galacticAngularVelocity(0.4);
    const omegaRim = galacticAngularVelocity(0.85);

    expect(omegaCore).toBeGreaterThan(omegaMid);
    expect(omegaMid).toBeGreaterThan(omegaRim);
    expect(omegaRim).toBeGreaterThan(0);
  });

  it('preserves radial distance from galactic centre under differential rotation', () => {
    const centre = { x: 1e20, y: 0, z: 0 };
    const normal = { x: 0, y: 1, z: 0 };
    const radiusM = 5e20;
    const star = { x: 2.5e20, y: 1e18, z: -1e20 };

    const moved = rotateGalacticPosition(star, centre, normal, radiusM, 400);
    const rBefore = Math.hypot(star.x - centre.x, star.z - centre.z);
    const rAfter = Math.hypot(moved.x - centre.x, moved.z - centre.z);
    expect(rAfter / rBefore).toBeCloseTo(1, 10);
    expect(moved.y).toBe(star.y);
    expect(moved.x).not.toBe(star.x);
  });

  it('evaluates extensible time-dependent node extensions deterministically', () => {
    const registry = new NodeExtensionRegistry();
    registry.register({
      id: 'civilization',
      evaluate: (ctx) => ({
        epochDays: Math.floor(ctx.simTimeS / 86_400),
        active: ctx.kind === 'star-system',
      }),
    });

    const addr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, 12);
    const day0 = registry.evaluateAll({
      seed: 'ugb-0',
      address: addr,
      kind: 'star-system',
      simTimeS: 0,
    });
    const day14 = registry.evaluateAll({
      seed: 'ugb-0',
      address: addr,
      kind: 'star-system',
      simTimeS: 14 * 86_400,
    });

    expect(day0['civilization']).toEqual({ epochDays: 0, active: true });
    expect(day14['civilization']).toEqual({ epochDays: 14, active: true });
  });
});
