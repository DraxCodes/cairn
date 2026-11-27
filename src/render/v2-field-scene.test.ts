import { describe, expect, it } from 'vitest';
import { formatAddress, type Address } from '../frame/address';
import { orbitTo } from '../input/orbit-controls';
import { MPC_M } from '../universe/layout';
import {
  V2_HOME_GALAXY_ADDRESS,
  classifyIntergalactic,
  galaxyCentreOffsetV2,
  galaxyRecipe,
  objectPositionV2,
  v2ObjectAddress,
  type IntergalacticKind,
  type SpatialObject,
} from '../universe/v2';
import { cameraBasis } from './camera';
import {
  BODY_INSTANCE_FLOATS,
  V2_BODY_MAX_INSTANCES,
  pickV2FieldHit,
  selectV2SkyObjects,
  writeV2BodyFrame,
  type V2FieldHit,
} from './v2-field-scene';

/** Scan well away from the origin until an intergalactic object of `kind` is found. */
function findIntergalacticAddressOfKind(seed: string, kind: IntergalacticKind): Address {
  for (let cx = 1; cx < 4000; cx += 1) {
    for (let slot = 0; slot < 3; slot += 1) {
      const address = v2ObjectAddress(cx, 0, 0, slot);
      if (classifyIntergalactic(seed, address) === kind) return address;
    }
  }
  throw new Error(`no ${kind} found within scan range`);
}

function makeObject(
  address: Address,
  kind: IntergalacticKind,
  position: { x: number; y: number; z: number },
): SpatialObject {
  return { address, kind, position, radiusM: 1e20, isSuperCellHero: false };
}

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

  it('culls sky objects behind the camera so no hit is behind the eye', () => {
    const originRoot = objectPositionV2('ugb-0', V2_HOME_GALAXY_ADDRESS)!;
    const recipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    const camera = orbitTo(0.4, -0.5, 2.6 * recipe.radiusM);
    const sky = selectV2SkyObjects('ugb-0', V2_HOME_GALAXY_ADDRESS, originRoot);
    const out = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);

    const frame = writeV2BodyFrame(
      out,
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      null,
      null,
      0,
      sky,
      camera,
      originRoot,
      1,
      1920,
      1080,
    );

    const basis = cameraBasis(camera.yaw, camera.pitch);
    const camRoot = {
      x: originRoot.x + camera.x,
      y: originRoot.y + camera.y,
      z: originRoot.z + camera.z,
    };
    const camDotFor = (obj: SpatialObject): number =>
      (obj.position.x - camRoot.x) * basis.forward.x +
      (obj.position.y - camRoot.y) * basis.forward.y +
      (obj.position.z - camRoot.z) * basis.forward.z;

    const all = [...sky.local, ...sky.deep];
    const byAddress = new Map(all.map((obj) => [formatAddress(obj.address), obj]));

    expect(frame.hits.length).toBeGreaterThan(0);

    // Some selected objects really are behind the camera, and none of them produced a hit.
    const behind = all.filter((obj) => camDotFor(obj) <= 0);
    expect(behind.length).toBeGreaterThan(0);
    const hitAddresses = new Set(frame.hits.map((hit) => formatAddress(hit.address)));
    for (const obj of behind) {
      expect(hitAddresses.has(formatAddress(obj.address))).toBe(false);
    }

    // Every emitted hit sits in front of the camera plane.
    for (const hit of frame.hits) {
      const obj = byAddress.get(formatAddress(hit.address));
      expect(obj).toBeDefined();
      expect(camDotFor(obj!)).toBeGreaterThan(0);
    }
  });

  it('keeps local and deep sky dense when the camera moves to a distant cell', () => {
    const distantRoot = objectPositionV2('ugb-0', v2ObjectAddress(40, -25, 15, 0));
    expect(distantRoot).not.toBeNull();

    const sky = selectV2SkyObjects('ugb-0', V2_HOME_GALAXY_ADDRESS, distantRoot!);
    expect(sky.local.length).toBeGreaterThan(300);
    expect(sky.deep.length).toBeGreaterThan(300);

    const camera = orbitTo(0.4, -0.35, 0);
    const out = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);
    const frame = writeV2BodyFrame(
      out,
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      null,
      null,
      0,
      sky,
      camera,
      distantRoot!,
      1,
      1920,
      1080,
    );

    expect(frame.count).toBe(frame.localCount + frame.deepCount);
    expect(frame.localCount).toBeGreaterThan(0);
    expect(frame.deepCount).toBeGreaterThan(0);
    expect(frame.count).toBeGreaterThan(150);

    for (let i = 0; i < frame.count * BODY_INSTANCE_FLOATS; i += 1) {
      expect(Number.isFinite(out[i]!)).toBe(true);
    }
  });

  it('omits the home body instance when homeBodyOpacity is zero', () => {
    const originRoot = objectPositionV2('ugb-0', V2_HOME_GALAXY_ADDRESS)!;
    const recipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    const centre = galaxyCentreOffsetV2(recipe);
    const sky = selectV2SkyObjects('ugb-0', V2_HOME_GALAXY_ADDRESS, originRoot);
    const camera = orbitTo(0.4, -0.5, 2.6 * recipe.radiusM);

    const frameWithHome = writeV2BodyFrame(
      new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS),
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
    const frameWithoutHome = writeV2BodyFrame(
      new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS),
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      recipe,
      centre,
      0,
      sky,
      camera,
      originRoot,
      1,
      1920,
      1080,
    );

    expect(frameWithHome.count).toBe(1 + frameWithHome.localCount + frameWithHome.deepCount);
    expect(frameWithoutHome.count).toBe(
      frameWithoutHome.localCount + frameWithoutHome.deepCount,
    );
    expect(frameWithoutHome.count).toBe(frameWithHome.count - 1);
  });

  it('gives rogue stars, black holes and megastructures distinct hit kinds and subtitles', () => {
    const camera = orbitTo(0, 0, 0);
    const distance = 4 * MPC_M;
    const objects = [
      makeObject(findIntergalacticAddressOfKind('ugb-0', 'rogue-star'), 'rogue-star', {
        x: -0.4 * distance,
        y: 0,
        z: -distance,
      }),
      makeObject(findIntergalacticAddressOfKind('ugb-0', 'black-hole'), 'black-hole', {
        x: 0,
        y: 0,
        z: -distance,
      }),
      makeObject(findIntergalacticAddressOfKind('ugb-0', 'megastructure'), 'megastructure', {
        x: 0.4 * distance,
        y: 0,
        z: -distance,
      }),
    ];

    const frame = writeV2BodyFrame(
      new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS),
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      null,
      null,
      0,
      { local: objects, deep: [] },
      camera,
      { x: 0, y: 0, z: 0 },
      1,
      1920,
      1080,
    );

    expect(frame.hits).toHaveLength(3);
    const byAddress = new Map(objects.map((obj) => [formatAddress(obj.address), obj.kind]));
    const kinds = new Set<IntergalacticKind>();
    for (const hit of frame.hits) {
      expect(byAddress.get(formatAddress(hit.address))).toBe(hit.kind);
      expect(hit.subtitle.length).toBeGreaterThan(0);
      kinds.add(hit.kind);
    }
    expect(kinds).toEqual(new Set(['rogue-star', 'black-hole', 'megastructure']));
  });

  it('produces identical buffers and hits across repeated calls with cached sky objects', () => {
    const originRoot = objectPositionV2('ugb-0', V2_HOME_GALAXY_ADDRESS)!;
    const recipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    const centre = galaxyCentreOffsetV2(recipe);
    const sky = selectV2SkyObjects('ugb-0', V2_HOME_GALAXY_ADDRESS, originRoot);
    const camera = orbitTo(0.4, -0.5, 2.6 * recipe.radiusM);

    const outA = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);
    const outB = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);

    const frameA = writeV2BodyFrame(
      outA,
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
    const frameB = writeV2BodyFrame(
      outB,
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

    expect(frameB.count).toBe(frameA.count);
    expect(frameB.hits).toEqual(frameA.hits);
    expect(outB.subarray(0, frameB.count * BODY_INSTANCE_FLOATS)).toEqual(
      outA.subarray(0, frameA.count * BODY_INSTANCE_FLOATS),
    );
  });

  it('matches salt between distant sky instance and arrived home body, encodes is_home sign, and ramps brightness to 1.05 at 2.6 R', () => {
    const targetAddr = findIntergalacticAddressOfKind('ugb-0', 'galaxy');
    const recipe = galaxyRecipe('ugb-0', targetAddr);
    const targetPos = objectPositionV2('ugb-0', targetAddr)!;
    const dist = 2.6 * recipe.radiusM;

    // 1. Approached as a distant sky instance from another origin
    const skyObj: SpatialObject = {
      address: targetAddr,
      kind: 'galaxy',
      position: { x: 0, y: 0, z: -dist },
      radiusM: recipe.radiusM,
      isSuperCellHero: false,
    };
    const outSky = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);
    const skyFrame = writeV2BodyFrame(
      outSky,
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      null,
      null,
      0,
      { local: [skyObj], deep: [] },
      orbitTo(0, 0, 0),
      { x: 0, y: 0, z: 0 },
      1,
      1920,
      1080,
    );
    expect(skyFrame.count).toBe(1);
    const skySalt = outSky[19]!;
    const skyBrightness = outSky[18]!;
    const skyRadiusSigned = outSky[27]!;
    expect(skyRadiusSigned).toBeGreaterThan(0);
    expect(skyBrightness).toBeCloseTo(1.05, 2);

    // 2. Arrived as Instance 0 (`is_home` negative radiusUnits, identical salt)
    const outHome = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);
    const centre = galaxyCentreOffsetV2(recipe);
    const homeFrame = writeV2BodyFrame(
      outHome,
      'ugb-0',
      targetAddr,
      recipe,
      centre,
      1.05,
      { local: [], deep: [] },
      orbitTo(0, 0, dist, centre),
      targetPos,
      1,
      1920,
      1080,
    );
    expect(homeFrame.count).toBe(1);
    expect(outHome[19]).toBeCloseTo(skySalt, 5);
    expect(outHome[27]!).toBeLessThan(0);

    // 3. Deep-field galaxy lifts above sterile dim floor (>= 0.30)
    const deepObj: SpatialObject = {
      address: targetAddr,
      kind: 'galaxy',
      position: { x: 0, y: 0, z: -80 * MPC_M },
      radiusM: recipe.radiusM,
      isSuperCellHero: true,
    };
    const outDeep = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);
    writeV2BodyFrame(
      outDeep,
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      null,
      null,
      0,
      { local: [], deep: [deepObj] },
      orbitTo(0, 0, 0),
      { x: 0, y: 0, z: 0 },
      1,
      1920,
      1080,
    );
    expect(outDeep[18]!).toBeGreaterThanOrEqual(0.3);
  });

  it('uses an oriented 2D ellipse for hit testing so tilted blank sky is rejected', () => {
    const tiltedHit: V2FieldHit = {
      address: V2_HOME_GALAXY_ADDRESS,
      kind: 'galaxy',
      name: 'Milky Way',
      subtitle: 'barred-spiral galaxy · 50 kpc',
      distanceM: 1e21,
      screenX: 960,
      screenY: 540,
      radiusPx: 200,
      majorAxisPx: 200,
      minorAxisPx: 50,
      axisCos: 1,
      axisSin: 0,
    };
    const compactSatellite: V2FieldHit = {
      address: v2ObjectAddress(0, 0, 0, 1005),
      kind: 'galaxy',
      name: 'M32',
      subtitle: 'elliptical galaxy · 0.8 Mpc',
      distanceM: 2e22,
      screenX: 1040,
      screenY: 540,
      radiusPx: 18,
      majorAxisPx: 18,
      minorAxisPx: 18,
      axisCos: 1,
      axisSin: 0,
    };

    // Inside visible major axis hits Milky Way
    expect(pickV2FieldHit([tiltedHit], 960 + 150, 540)?.name).toBe('Milky Way');
    // Blank sky above the minor axis (y - 100 is inside circle radius 200, outside minorAxis 50) rejects
    expect(pickV2FieldHit([tiltedHit], 960, 540 - 100)).toBeNull();
    // Compact satellite inside overlapping halo wins
    expect(pickV2FieldHit([tiltedHit, compactSatellite], 1040, 540)?.name).toBe('M32');
  });
});
