import { describe, expect, it } from 'vitest';
import {
  VOL_UPSAMPLE_PARAMS_FLOATS,
  computeHalfResSize,
  packVolUpsampleParams,
} from './volumetric-pass';

describe('volumetric-pass', () => {
  it('computes ceiling half-resolution dimensions for even, odd, 1080p, and 4K sizes', () => {
    expect(computeHalfResSize(1920, 1080)).toEqual({ width: 960, height: 540 });
    expect(computeHalfResSize(3840, 2160)).toEqual({ width: 1920, height: 1080 });
    expect(computeHalfResSize(1365, 767)).toEqual({ width: 683, height: 384 });
    expect(computeHalfResSize(1, 1)).toEqual({ width: 1, height: 1 });
  });

  it('packs valid finite bilateral upsample uniforms', () => {
    const buf = new Float32Array(VOL_UPSAMPLE_PARAMS_FLOATS);
    packVolUpsampleParams(buf, 3840, 2160, 0.002);
    expect(buf[0]).toBe(3840);
    expect(buf[1]).toBe(2160);
    expect(buf[2]).toBeCloseTo(1 / 3840, 7);
    expect(buf[3]).toBeCloseTo(1 / 2160, 7);
    expect(buf[4]).toBe(1920);
    expect(buf[5]).toBe(1080);
    expect(buf[6]).toBeCloseTo(0.002, 7);
  });
});
