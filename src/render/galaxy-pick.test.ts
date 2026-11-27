import { describe, expect, it } from 'vitest';
import { LY_M } from '../universe/disc';
import { V2_GALAXY_TIER_STARS, type Galaxy, type GalaxyStar } from '../universe/galaxy';
import {
  V2_HOME_GALAXY_ADDRESS,
  galaxyRecipe,
  generateGalaxyV2,
  generateNebulaInterior,
  isSmbhAddress,
  v2NodeAddress,
} from '../universe/v2';
import { classifyNode } from '../universe/v2/taxonomy';
import { pickGalaxyNode, type PickablePhenomenon } from './galaxy-pick';

describe('pickGalaxyNode', () => {
  it('picks a star/SMBH directly in front of the camera and ignores objects behind it', () => {
    const galaxy = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'low');
    const recipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    const smbh = galaxy.stars.find((s) => isSmbhAddress(s.address))!;
    expect(smbh).toBeDefined();

    // Aim camera straight at the galactic centre / Sagittarius A* from home origin.
    const horiz = Math.hypot(smbh.x, smbh.z);
    const yaw = Math.atan2(-smbh.x, -smbh.z);
    const pitch = Math.atan2(smbh.y, horiz);

    const hit = pickGalaxyNode(
      galaxy,
      'ugb-0',
      recipe,
      { x: 0, y: 0, z: 0, yaw, pitch, target: { x: 0, y: 0, z: 0 } },
      1280,
      800,
      640,
      400,
      0,
    );

    expect(hit).not.toBeNull();
    expect(hit!.name).toBe('Sagittarius A*');
    expect(hit!.subtitle).toContain('supermassive black hole');

    // Look strictly away from the centre -> SMBH should not be picked at center screen.
    const behindHit = pickGalaxyNode(
      galaxy,
      'ugb-0',
      recipe,
      { x: 0, y: 0, z: 0, yaw: yaw + Math.PI, pitch: -pitch, target: { x: 0, y: 0, z: 0 } },
      1280,
      800,
      640,
      400,
      0,
    );
    expect(behindHit?.name).not.toBe('Sagittarius A*');
  });

  it('favours foreground stars over distant background stars along the same line of sight', () => {
    const base = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'low');
    const nearAddr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, 1);
    const farAddr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 1, 2001);
    const stars: GalaxyStar[] = [
      {
        address: nearAddr,
        x: 0.4 * LY_M,
        y: 0,
        z: -50 * LY_M,
        brightness: 0.45,
        color: [1, 0.9, 0.8],
        size: 1.0,
        home: false,
      },
      {
        address: farAddr,
        x: 0,
        y: 0,
        z: -30_000 * LY_M,
        brightness: 1.0,
        color: [0.8, 0.9, 1],
        size: 1.4,
        home: false,
      },
    ];
    const galaxy: Galaxy = { ...base, stars };
    const hit = pickGalaxyNode(
      galaxy,
      'ugb-0',
      null,
      { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, target: { x: 0, y: 0, z: 0 } },
      1280,
      800,
      640,
      400,
    );
    expect(hit).not.toBeNull();
    expect(hit!.address).toEqual(nearAddr);
  });

  it('picks a nearby nebula cloud over distant background stars, while keeping interior POIs pickable', () => {
    const base = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'low');
    let nebAddr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, 1);
    for (let i = 1; i < 4000; i += 1) {
      const candidate = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, i);
      if (classifyNode('ugb-0', candidate) === 'nebula') {
        nebAddr = candidate;
        break;
      }
    }
    const interior = generateNebulaInterior('ugb-0', nebAddr);
    const poi = interior.pois[0]!;
    const bgStarAddr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 1, 5000);

    const nebPos = { x: 0, y: 0, z: -120 * LY_M };
    const galaxy: Galaxy = {
      ...base,
      stars: [
        // Background star 25,000 ly directly behind the nebula gas cloud (left of nebula center)
        {
          address: bgStarAddr,
          x: -2000 * LY_M,
          y: 0,
          z: -25_000 * LY_M,
          brightness: 0.95,
          color: [1, 0.9, 0.8],
          size: 1.3,
          home: false,
        },
        // Addressable POI inside the nebula at center
        {
          address: poi.address,
          x: nebPos.x,
          y: nebPos.y,
          z: nebPos.z,
          brightness: poi.brightness,
          color: poi.color,
          size: poi.size,
          home: false,
        },
      ],
    };
    const nearbyPhenomena: PickablePhenomenon[] = [
      {
        address: nebAddr,
        kind: 'nebula',
        name: 'Test Nursery Nebula',
        subtitle: 'diffuse nebula',
        offsetM: nebPos,
        radiusM: 28 * LY_M,
      },
    ];

    const cam = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, target: { x: 0, y: 0, z: 0 } };
    // Resting the cursor over the nebula cloud (~60 px left of nebula center) picks the nebula, not the 25k ly star behind it.
    const cloudHit = pickGalaxyNode(galaxy, 'ugb-0', null, cam, 1280, 800, 580, 400, 0, undefined, 14, nearbyPhenomena);
    expect(cloudHit).not.toBeNull();
    expect(cloudHit!.address).toEqual(nebAddr);
    expect(cloudHit!.name).toBe('Test Nursery Nebula');

    // Moving directly onto the foreground POI inside the nebula picks the POI itself.
    const poiHit = pickGalaxyNode(galaxy, 'ugb-0', null, cam, 1280, 800, 640, 400, 0, undefined, 14, nearbyPhenomena);
    expect(poiHit).not.toBeNull();
    expect(poiHit!.address).toEqual(poi.address);
    expect(poiHit!.name).toBe(poi.name);
  });

  it('produces identical hits across cached hover queries at timeS > 0 and invalidates on camera change', () => {
    const galaxy = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'low');
    const recipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    const smbh = galaxy.stars.find((s) => isSmbhAddress(s.address))!;
    const horiz = Math.hypot(smbh.x, smbh.z);
    const yaw = Math.atan2(-smbh.x, -smbh.z);
    const pitch = Math.atan2(smbh.y, horiz);
    const cam = { x: 0, y: 0, z: 0, yaw, pitch, target: { x: 0, y: 0, z: 0 } };

    // Query misses around the center, then hits center on a cached pass at the same time bucket.
    const missHit = pickGalaxyNode(galaxy, 'ugb-0', recipe, cam, 1280, 800, 80, 80, 12.5);
    const smbhHit = pickGalaxyNode(galaxy, 'ugb-0', recipe, cam, 1280, 800, 640, 400, 12.5);
    const smbhHit2 = pickGalaxyNode(galaxy, 'ugb-0', recipe, cam, 1280, 800, 640, 400, 12.5);
    expect(smbhHit).not.toBeNull();
    expect(smbhHit!.name).toBe('Sagittarius A*');
    expect(smbhHit2).toEqual(smbhHit);
    expect(missHit?.name).not.toBe('Sagittarius A*');

    // Rotating the camera away must invalidate the cached grid immediately.
    const awayCam = { x: 0, y: 0, z: 0, yaw: yaw + Math.PI, pitch: -pitch, target: { x: 0, y: 0, z: 0 } };
    const awayHit = pickGalaxyNode(galaxy, 'ugb-0', recipe, awayCam, 1280, 800, 640, 400, 12.5);
    expect(awayHit?.name).not.toBe('Sagittarius A*');
  });

  it('ignores suppressed synthetic local stars when galaxy.hasBulkCatalog is true', () => {
    const base = generateGalaxyV2('ugb-0', V2_HOME_GALAXY_ADDRESS, 'low');
    const localStar = base.stars[1]!;
    const horiz = Math.hypot(localStar.x, localStar.z);
    const yaw = Math.atan2(-localStar.x, -localStar.z);
    const pitch = Math.atan2(localStar.y, horiz);
    const cam = { x: 0, y: 0, z: 0, yaw, pitch, target: { x: 0, y: 0, z: 0 } };

    // Without hasBulkCatalog, the synthetic local star at index 1 is pickable.
    const rawHit = pickGalaxyNode(base, 'ugb-0', null, cam, 1280, 800, 640, 400, 0);
    expect(rawHit).not.toBeNull();
    expect(rawHit!.address).toEqual(localStar.address);

    // With hasBulkCatalog: true, synthetic local stars (1..V2_GALAXY_TIER_STARS[tier].local) are skipped.
    const withCatalog: Galaxy = { ...base, hasBulkCatalog: true };
    const filteredHit = pickGalaxyNode(withCatalog, 'ugb-0', null, cam, 1280, 800, 640, 400, 0);
    expect(filteredHit?.address).not.toEqual(localStar.address);
    expect(V2_GALAXY_TIER_STARS.low.local).toBe(1600);
  });
});
