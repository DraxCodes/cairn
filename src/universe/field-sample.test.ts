import { describe, expect, it } from 'vitest';
import { parseAddressOrThrow } from '../frame/address';
import type { Camera } from '../state/url-state';
import { GALAXY_STAR_MAX_PX, GALAXY_STAR_MIN_PX } from '../render/galaxy-scene';
import { selectField } from './field';
import { FIELD_POINT_AMPLITUDE, FIELD_SURFACE_AMPLITUDE, sampleFieldGalaxy } from './field-sample';

const SEED = 'ugb-0000';
const ORIGIN = parseAddressOrThrow('v1/0');
const AT_HOME: Camera = {
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  pitch: 0,
  target: { x: 0, y: 0, z: 0 },
};

const SELECTION = selectField(SEED, ORIGIN, AT_HOME, 1080);
const SMUDGE = SELECTION.galaxies.find((galaxy) => galaxy.tier === 'smudge');
const POINT = SELECTION.galaxies.find((galaxy) => galaxy.tier === 'point');

describe('a neighbour is the frozen disc law at low resolution', () => {
  it('samples exactly the count the selection asked for', () => {
    expect(SMUDGE).toBeDefined();
    const instances = sampleFieldGalaxy(SEED, SMUDGE!);
    expect(instances).toHaveLength(SMUDGE!.sampleCount);
  });

  it('carries the galaxy address on every instance, so a hit can never name another galaxy', () => {
    const instances = sampleFieldGalaxy(SEED, SMUDGE!);
    for (const instance of instances) {
      expect(instance.address).toEqual(SMUDGE!.address);
    }
  });

  it('is deterministic: the same address draws the same smudge', () => {
    const first = sampleFieldGalaxy(SEED, SMUDGE!);
    const second = sampleFieldGalaxy(SEED, SMUDGE!);
    expect(second).toEqual(first);
  });

  it('holds a constant per-sample flux, so total light follows apparent area', () => {
    const instances = sampleFieldGalaxy(SEED, SMUDGE!);
    const total = instances.reduce((sum, instance) => sum + instance.amplitude, 0);
    expect(total).toBeCloseTo(SMUDGE!.sampleCount * FIELD_SURFACE_AMPLITUDE, 9);

    const doubled = sampleFieldGalaxy(SEED, { ...SMUDGE!, sampleCount: SMUDGE!.sampleCount * 2 });
    const doubledTotal = doubled.reduce((sum, instance) => sum + instance.amplitude, 0);
    expect(doubledTotal).toBeCloseTo(total * 2, 9);
  });

  it('never produces a non-finite coordinate', () => {
    for (const instance of sampleFieldGalaxy(SEED, SMUDGE!)) {
      expect(Number.isFinite(instance.x)).toBe(true);
      expect(Number.isFinite(instance.y)).toBe(true);
      expect(Number.isFinite(instance.z)).toBe(true);
      expect(instance.footprintPx).toBeGreaterThan(0);
      expect(instance.alpha).toBeGreaterThanOrEqual(0);
      expect(instance.alpha).toBeLessThanOrEqual(1);
    }
  });
});

describe('the point tier is one star-like sprite', () => {
  it('draws a single instance', () => {
    expect(POINT).toBeDefined();
    expect(sampleFieldGalaxy(SEED, POINT!)).toHaveLength(1);
  });

  it('stays inside the resolved star footprint, so it reads as a point', () => {
    const [instance] = sampleFieldGalaxy(SEED, POINT!);
    expect(instance!.footprintPx).toBeGreaterThanOrEqual(GALAXY_STAR_MIN_PX);
    expect(instance!.footprintPx).toBeLessThanOrEqual(GALAXY_STAR_MAX_PX);
    expect(instance!.amplitude).toBe(FIELD_POINT_AMPLITUDE);
  });

  it('scales with the viewport like the home packer, so 4K is not sparse', () => {
    const at1080 = sampleFieldGalaxy(SEED, SMUDGE!, 1080)[0]!;
    const at2160 = sampleFieldGalaxy(SEED, SMUDGE!, 2160)[0]!;
    expect(at2160.footprintPx).toBeCloseTo(at1080.footprintPx * 2, 9);
    // Sample count is the selection's promise and must not move with the display.
    expect(sampleFieldGalaxy(SEED, SMUDGE!, 2160)).toHaveLength(SMUDGE!.sampleCount);
  });
});