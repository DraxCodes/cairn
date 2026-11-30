import { describe, expect, it } from 'vitest';
import {
  VOL_UPSAMPLE_PARAMS_FLOATS,
  computeHalfResSize,
  computeVolumetricTargetSize,
  packVolUpsampleParams,
} from './volumetric-pass';

describe('volumetric-pass', () => {
  it('computes ceiling half-resolution dimensions for even, odd, 1080p, and 4K sizes', () => {
    expect(computeHalfResSize(1920, 1080)).toEqual({ width: 960, height: 540 });
    expect(computeHalfResSize(3840, 2160)).toEqual({ width: 1920, height: 1080 });
    expect(computeHalfResSize(1365, 767)).toEqual({ width: 683, height: 384 });
    expect(computeHalfResSize(1, 1)).toEqual({ width: 1, height: 1 });
  });

  it('computes adaptive volumetric target sizes correctly', () => {
    expect(computeVolumetricTargetSize(1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeVolumetricTargetSize(1920, 1080)).toEqual({ width: 1498, height: 842 });
    expect(computeVolumetricTargetSize(2560, 1440)).toEqual({ width: 1638, height: 922 });
    expect(computeVolumetricTargetSize(3840, 2160)).toEqual({ width: 1997, height: 1123 });
    expect(computeVolumetricTargetSize(1, 1)).toEqual({ width: 1, height: 1 });
  });

  it('packs valid finite bilateral upsample uniforms including explicit adaptive target dims', () => {
    const buf = new Float32Array(VOL_UPSAMPLE_PARAMS_FLOATS);
    packVolUpsampleParams(buf, 3840, 2160, 0.002);
    expect(buf[0]).toBe(3840);
    expect(buf[1]).toBe(2160);
    expect(buf[2]).toBeCloseTo(1 / 3840, 7);
    expect(buf[3]).toBeCloseTo(1 / 2160, 7);
    expect(buf[4]).toBe(1920);
    expect(buf[5]).toBe(1080);
    expect(buf[6]).toBeCloseTo(0.002, 7);

    // Test packVolUpsampleParams with explicit adaptive target dims (2112, 1188) carrying slots 4 and 5.
    packVolUpsampleParams(buf, 3840, 2160, 0.002, 2112, 1188);
    expect(buf[4]).toBe(2112);
    expect(buf[5]).toBe(1188);
  });
});
