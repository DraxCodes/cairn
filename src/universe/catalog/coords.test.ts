import { describe, expect, it } from 'vitest';
import { LY_M } from '../disc';
import { MPC_M } from '../layout';
import {
  astroCoordToIntergalacticRootM,
  astroCoordToMilkyWayOffsetM,
  DEFAULT_MILKY_WAY_ORIENTATION,
  equatorialToGalactic,
  galacticToDiscLocalM,
  MILKY_WAY_SUN_GC_LY,
} from './coords';

describe('astronomical coordinate transforms', () => {
  it('maps the Galactic Centre (l=0, b=0, d=26670 ly) to -X in the disc-local frame', () => {
    const gcDistM = MILKY_WAY_SUN_GC_LY * LY_M;
    const local = galacticToDiscLocalM(0, 0, gcDistM);
    expect(local.x).toBeCloseTo(-gcDistM, -12);
    expect(Math.abs(local.y)).toBeLessThan(1);
    expect(Math.abs(local.z)).toBeLessThan(1);
  });

  it('maps the North Galactic Pole (b=+90) along +Y in disc-local space', () => {
    const local = galacticToDiscLocalM(42, 90, 1000 * LY_M);
    expect(Math.abs(local.x)).toBeLessThan(1e6);
    expect(local.y).toBeCloseTo(1000 * LY_M, -10);
    expect(Math.abs(local.z)).toBeLessThan(1e6);
  });

  it('converts J2000 equatorial coordinates to IAU galactic coordinates accurately', () => {
    // Sgr A*: RA 17h45m40.04s = 266.4168°, Dec -29°00'28.1" = -29.0078° -> l ≈ 359.94°, b ≈ -0.046°
    const sgrA = equatorialToGalactic(266.4168, -29.0078);
    const lWrapped = sgrA.lDeg > 180 ? sgrA.lDeg - 360 : sgrA.lDeg;
    expect(Math.abs(lWrapped)).toBeLessThan(0.2);
    expect(Math.abs(sgrA.bDeg)).toBeLessThan(0.2);

    // M31 Andromeda: RA 10.6847°, Dec +41.2687° -> l ≈ 121.17°, b ≈ -21.57°
    const m31 = equatorialToGalactic(10.6847, 41.2687);
    expect(m31.lDeg).toBeCloseTo(121.17, 1);
    expect(m31.bDeg).toBeCloseTo(-21.57, 1);
  });

  it('preserves distances across Milky Way orientation rotation', () => {
    const orion = astroCoordToMilkyWayOffsetM(
      { galactic: { lDeg: 209.01, bDeg: -19.38, distanceLy: 1344 } },
      DEFAULT_MILKY_WAY_ORIENTATION,
    );
    expect(Math.hypot(orion.x, orion.y, orion.z)).toBeCloseTo(1344 * LY_M, -12);

    const m31 = astroCoordToIntergalacticRootM(
      { galactic: { lDeg: 121.17, bDeg: -21.57, distanceMpc: 0.778 } },
      DEFAULT_MILKY_WAY_ORIENTATION,
    );
    expect(Math.hypot(m31.x, m31.y, m31.z)).toBeCloseTo(0.778 * MPC_M, -16);
  });
});
