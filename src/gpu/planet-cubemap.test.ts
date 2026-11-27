import { describe, expect, it } from 'vitest';
import {
  cubeFaceUvToDir,
  isCubemapBakeableProfile,
  makeBodyCacheKey,
  PLANET_CUBEMAP_MIN_DETAIL,
  PlanetCubemapLru,
  type PlanetBakeRequest,
} from './planet-cubemap';
import { BODY_MESH_KIND, BODY_VISUAL_PROFILE } from '../render/system-scene';

function makeReq(
  id: string,
  detail: number,
  overrides: Partial<PlanetBakeRequest> = {},
): PlanetBakeRequest {
  return {
    bodyKey: `seed:${id}`,
    id,
    profile: BODY_VISUAL_PROFILE.earthOcean,
    meshKind: BODY_MESH_KIND.sphere,
    detail,
    surfaceSeed: 0.37,
    color: [0.25, 0.55, 0.85],
    ...overrides,
  };
}

function dot(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

describe('planet-cubemap', () => {
  it('maps all six cube face centers to exact orthogonal unit axes and agrees across all 12 edges', () => {
    const expectedCenters: ReadonlyArray<readonly [number, number, number]> = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
    for (let f = 0; f < 6; f += 1) {
      const c = cubeFaceUvToDir(f, 0.5, 0.5);
      expect(Math.hypot(c[0], c[1], c[2])).toBeCloseTo(1, 6);
      expect(dot(c, expectedCenters[f]!)).toBeCloseTo(1, 6);
    }

    // Check continuity across all 12 shared cube edges.
    const t = 0.31;
    const pairs: Array<[number, number, number, number, number, number]> = [
      // +Z right edge (u=1) meets +X left edge (u=0)
      [4, 1, t, 0, 0, t],
      // +Z left edge (u=0) meets -X right edge (u=1)
      [4, 0, t, 1, 1, t],
      // +Z top edge (v=0) meets +Y bottom edge (v=1)
      [4, t, 0, 2, t, 1],
      // +Z bottom edge (v=1) meets -Y top edge (v=0)
      [4, t, 1, 3, t, 0],
      // -Z left edge (u=0) meets +X right edge (u=1)
      [5, 0, t, 0, 1, t],
      // -Z right edge (u=1) meets -X left edge (u=0)
      [5, 1, t, 1, 0, t],
      // -Z top edge (v=0) meets +Y top edge (v=0, flipped u)
      [5, t, 0, 2, 1 - t, 0],
      // -Z bottom edge (v=1) meets -Y bottom edge (v=1, flipped u)
      [5, t, 1, 3, 1 - t, 1],
      // +Y right edge (u=1) meets +X top edge (v=0, z runs back-to-front)
      [2, 1, t, 0, 1 - t, 0],
      // +Y left edge (u=0) meets -X top edge (v=0)
      [2, 0, t, 1, t, 0],
      // -Y right edge (u=1) meets +X bottom edge (v=1)
      [3, 1, t, 0, t, 1],
      // -Y left edge (u=0) meets -X bottom edge (v=1)
      [3, 0, t, 1, 1 - t, 1],
    ];
    for (const [f1, u1, v1, f2, u2, v2] of pairs) {
      const d1 = cubeFaceUvToDir(f1, u1, v1);
      const d2 = cubeFaceUvToDir(f2, u2, v2);
      expect(dot(d1, d2)).toBeGreaterThan(0.999999);
    }
  });

  it('selects only spherical solid profiles for cubemap baking', () => {
    const bakeable = [
      BODY_VISUAL_PROFILE.default,
      BODY_VISUAL_PROFILE.earthOcean,
      BODY_VISUAL_PROFILE.marsDesert,
      BODY_VISUAL_PROFILE.crateredSilicate,
      BODY_VISUAL_PROFILE.cryoLineae,
      BODY_VISUAL_PROFILE.volcanicSulfur,
      BODY_VISUAL_PROFILE.plutoTholin,
    ];
    for (const profile of bakeable) {
      expect(isCubemapBakeableProfile(profile, BODY_MESH_KIND.sphere)).toBe(true);
      expect(isCubemapBakeableProfile(profile, BODY_MESH_KIND.triaxial)).toBe(false);
    }

    const nonBakeable = [
      BODY_VISUAL_PROFILE.venusCloud,
      BODY_VISUAL_PROFILE.jupiterStorm,
      BODY_VISUAL_PROFILE.saturnBand,
      BODY_VISUAL_PROFILE.uranusIceGiant,
      BODY_VISUAL_PROFILE.neptuneIceGiant,
      BODY_VISUAL_PROFILE.titanHaze,
      BODY_VISUAL_PROFILE.craggyAsteroid,
      BODY_VISUAL_PROFILE.cometNucleus,
    ];
    for (const profile of nonBakeable) {
      expect(isCubemapBakeableProfile(profile, BODY_MESH_KIND.sphere)).toBe(false);
    }
  });

  it('bakes progressively across 3 frames before marking a slot ready', () => {
    const lru = new PlanetCubemapLru(4, 2);
    const earth = makeReq('earth', 0.9);
    const key = makeBodyCacheKey(earth);

    // Frame 1: faces 0..1
    const f1 = lru.resolveFrame(1, [earth]);
    expect(f1.readySlots.size).toBe(0);
    expect(f1.activeBake).toMatchObject({ slot: 0, startFace: 0, faceCount: 2, finalBatch: false });
    lru.markBatchEncoded(0, key, 2);

    // Frame 2: faces 2..3
    const f2 = lru.resolveFrame(2, [earth]);
    expect(f2.readySlots.size).toBe(0);
    expect(f2.activeBake).toMatchObject({ slot: 0, startFace: 2, faceCount: 2, finalBatch: false });
    lru.markBatchEncoded(0, key, 2);

    // Frame 3: faces 4..5 (finalBatch)
    const f3 = lru.resolveFrame(3, [earth]);
    expect(f3.readySlots.size).toBe(0);
    expect(f3.activeBake).toMatchObject({ slot: 0, startFace: 4, faceCount: 2, finalBatch: true });
    lru.markBatchEncoded(0, key, 2);

    // Frame 4: now ready and no pending bake
    const f4 = lru.resolveFrame(4, [earth]);
    expect(f4.readySlots.get(earth.bodyKey)).toBe(0);
    expect(f4.activeBake).toBeNull();
  });

  it('evicts the least-recently-used non-active slot without thrashing visible higher-detail bodies', () => {
    const lru = new PlanetCubemapLru(2, 6);
    const a = makeReq('a', 0.8);
    const b = makeReq('b', 0.7);
    const c = makeReq('c', 0.9);
    const dLow = makeReq('d', PLANET_CUBEMAP_MIN_DETAIL + 0.05);

    // Warm slots 0 (a) and 1 (b)
    let res = lru.resolveFrame(1, [a, b]);
    lru.markBatchEncoded(res.activeBake!.slot, res.activeBake!.cacheKey, 6);
    res = lru.resolveFrame(2, [a, b]);
    lru.markBatchEncoded(res.activeBake!.slot, res.activeBake!.cacheKey, 6);

    // Keep 'a' fresher than 'b'
    lru.resolveFrame(3, [a]);

    // Low-detail 'd' must NOT evict higher-detail active 'a' or 'b'
    const noThrash = lru.resolveFrame(4, [a, b, dLow]);
    expect(noThrash.readySlots.get(a.bodyKey)).toBe(0);
    expect(noThrash.readySlots.get(b.bodyKey)).toBe(1);
    expect(noThrash.activeBake).toBeNull();

    // Focusing 'c' (higher detail than 'b') when only [a, c] are requested evicts older 'b' (slot 1), keeping 'a'
    const evictB = lru.resolveFrame(5, [a, c]);
    expect(evictB.readySlots.get(a.bodyKey)).toBe(0);
    expect(evictB.activeBake?.slot).toBe(1);
    expect(evictB.activeBake?.request.id).toBe('c');
  });

  it('invalidates cache keys when overlay tag or seed changes', () => {
    const base = makeReq('earth', 0.9);
    const withOverlay = makeReq('earth', 0.9, { overlayTag: 'sol-earth-4k-v1' });
    const altSeed = makeReq('earth', 0.9, { surfaceSeed: 0.99 });
    expect(makeBodyCacheKey(base)).not.toBe(makeBodyCacheKey(withOverlay));
    expect(makeBodyCacheKey(base)).not.toBe(makeBodyCacheKey(altSeed));
  });
});
