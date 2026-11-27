import { describe, expect, it } from 'vitest';
import {
  MAX_STAR_ACTIVE_REGIONS,
  STAR_ACTIVITY_FLOATS,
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

  it('evolves active regions, differential drift, mergers, and eruptions continuously over time', () => {
    const s0 = evaluateStarActivity(0, 5778, 0);
    const s45 = evaluateStarActivity(0, 5778, 45);
    const s90 = evaluateStarActivity(0, 5778, 90);

    const dx045 = Math.hypot(
      s0.regions[0]!.poleA[0] - s45.regions[0]!.poleA[0],
      s0.regions[0]!.poleA[1] - s45.regions[0]!.poleA[1],
      s0.regions[0]!.poleA[2] - s45.regions[0]!.poleA[2],
    );
    expect(dx045).toBeGreaterThan(0.01);

    const dx4590 = Math.hypot(
      s45.regions[1]!.poleA[0] - s90.regions[1]!.poleA[0],
      s45.regions[1]!.poleA[1] - s90.regions[1]!.poleA[1],
      s45.regions[1]!.poleA[2] - s90.regions[1]!.poleA[2],
    );
    expect(dx4590).toBeGreaterThan(0.01);
    expect(Math.max(s0.eruptionCount, s45.eruptionCount, s90.eruptionCount)).toBeGreaterThanOrEqual(1);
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
