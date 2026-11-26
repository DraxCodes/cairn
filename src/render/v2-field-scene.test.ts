import { describe, expect, it } from 'vitest';
import { formatAddress } from '../frame/address';
import { orbitTo } from '../input/orbit-controls';
import {
  V2_HOME_GALAXY_ADDRESS,
  galaxyCentreOffsetV2,
  galaxyRecipe,
  objectPositionV2,
} from '../universe/v2';
import {
  BODY_INSTANCE_FLOATS,
  V2_BODY_MAX_INSTANCES,
  selectV2SkyObjects,
  writeV2BodyFrame,
} from './v2-field-scene';

describe('v2-field-scene', () => {
  it('selects hundreds of unique local and deep sky objects excluding the origin', () => {
    const originRoot = objectPositionV2('ugb-0', V2_HOME_GALAXY_ADDRESS)!;
    const sky = selectV2SkyObjects('ugb-0', V2_HOME_GALAXY_ADDRESS, originRoot);

    expect(sky.local.length).toBeGreaterThan(300);
    expect(sky.deep.length).toBeGreaterThan(300);

    const seen = new Set<string>();
    for (const obj of [...sky.local, ...sky.deep]) {
      const key = formatAddress(obj.address);
      expect(key).not.toBe(formatAddress(V2_HOME_GALAXY_ADDRESS));
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it('packs home galaxy body + frustum-culled sky instances + matching hit targets without NaNs', () => {
    const originRoot = objectPositionV2('ugb-0', V2_HOME_GALAXY_ADDRESS)!;
    const recipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    const centre = galaxyCentreOffsetV2(recipe);
    const sky = selectV2SkyObjects('ugb-0', V2_HOME_GALAXY_ADDRESS, originRoot);
    const camera = orbitTo(0.4, -0.5, 2.6 * recipe.radiusM);

    const out = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);
    const frame = writeV2BodyFrame(
      out,
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      recipe,
      centre,
      0.55,
      sky,
      camera,
      originRoot,
      1,
      1920,
      1080,
    );

    expect(frame.count).toBe(1 + frame.localCount + frame.deepCount);
    expect(frame.hits.length).toBe(frame.localCount + frame.deepCount);
    expect(frame.hits.length).toBeGreaterThan(50);

    for (let i = 0; i < frame.count * BODY_INSTANCE_FLOATS; i += 1) {
      expect(Number.isFinite(out[i]!)).toBe(true);
    }

    for (const hit of frame.hits) {
      expect(hit.name.length).toBeGreaterThan(0);
      expect(hit.subtitle.length).toBeGreaterThan(0);
      expect(Number.isFinite(hit.screenX)).toBe(true);
      expect(Number.isFinite(hit.screenY)).toBe(true);
      expect(hit.radiusPx).toBeGreaterThanOrEqual(8);
    }
  });
});
