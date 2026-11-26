import { describe, expect, it } from 'vitest';
import {
  keplerPosition,
  keplerPositionAtAnomaly,
  rotateByAxialTiltX,
  sampleKeplerOrbit,
  solveEccentricAnomaly,
  type OrbitalElements,
} from './kepler';

const BASE_PERIOD = 365.25 * 86_400;

describe('kepler solver and 3D orbital mechanics', () => {
  it('solves M = E - e sin E to machine precision across eccentricities up to 0.995', () => {
    const eccentricities = [0, 0.0167, 0.2056, 0.54, 0.85, 0.967, 0.995];
    const meanAnomalies = [-3.1, -1.7, -0.2, 0, 0.01, 0.35, 1.4, 2.9, 10.7];

    for (const e of eccentricities) {
      for (const mRaw of meanAnomalies) {
        const E = solveEccentricAnomaly(mRaw, e);
        const reconstructed = E - e * Math.sin(E);
        const diff = Math.abs(Math.sin(reconstructed - mRaw));
        expect(diff, `e=${e}, M=${mRaw}`).toBeLessThan(1e-12);
      }
    }
  });

  it('reduces identically to circular XZ (a cos θ, 0, a sin θ) when e=0 and elements are zero', () => {
    const elements: OrbitalElements = {
      semiMajorAxisM: 1.5e11,
      eccentricity: 0,
      inclinationRad: 0,
      ascendingNodeRad: 0,
      argPeriapsisRad: 0,
      meanAnomalyAtEpochRad: 0.7,
      orbitalPeriodS: BASE_PERIOD,
    };
    const t = BASE_PERIOD * 0.25;
    const pos = keplerPosition(elements, t);
    const angle = 0.7 + Math.PI * 0.5;
    expect(pos.x).toBeCloseTo(1.5e11 * Math.cos(angle), 3);
    expect(pos.y).toBe(0);
    expect(pos.z).toBeCloseTo(1.5e11 * Math.sin(angle), 3);
  });

  it('satisfies r(E) = a(1 - e cos E) and perihelion/aphelion distances in 3D', () => {
    const elements: OrbitalElements = {
      semiMajorAxisM: 2.5e11,
      eccentricity: 0.4,
      inclinationRad: 0.35,
      ascendingNodeRad: 1.1,
      argPeriapsisRad: 2.2,
      meanAnomalyAtEpochRad: 0.3,
      orbitalPeriodS: BASE_PERIOD,
    };

    for (let k = 0; k < 16; k += 1) {
      const E = (k / 16) * Math.PI * 2;
      const pos = keplerPositionAtAnomaly(elements, E);
      const r = Math.hypot(pos.x, pos.y, pos.z);
      const expected = elements.semiMajorAxisM * (1 - elements.eccentricity * Math.cos(E));
      expect(Math.abs(r - expected) / elements.semiMajorAxisM).toBeLessThan(1e-13);
    }

    const peri = keplerPositionAtAnomaly(elements, 0);
    const apo = keplerPositionAtAnomaly(elements, Math.PI);
    expect(Math.hypot(peri.x, peri.y, peri.z)).toBeCloseTo(elements.semiMajorAxisM * 0.6, 3);
    expect(Math.hypot(apo.x, apo.y, apo.z)).toBeCloseTo(elements.semiMajorAxisM * 1.4, 3);
  });

  it('produces non-zero out-of-plane y excursion for inclined and retrograde orbits', () => {
    const prograde: OrbitalElements = {
      semiMajorAxisM: 1e11,
      eccentricity: 0.2,
      inclinationRad: (28 * Math.PI) / 180,
      ascendingNodeRad: 0.4,
      argPeriapsisRad: 0.9,
      meanAnomalyAtEpochRad: 0,
      orbitalPeriodS: BASE_PERIOD,
    };
    const retro: OrbitalElements = {
      ...prograde,
      inclinationRad: (162 * Math.PI) / 180,
    };

    const ptsPro = sampleKeplerOrbit(prograde, 64);
    const ptsRetro = sampleKeplerOrbit(retro, 64);
    expect(Math.max(...ptsPro.map((p) => Math.abs(p.y)))).toBeGreaterThan(3e10);
    expect(Math.max(...ptsRetro.map((p) => Math.abs(p.y)))).toBeGreaterThan(2e10);

    // Prograde vs retrograde move in opposite azimuthal sense in XZ at i near 0 vs 180.
    const flatPro: OrbitalElements = { ...prograde, inclinationRad: 0, ascendingNodeRad: 0, argPeriapsisRad: 0 };
    const flatRetro: OrbitalElements = { ...prograde, inclinationRad: Math.PI, ascendingNodeRad: 0, argPeriapsisRad: 0 };
    const p1 = keplerPosition(flatPro, BASE_PERIOD * 0.1);
    const p2 = keplerPosition(flatRetro, BASE_PERIOD * 0.1);
    expect(p1.z).toBeGreaterThan(0);
    expect(p2.z).toBeLessThan(0);
  });

  it('returns to the same position after one full orbital period', () => {
    const comet: OrbitalElements = {
      semiMajorAxisM: 2.6e12,
      eccentricity: 0.967,
      inclinationRad: 2.83,
      ascendingNodeRad: 1.02,
      argPeriapsisRad: 1.94,
      meanAnomalyAtEpochRad: 0.67,
      orbitalPeriodS: 75.3 * BASE_PERIOD,
    };
    const p0 = keplerPosition(comet, 123_456);
    const p1 = keplerPosition(comet, 123_456 + comet.orbitalPeriodS);
    expect(Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z) / comet.semiMajorAxisM).toBeLessThan(1e-12);
  });

  it('rotates equatorial vectors around X matching shader axial tilt convention', () => {
    const v = { x: 0, y: 0, z: 1 };
    const tilted = rotateByAxialTiltX(v, Math.PI / 2);
    expect(tilted.x).toBeCloseTo(0, 12);
    expect(tilted.y).toBeCloseTo(-1, 12);
    expect(tilted.z).toBeCloseTo(0, 12);
  });
});
