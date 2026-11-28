import { describe, expect, it } from 'vitest';
import { sameAddress, type Address } from '../../frame/address';
import { resolveV2Phenomenon } from '../../render/v2-phenomenon-scene';
import { AU_M } from '../system';
import { v2BodyAddress, v2BodyIndexOf, v2NodeAddress, v2NodeOf, V2_HOME_GALAXY_ADDRESS } from './address';
import {
  NebulaPoiRegistry,
  generateNebulaInterior,
  isStarFormingNebula,
  nebulaLocalToWorld,
  nebulaOrientationAngles,
  nebulaSeedSalt,
  resolveNebulaPoi,
  selectNebulaLightPockets,
} from './nebula-interior';
import { LY_M } from '../disc';
import { nebulaRecipe } from './recipes';
import { classifyNode, type NebulaMorphology } from './taxonomy';

function findFirstNebulaWithStarForming(seed: string, wantStarForming: boolean): Address {
  for (let i = 1; i < 4000; i += 1) {
    const addr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, i);
    if (classifyNode(seed, addr) !== 'nebula') continue;
    const recipe = nebulaRecipe(seed, addr);
    if (isStarFormingNebula(recipe.morphology) === wantStarForming) {
      return addr;
    }
  }
  throw new Error('Expected at least one matching nebula node');
}

describe('nebula-interior', () => {
  it('populates star-forming nebulae with rich nascent stars and addressable POIs', () => {
    const nebAddr = findFirstNebulaWithStarForming('ugb-0', true);
    const interior = generateNebulaInterior('ugb-0', nebAddr);

    expect(interior.starForming).toBe(true);
    expect(interior.pois.length).toBeGreaterThanOrEqual(10);
    expect(interior.ambientStars.length).toBeGreaterThanOrEqual(80);

    for (let i = 0; i < interior.pois.length; i += 1) {
      const poi = interior.pois[i]!;
      expect(poi.index).toBe(i);
      expect(v2BodyIndexOf(poi.address)).toBe(i);
      expect(sameAddress(v2NodeOf(poi.address)!, nebAddr)).toBe(true);

      const dist = Math.hypot(poi.offsetM.x, poi.offsetM.y, poi.offsetM.z);
      expect(Number.isFinite(dist)).toBe(true);
      expect(dist).toBeLessThanOrEqual(interior.radiusM * 1.1);

      const resolvedPoi = resolveNebulaPoi('ugb-0', poi.address);
      expect(resolvedPoi?.id).toBe(poi.id);

      const sceneDesc = resolveV2Phenomenon('ugb-0', poi.address);
      expect(sceneDesc).not.toBeNull();
      expect(sceneDesc?.name).toBe(poi.name);
    }
  });

  it('keeps non-star-forming nebulae sparser with central/companion POIs only', () => {
    const nebAddr = findFirstNebulaWithStarForming('ugb-0', false);
    const interior = generateNebulaInterior('ugb-0', nebAddr);

    expect(interior.starForming).toBe(false);
    expect(interior.pois.length).toBeGreaterThanOrEqual(2);
    expect(interior.pois.length).toBeLessThanOrEqual(4);
    expect(interior.ambientStars.length).toBeLessThanOrEqual(16);
  });

  it('allows extensible POI providers (for future iconic landmarks) via NebulaPoiRegistry', () => {
    const nebAddr = findFirstNebulaWithStarForming('ugb-0', true);
    const registry = new NebulaPoiRegistry();
    registry.register({
      id: 'horsehead-silhouette-test',
      generate: ({ address, recipe, baseCount }) => [
        {
          id: 'landmark:pillar-alpha',
          index: baseCount,
          address: v2BodyAddress(address, baseCount),
          kind: 'landmark',
          name: 'Pillar Alpha',
          subtitle: 'iconic dust pillar',
          offsetM: { x: recipe.radiusM * 0.25, y: 0, z: 0 },
          radiusM: AU_M * 120,
          color: [0.95, 0.45, 0.25],
          brightness: 0.9,
          size: 1.4,
          tempK: 2200,
        },
      ],
    });

    const base = generateNebulaInterior('ugb-0', nebAddr);
    const extended = generateNebulaInterior('ugb-0', nebAddr, registry);
    expect(extended.pois.length).toBe(base.pois.length + 1);
    const last = extended.pois[extended.pois.length - 1]!;
    expect(last.kind).toBe('landmark');
    expect(last.name).toBe('Pillar Alpha');
    expect(resolveNebulaPoi('ugb-0', last.address, registry)?.name).toBe('Pillar Alpha');
  });

  it('inverts nebula shader orientation accurately with nebulaLocalToWorld', () => {
    const nebAddr = findFirstNebulaWithStarForming('ugb-0', true);
    const salt = nebulaSeedSalt('ugb-0', nebAddr);
    const radiusM = 30 * LY_M;
    const local = { x: -0.27, y: 0.22, z: 0.14 };

    for (const morph of ['diffuse', 'pillars', 'horsehead'] as const) {
      const world = nebulaLocalToWorld(local, radiusM, salt, morph);
      const { yaw, pitch } = nebulaOrientationAngles(salt, morph);
      const nx = world.x / radiusM;
      const ny = world.y / radiusM;
      const nz = world.z / radiusM;
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      const pYaw = { x: nx * cy - nz * sy, y: ny, z: nx * sy + nz * cy };
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);
      const pRot = { x: pYaw.x, y: pYaw.y * cp - pYaw.z * sp, z: pYaw.y * sp + pYaw.z * cp };
      expect(pRot.x).toBeCloseTo(local.x, 6);
      expect(pRot.y).toBeCloseTo(local.y, 6);
      expect(pRot.z).toBeCloseTo(local.z, 6);
    }
  });

  it('selects up to 3 spatially distributed embedded starlight pockets for star-forming and non-star-forming nebulae', () => {
    const sfAddr = findFirstNebulaWithStarForming('ugb-0', true);
    const nsfAddr = findFirstNebulaWithStarForming('ugb-0', false);
    const sfLights = selectNebulaLightPockets('ugb-0', sfAddr);
    const nsfLights = selectNebulaLightPockets('ugb-0', nsfAddr);

    expect(sfLights.length).toBeGreaterThanOrEqual(2);
    expect(sfLights.length).toBeLessThanOrEqual(3);
    for (const l of sfLights) {
      expect(Math.hypot(l.pos.x, l.pos.y, l.pos.z)).toBeLessThanOrEqual(1.85 + 1e-6);
      expect(l.intensity).toBeGreaterThan(0);
      expect(l.radius).toBeGreaterThan(0);
    }
    expect(nsfLights.length).toBeGreaterThanOrEqual(1);
    expect(nsfLights[0]!.pos).toEqual({ x: 0, y: 0, z: 0 });
  });

  it('auto-places co-aligned procedural landmarks and scales ambient stars with radiusLy', () => {
    const findMorph = (morph: NebulaMorphology): Address => {
      for (let i = 1; i < 6000; i += 1) {
        const addr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, i);
        if (classifyNode('ugb-0', addr) !== 'nebula') continue;
        if (nebulaRecipe('ugb-0', addr).morphology === morph) return addr;
      }
      throw new Error(`No procedural nebula found for ${morph}`);
    };

    const pillarsAddr = findMorph('pillars');
    const horseAddr = findMorph('horsehead');
    const pillarsInt = generateNebulaInterior('ugb-0', pillarsAddr);
    const horseInt = generateNebulaInterior('ugb-0', horseAddr);

    expect(pillarsInt.pois[0]?.name).toContain('Pillar I');
    expect(horseInt.pois[0]?.name).toContain('Dark Headland Crest');
    // At least base 90 ambient stars for star-forming complexes.
    expect(pillarsInt.ambientStars.length).toBeGreaterThanOrEqual(90);
    expect(horseInt.ambientStars.length).toBeGreaterThanOrEqual(90);
  });
});
