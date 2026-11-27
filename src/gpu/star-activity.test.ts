import { describe, expect, it } from 'vitest';
import {
  MAX_STAR_ACTIVE_REGIONS,
  SOLAR_SIDEREAL_PERIOD_S,
  STAR_ACTIVITY_FLOATS,
  computeStarRotationAngleRad,
  computeStarRotationRateScale,
  evaluateStarActivity,
  packStarActivityUniform,
} from './star-activity';

describe('star-activity', () => {
  it('produces identical snapshots for identical seed, tempK, and time', () => {
    const a = evaluateStarActivity(0.123456, 5778, 42.5);
    const b = evaluateStarActivity(0.123456, 5778, 42.5);
    expect(a).toEqual(b);
    expect(a.regions).toHaveLength(MAX_STAR_ACTIVE_REGIONS);
  });

  it('keeps all poles and sheet axes unit-length and all packed floats finite', () => {
    const snap = evaluateStarActivity(0.75, 4200, 18.2);
    for (const r of snap.regions) {
      expect(Math.hypot(...r.poleA)).toBeCloseTo(1, 5);
      expect(Math.hypot(...r.poleB)).toBeCloseTo(1, 5);
      expect(Math.hypot(...r.sheetAxis)).toBeCloseTo(1, 5);
      expect(r.fluxStrength).toBeGreaterThanOrEqual(0);
      expect(r.archHeight).toBeGreaterThanOrEqual(0);
    }
    const packed = new Float32Array(STAR_ACTIVITY_FLOATS);
    packStarActivityUniform(packed, snap);
    for (let i = 0; i < packed.length; i += 1) {
      expect(Number.isFinite(packed[i])).toBe(true);
    }
    expect(packed[0]).toBe(MAX_STAR_ACTIVE_REGIONS);
  });

  it('keeps sunspots anchored over 90 s at 1x while evolving differentially over multi-day timescales', () => {
    const s0 = evaluateStarActivity(0, 5778, 0, 0);
    const s90 = evaluateStarActivity(0, 5778, 90, 90);
    const s5d = evaluateStarActivity(0, 5778, 5 * 86_400, 90);

    const dx090 = Math.hypot(
      s0.regions[0]!.poleA[0] - s90.regions[0]!.poleA[0],
      s0.regions[0]!.poleA[1] - s90.regions[0]!.poleA[1],
      s0.regions[0]!.poleA[2] - s90.regions[0]!.poleA[2],
    );
    expect(dx090).toBeLessThan(0.001);

    const dx5d = Math.hypot(
      s0.regions[1]!.poleA[0] - s5d.regions[1]!.poleA[0],
      s0.regions[1]!.poleA[1] - s5d.regions[1]!.poleA[1],
      s0.regions[1]!.poleA[2] - s5d.regions[1]!.poleA[2],
    );
    expect(dx5d).toBeGreaterThan(0.01);
    expect(Math.max(s0.eruptionCount, s90.eruptionCount, s5d.eruptionCount)).toBeGreaterThanOrEqual(1);
  });

  it('modulates flare and eruption breathing with fluidTimeS without sliding sunspots', () => {
    const a = evaluateStarActivity(0, 5778, 0, 0);
    const b = evaluateStarActivity(0, 5778, 0, 12);
    expect(a.regions[0]!.poleA).toEqual(b.regions[0]!.poleA);
    expect(a.regions[0]!.poleB).toEqual(b.regions[0]!.poleB);
    expect(a.regions[0]!.flareIntensity).not.toBeCloseTo(b.regions[0]!.flareIntensity, 4);
  });

  it('computes Time-Speed rotation rate scaling and wraps f64 rotation angle cleanly in [0, 2*pi)', () => {
    expect(computeStarRotationRateScale(0)).toBe(0);
    expect(computeStarRotationRateScale(-5)).toBe(0);
    expect(computeStarRotationRateScale(1)).toBe(1);
    expect(computeStarRotationRateScale(3_600)).toBe(3_600);
    expect(computeStarRotationRateScale(86_400)).toBe(86_400);

    const weekScale = computeStarRotationRateScale(604_800);
    const yearScale = computeStarRotationRateScale(31_557_600);
    expect(weekScale).toBeGreaterThan(86_400);
    expect(yearScale).toBeGreaterThan(weekScale);
    expect(yearScale).toBeLessThan(300_000);

    const tau = Math.PI * 2;
    const angle0 = computeStarRotationAngleRad(0, 0);
    const angleHalf = computeStarRotationAngleRad(SOLAR_SIDEREAL_PERIOD_S * 0.5, 0);
    const angleEpoch = computeStarRotationAngleRad(1.8e9, 0.37);
    expect(angle0).toBeCloseTo(0, 6);
    expect(angleHalf).toBeCloseTo(Math.PI, 6);
    expect(angleEpoch).toBeGreaterThanOrEqual(0);
    expect(angleEpoch).toBeLessThan(tau);
    expect(Number.isFinite(angleEpoch)).toBe(true);
  });

  it('scales activity across spectral temperatures without NaN', () => {
    const mStar = evaluateStarActivity(0.3, 3100, 12);
    const gStar = evaluateStarActivity(0.3, 5778, 12);
    const oStar = evaluateStarActivity(0.3, 28000, 12);
    expect(mStar.regions[0]!.fluxStrength).toBeGreaterThan(oStar.regions[0]!.fluxStrength);
    expect(gStar.spiculeHeight).toBeGreaterThan(0.015);
  });

  it('produces distinct active-region longitudes for distinct star seeds', () => {
    const a = evaluateStarActivity(0.11, 5778, 25);
    const b = evaluateStarActivity(0.87, 5778, 25);
    const delta = Math.hypot(
      a.regions[0]!.poleA[0] - b.regions[0]!.poleA[0],
      a.regions[0]!.poleA[1] - b.regions[0]!.poleA[1],
      a.regions[0]!.poleA[2] - b.regions[0]!.poleA[2],
    );
    expect(delta).toBeGreaterThan(0.2);
  });
});
