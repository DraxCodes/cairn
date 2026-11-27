import { describe, expect, it } from 'vitest';
import {
  agxReferenceTonemap,
  BLOOM_MIP_COUNT,
  computeBloomMipSizes,
  DEFAULT_POST_CONFIG,
  packPostParams,
  POST_PARAMS_FLOATS,
} from './postprocess';

describe('postprocess pure helpers', () => {
  it('computes 6-level bloom mip sizes with 1px floors', () => {
    expect(computeBloomMipSizes(1920, 1080, BLOOM_MIP_COUNT)).toEqual([
      { width: 960, height: 540 },
      { width: 480, height: 270 },
      { width: 240, height: 135 },
      { width: 120, height: 67 },
      { width: 60, height: 33 },
      { width: 30, height: 16 },
    ]);
    expect(computeBloomMipSizes(3840, 2160, BLOOM_MIP_COUNT)[0]).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(computeBloomMipSizes(5, 3, BLOOM_MIP_COUNT)).toEqual([
      { width: 2, height: 1 },
      { width: 1, height: 1 },
      { width: 1, height: 1 },
      { width: 1, height: 1 },
      { width: 1, height: 1 },
      { width: 1, height: 1 },
    ]);
  });

  it('packs aligned PostParams uniform lanes with mode flags', () => {
    const buf = new Float32Array(POST_PARAMS_FLOATS * 2);
    packPostParams(buf, POST_PARAMS_FLOATS, 1280, 720, 0.016, 'auto');
    expect(buf[POST_PARAMS_FLOATS + 0]).toBeCloseTo(1 / 1280, 7);
    expect(buf[POST_PARAMS_FLOATS + 1]).toBeCloseTo(1 / 720, 7);
    expect(buf[POST_PARAMS_FLOATS + 2]).toBe(1280);
    expect(buf[POST_PARAMS_FLOATS + 3]).toBe(720);
    expect(buf[POST_PARAMS_FLOATS + 4]).toBeCloseTo(DEFAULT_POST_CONFIG.bloomThreshold, 6);
    expect(buf[POST_PARAMS_FLOATS + 6]).toBeCloseTo(DEFAULT_POST_CONFIG.bloomStrength, 6);
    expect(buf[POST_PARAMS_FLOATS + 15]).toBe(0);

    packPostParams(buf, 0, 640, 360, 1.5, 'bypass');
    expect(buf[12]).toBe(0.25); // clamped dt
    expect(buf[15]).toBe(2);

    packPostParams(buf, 0, 640, 360, 0.01, 'fixed');
    expect(buf[15]).toBe(1);
  });

  it('agxReferenceTonemap preserves exact black, monotonic response, middle gray, and finite high HDR', () => {
    expect(agxReferenceTonemap(0, 0, 0)).toEqual([0, 0, 0]);

    const mid = agxReferenceTonemap(0.18, 0.18, 0.18);
    expect(mid[0]).toBeGreaterThan(0.35);
    expect(mid[0]).toBeLessThan(0.55);
    expect(mid[0]).toBeCloseTo(mid[1], 4);
    expect(mid[1]).toBeCloseTo(mid[2], 4);

    const low = agxReferenceTonemap(0.01, 0.01, 0.01)[0];
    const bright = agxReferenceTonemap(2.5, 2.5, 2.5)[0];
    const extreme = agxReferenceTonemap(12.0, 12.0, 12.0)[0];
    expect(low).toBeLessThan(mid[0]);
    expect(mid[0]).toBeLessThan(bright);
    expect(bright).toBeLessThan(extreme);
    expect(extreme).toBeLessThanOrEqual(1);
    expect(Number.isFinite(extreme)).toBe(true);

    // Saturated orange/gold HDR starlight preserves R >= G >= B without channel inversion
    const warm = agxReferenceTonemap(4.5, 2.1, 0.45);
    expect(warm[0]).toBeGreaterThan(warm[1]);
    expect(warm[1]).toBeGreaterThan(warm[2]);
    expect(warm[0]).toBeLessThanOrEqual(1);
  });
});
