import { describe, expect, it } from 'vitest';
import { parseAddressOrThrow } from '../frame/address';
import type { Camera } from '../state/url-state';
import type { FieldInstance } from '../universe/field';
import { GALAXY_INSTANCE_FLOATS, GALAXY_MAX_INSTANCES, writeFieldFrame } from './galaxy-scene';

const ADDRESS = parseAddressOrThrow('v1/3');
const OTHER = parseAddressOrThrow('v1/-5');
const AT_ORIGIN: Camera = {
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  pitch: 0,
  target: { x: 0, y: 0, z: 0 },
};
const WIDTH = 1920;
const HEIGHT = 1080;

function instance(overrides: Partial<FieldInstance> = {}): FieldInstance {
  return {
    x: 0,
    y: 0,
    z: -1e22,
    footprintPx: 2,
    rgb: [1, 0.8, 0.6],
    amplitude: 0.05,
    alpha: 0.5,
    address: ADDRESS,
    ...overrides,
  };
}

function pack(instances: readonly FieldInstance[]) {
  const out = new Float32Array(GALAXY_MAX_INSTANCES * GALAXY_INSTANCE_FLOATS);
  return { out, frame: writeFieldFrame(out, instances, AT_ORIGIN, 1, WIDTH, HEIGHT) };
}

describe('the field packs into the same eight-float record as the home galaxy', () => {
  it('writes position, radius, amplitude-folded colour and transmission', () => {
    const { out, frame } = pack([instance()]);
    expect(frame.count).toBe(1);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(0);
    expect(out[2]).toBe(Math.fround(-1e22));
    expect(out[3]).toBeGreaterThan(0);
    expect(out[4]).toBeCloseTo(1 * 0.05, 7);
    expect(out[5]).toBeCloseTo(0.8 * 0.05, 7);
    expect(out[6]).toBeCloseTo(0.6 * 0.05, 7);
    expect(out[7]).toBe(0.5);
  });

  it('drops an instance behind the camera rather than projecting it through the eye', () => {
    const { frame } = pack([instance({ z: 1e22 })]);
    expect(frame.count).toBe(0);
    expect(frame.hits).toHaveLength(0);
  });

  it('derives the hover target from the packed instances, not from a second list', () => {
    const { frame } = pack([
      instance({ address: ADDRESS, x: -1e21 }),
      instance({ address: ADDRESS, x: 1e21 }),
      instance({ address: OTHER, x: 0, y: 1e21 }),
    ]);
    expect(frame.count).toBe(3);
    expect(new Set(frame.hits.map((hit) => hit.address.levels[0]))).toEqual(new Set([3, -5]));
    for (const hit of frame.hits) {
      expect(Number.isFinite(hit.screenX)).toBe(true);
      expect(hit.radiusPx).toBeGreaterThanOrEqual(6);
    }
    // A galaxy drawn as a patch may be named; a single sample is a point, and a point stays a star.
    const smudge = frame.hits.find((hit) => hit.address.levels[0] === 3)!;
    const point = frame.hits.find((hit) => hit.address.levels[0] === -5)!;
    expect(smudge.interactive).toBe(true);
    expect(point.interactive).toBe(false);
  });

  it('sizes the quad so a 1080p footprint stays that many pixels across', () => {
    const focalPx = HEIGHT / (2 * Math.tan((50 * Math.PI) / 180 / 2));
    const distance = 1e22;
    const { out } = pack([instance({ z: -distance, footprintPx: 9 })]);
    const worldRadius = out[3]!;
    const projectedPx = (worldRadius * focalPx) / distance;
    // The quad radius is half a footprint.
    expect(projectedPx).toBeCloseTo(9, 6);
  });
});