import { describe, expect, it } from 'vitest';
import {
  IMPOSTOR_FADE_END_R,
  IMPOSTOR_FADE_START_R,
  buildImpostorBakeViewProj,
  cardBasisFromDir,
  computeImpostorBlend,
  computeImpostorBoundR,
  computeImpostorHalfSpan,
  computeImpostorRange,
  needsImpostorRefresh,
} from './nebula-impostor-cache';
import { projectPoint } from '../render/camera';

function dot3(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

describe('nebula-impostor-cache', () => {
  it('computes monotonic smoothstep impostor blend across distance bounds', () => {
    const defRange = computeImpostorRange(3.0);
    expect(defRange.startR).toBeCloseTo(IMPOSTOR_FADE_START_R, 5);
    expect(defRange.endR).toBeCloseTo(IMPOSTOR_FADE_END_R, 5);

    expect(computeImpostorBlend(2.5, 3.0)).toBe(0);
    expect(computeImpostorBlend(IMPOSTOR_FADE_START_R, 3.0)).toBe(0);
    expect(computeImpostorBlend(4.5, 3.0)).toBeCloseTo(0.5, 5);
    expect(computeImpostorBlend(IMPOSTOR_FADE_END_R, 3.0)).toBe(1);
    expect(computeImpostorBlend(12.0, 3.0)).toBe(1);

    const horseheadRBound = computeImpostorBoundR(true, [1.85, 1.62, 1.68]);
    const hhRange = computeImpostorRange(horseheadRBound);
    expect(hhRange.startR).toBeGreaterThanOrEqual(horseheadRBound * 1.22 - 1e-6);
    expect(computeImpostorBlend(hhRange.startR, horseheadRBound)).toBe(0);
    expect(computeImpostorBlend(hhRange.endR, horseheadRBound)).toBe(1);
  });

  it('invalidates only on direction, distance, or asset-readiness changes (not camera rotation)', () => {
    const baseSlot = {
      valid: true,
      bakedDir: { x: 0, y: 0, z: -1 },
      bakedDistR: 8.0,
      bakedAssetReady: false,
    };

    // Identical direction & distance (as during arbitrary yaw/pitch camera rotation) -> no refresh
    expect(needsImpostorRefresh(baseSlot, { x: 0, y: 0, z: -1 }, 8.0, false)).toBe(false);

    // Small direction drift (~1°) -> no refresh
    const smallRad = 0.017;
    expect(
      needsImpostorRefresh(
        baseSlot,
        { x: Math.sin(smallRad), y: 0, z: -Math.cos(smallRad) },
        8.0,
        false,
      ),
    ).toBe(false);

    // Angular drift > 2.5° (~3.5°) -> refresh
    const bigRad = 0.061;
    expect(
      needsImpostorRefresh(
        baseSlot,
        { x: Math.sin(bigRad), y: 0, z: -Math.cos(bigRad) },
        8.0,
        false,
      ),
    ).toBe(true);

    // Distance log-ratio drift > 0.14 -> refresh
    expect(needsImpostorRefresh(baseSlot, { x: 0, y: 0, z: -1 }, 9.6, false)).toBe(true);

    // Baked .cvol volume finished streaming -> refresh
    expect(needsImpostorRefresh(baseSlot, { x: 0, y: 0, z: -1 }, 8.0, true)).toBe(true);

    // Unbaked slot -> refresh
    expect(
      needsImpostorRefresh({ ...baseSlot, valid: false }, { x: 0, y: 0, z: -1 }, 8.0, false),
    ).toBe(true);
  });

  it('builds right-handed orthonormal card bases including near-pole fallback and exact bake projection', () => {
    const dirs = [
      { x: 0, y: 0, z: -1 },
      { x: 0.48, y: -0.32, z: 0.818 },
      { x: 0, y: 1, z: 0 },
      { x: 0.01, y: -0.9999, z: 0.01 },
    ];
    for (const raw of dirs) {
      const len = Math.hypot(raw.x, raw.y, raw.z);
      const dir = { x: raw.x / len, y: raw.y / len, z: raw.z / len };
      const b = cardBasisFromDir(dir);
      expect(Math.hypot(b.right.x, b.right.y, b.right.z)).toBeCloseTo(1, 5);
      expect(Math.hypot(b.up.x, b.up.y, b.up.z)).toBeCloseTo(1, 5);
      expect(Math.hypot(b.forward.x, b.forward.y, b.forward.z)).toBeCloseTo(1, 5);
      expect(dot3(b.right, b.up)).toBeCloseTo(0, 5);
      expect(dot3(b.right, b.forward)).toBeCloseTo(0, 5);
      expect(dot3(b.up, b.forward)).toBeCloseTo(0, 5);
    }

    const distR = 8.0;
    const halfSpan = computeImpostorHalfSpan(distR, 3.25);
    const dir = { x: 0.36, y: 0.48, z: -0.8 };
    const { basis, viewProj } = buildImpostorBakeViewProj(dir, distR, halfSpan);
    // Top-right corner of the baked quad must map cleanly to NDC (+1, +1)
    const topRight = {
      x: dir.x * distR + basis.right.x * halfSpan + basis.up.x * halfSpan,
      y: dir.y * distR + basis.right.y * halfSpan + basis.up.y * halfSpan,
      z: dir.z * distR + basis.right.z * halfSpan + basis.up.z * halfSpan,
    };
    const clip = projectPoint(viewProj, topRight);
    expect(clip.x).toBeCloseTo(1, 4);
    expect(clip.y).toBeCloseTo(1, 4);
    expect(clip.w).toBeCloseTo(distR, 4);
  });

  it('conserves radiative emission and transmittance across optical-depth cross-fades', () => {
    const scaleRadiance = (eFull: number, tFull: number, w: number) => {
      const tScaled = Math.pow(tFull, w);
      const k = tFull < 0.9995 ? (1 - tScaled) / (1 - tFull) : w;
      return { e: eFull * k, t: tScaled };
    };

    for (const tFull of [0.05, 0.25, 0.65, 0.95]) {
      const eFull = 2.4 * (1 - tFull);
      for (const w of [0, 0.25, 0.5, 0.8, 1]) {
        const imp = scaleRadiance(eFull, tFull, w);
        const live = scaleRadiance(eFull, tFull, 1 - w);
        // Composite live over impostor: E_total = E_live + T_live * E_imp, T_total = T_live * T_imp
        const eTotal = live.e + live.t * imp.e;
        const tTotal = live.t * imp.t;
        expect(eTotal).toBeCloseTo(eFull, 5);
        expect(tTotal).toBeCloseTo(tFull, 5);
      }
    }
  });
});
