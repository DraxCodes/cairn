import { describe, expect, it } from 'vitest';
import {
  buildStarProminenceInstances,
  createProminenceRibbonMesh,
  MAX_STAR_PROMINENCES,
  planckBlackbodyRgb,
  STAR_PROMINENCE_INSTANCE_FLOATS,
} from './star-geometry';

describe('star-geometry & Planck blackbody physics', () => {
  it('computes exact D65-normalized Planck blackbody colors with monotonic red-to-blue shift', () => {
    const d65 = planckBlackbodyRgb(6500);
    expect(d65[0]).toBeCloseTo(1, 5);
    expect(d65[1]).toBeCloseTo(1, 5);
    expect(d65[2]).toBeCloseTo(1, 5);

    const cool = planckBlackbodyRgb(2800);
    const sun = planckBlackbodyRgb(5778);
    const aStar = planckBlackbodyRgb(10500);
    const hot = planckBlackbodyRgb(28000);

    expect(cool[0]).toBeGreaterThan(cool[1]);
    expect(cool[1]).toBeGreaterThan(cool[2]);
    expect(sun[0]).toBeCloseTo(1, 5);
    expect(sun[2]).toBeLessThan(sun[1]);
    expect(aStar[2]).toBeCloseTo(1, 5);
    expect(aStar[2]).toBeGreaterThan(aStar[0]);
    expect(hot[2]).toBeCloseTo(1, 5);
    expect(hot[2] / hot[0]).toBeGreaterThan(aStar[2] / aStar[0]);

    for (const clampCheck of [planckBlackbodyRgb(400), planckBlackbodyRgb(120000), planckBlackbodyRgb(NaN)]) {
      for (const ch of clampCheck) {
        expect(Number.isFinite(ch)).toBe(true);
        expect(ch).toBeGreaterThanOrEqual(0);
        expect(ch).toBeLessThanOrEqual(1);
      }
    }
  });

  it('builds valid CCW parametric prominence ribbon meshes', () => {
    const mesh = createProminenceRibbonMesh(24);
    expect(mesh.strideFloats).toBe(4);
    expect(mesh.vertexCount).toBe(50);
    expect(mesh.indexCount).toBe(24 * 6);

    for (let v = 0; v < mesh.vertexCount; v += 1) {
      const uCoord = mesh.vertices[v * 4 + 0]!;
      const vCoord = mesh.vertices[v * 4 + 1]!;
      expect(uCoord).toBeGreaterThanOrEqual(0);
      expect(uCoord).toBeLessThanOrEqual(1);
      expect(Math.abs(vCoord)).toBe(1);
    }

    for (let i = 0; i < mesh.indexCount; i += 1) {
      expect(mesh.indices[i]!).toBeLessThan(mesh.vertexCount);
    }
  });

  it('packs deterministic orthonormal prominence arches and coronal streamers', () => {
    const a = buildStarProminenceInstances(0.42, 5778);
    const b = buildStarProminenceInstances(0.42, 5778);
    expect(a).toEqual(b);

    const count = a.length / STAR_PROMINENCE_INSTANCE_FLOATS;
    expect(count).toBe(20);
    expect(count).toBeLessThanOrEqual(MAX_STAR_PROMINENCES);

    let archCount = 0;
    let streamerCount = 0;
    for (let i = 0; i < count; i += 1) {
      const base = i * STAR_PROMINENCE_INSTANCE_FLOATS;
      const ax = a[base + 0]!;
      const ay = a[base + 1]!;
      const az = a[base + 2]!;
      const span = a[base + 3]!;
      const tx = a[base + 4]!;
      const ty = a[base + 5]!;
      const tz = a[base + 6]!;

      expect(Math.hypot(ax, ay, az)).toBeCloseTo(1, 5);
      expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
      expect(Math.abs(ax * tx + ay * ty + az * tz)).toBeLessThan(1e-5);
      if (span > 0) archCount += 1;
      else streamerCount += 1;
    }

    expect(archCount).toBe(12);
    expect(streamerCount).toBe(8);

    for (const temp of [2600, 5778, 12000]) {
      const pack = buildStarProminenceInstances(0.13, temp);
      for (let i = 0; i < pack.length; i += 1) {
        expect(Number.isFinite(pack[i])).toBe(true);
      }
    }
  });
});
