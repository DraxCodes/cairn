// @ts-nocheck
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteWorldRepository } from '../../../server/sqlite-repository.mjs';
import { isWriteAuthorized } from '../../../server/world-api.mjs';
import { formatAddress, parseAddressOrThrow } from '../../frame/address';
import { DEFAULT_SEED } from '../../state/url-state';
import { LY_M } from '../disc';
import { MPC_M } from '../layout';
import { resolveSystem } from '../authored';
import {
  ACTIVE_WORLD_CACHE,
  ArchetypeRegistry,
  IndexedDbWorldStore,
  isPointInTerritory,
  resolveEntityRootPosition,
  resolveEntityStarSystem,
  resetWorldStoreForTest,
  type CivilizationRecord,
  type ConnectionRecord,
  type CosmicRegion,
  type NetworkRecord,
  type WorldEntity,
} from './index';
import {
  V2_HOME_GALAXY_ADDRESS,
  cellObjects,
  classifyNode,
  objectPositionV2,
  v2NodeName,
} from '../v2';

afterEach(() => {
  resetWorldStoreForTest();
});

const TS = '2026-11-26T00:00:00.000Z';

describe('Layer 2 persistence, cosmic regions, territories, networks & SQLite portability', () => {
  it('supports CRUD, packs, and NDJSON snapshots on SqliteWorldRepository (:memory:)', async () => {
    const repo = new SqliteWorldRepository({ dbPath: ':memory:' });
    try {
      const initialRegions = await repo.listRegions();
      expect(initialRegions.some((r) => r.id === 'local-group')).toBe(true);

      const stRegion: CosmicRegion = {
        id: 'star-trek',
        name: 'Star Trek',
        packId: 'star-trek-canon',
        anchorCell: { cx: 120, cy: 0, cz: 0 },
        entryAddress: 'v2/120.0.0.100000',
        lore: 'Milky Way Quadrant canon.',
        tags: ['sci-fi', 'star-trek'],
        createdAt: TS,
        updatedAt: TS,
      };
      await repo.upsertRegion(stRegion);

      const stSol: WorldEntity = {
        id: 'st-sol',
        address: 'v2/120.0.0.100000.0.500000',
        scope: 'node',
        galaxyAddress: 'v2/120.0.0.100000',
        regionId: 'star-trek',
        packId: 'star-trek-canon',
        kind: 'star-system',
        name: 'Sol',
        templateId: 'sol',
        offsetM: { x: 0, y: 0, z: 0 },
        payload: {
          planetOverrides: { Mars: { atmosphere: 0.72 } },
        },
        renderAsset: {
          kind: 'modular-kitbash',
          uri: '/assets/starfleet/spacedock.glb',
        },
        createdAt: TS,
        updatedAt: TS,
      };
      await repo.upsertEntity(stSol);

      const fedCiv: CivilizationRecord = {
        id: 'united-federation',
        name: 'United Federation of Planets',
        regionId: 'star-trek',
        packId: 'star-trek-canon',
        era: '24th Century',
        alignment: 'diplomatic',
        kardashev: 2,
        techStyle: 'hard-scifi',
        homeAddress: stSol.address,
        territories: [
          {
            kind: 'disc-wedge',
            galaxyAddress: 'v2/120.0.0.100000',
            startAngleRad: -0.4,
            endAngleRad: 1.2,
            innerRadiusFraction: 0.2,
            outerRadiusFraction: 0.75,
            label: 'Alpha / Beta Quadrant Border',
          },
          {
            kind: 'sphere',
            galaxyAddress: 'v2/120.0.0.100000',
            centerM: { x: 0, y: 0, z: 0 },
            radiusM: 8000 * LY_M,
            label: 'Core Federation Space',
          },
        ],
        installations: [stSol.address],
        createdAt: TS,
        updatedAt: TS,
      };
      await repo.upsertCivilization(fedCiv);

      const bajoranWormhole: ConnectionRecord = {
        id: 'bajoran-wormhole',
        name: 'Bajoran Wormhole',
        packId: 'star-trek-canon',
        kind: 'wormhole',
        fromAddress: 'v2/120.0.0.100000.0.500010',
        toAddress: 'v2/120.0.0.100000.2.500099',
        bidirectional: true,
        travelSeconds: 45,
        createdAt: TS,
        updatedAt: TS,
      };
      await repo.upsertConnection(bajoranWormhole);

      const gateNet: NetworkRecord = {
        id: 'stargate-mw',
        name: 'Milky Way Stargate Network',
        packId: 'star-trek-canon',
        kind: 'stargate',
        regionId: 'star-trek',
        createdAt: TS,
        updatedAt: TS,
      };
      await repo.upsertNetwork(gateNet, [
        {
          id: 'sg-earth',
          networkId: gateNet.id,
          address: stSol.address,
          code: 'EARTH-TAURI',
          label: 'Tau-ri',
          tier: 7,
          createdAt: TS,
          updatedAt: TS,
        },
      ]);

      const pack = await repo.exportPack('star-trek-canon');
      expect(pack.regions.length).toBe(1);
      expect(pack.entities[0]?.renderAsset?.kind).toBe('modular-kitbash');
      expect(pack.civilizations[0]?.territories.length).toBe(2);
      expect(pack.connections.length).toBe(1);
      expect(pack.networks.length).toBe(1);
      expect(pack.networkMembers.length).toBe(1);

      const ndjson = await repo.exportSnapshotNdjson();
      const targetRepo = new SqliteWorldRepository({ dbPath: ':memory:' });
      try {
        const res = await targetRepo.importSnapshotNdjson(ndjson);
        expect(res.imported).toBeGreaterThanOrEqual(5);
        const restored = await targetRepo.getEntityByAddress(stSol.address);
        expect(restored?.templateId).toBe('sol');
        expect(restored?.renderAsset?.uri).toBe('/assets/starfleet/spacedock.glb');
      } finally {
        targetRepo.close();
      }
    } finally {
      repo.close();
    }
  });

  it('resolves IndexedDbWorldStore fallback, anchor-relative galaxies, templates & territories', async () => {
    const store = new IndexedDbWorldStore(false);
    const sgRegion: CosmicRegion = {
      id: 'stargate',
      name: 'Stargate',
      packId: 'stargate',
      anchorCell: { cx: -200, cy: 0, cz: 0 },
      entryAddress: 'v2/-200.0.0.100000',
      createdAt: TS,
      updatedAt: TS,
    };
    await store.upsertRegion(sgRegion);
    const pegasus: WorldEntity = {
      id: 'sg-pegasus',
      address: 'v2/-200.0.0.100001',
      scope: 'intergalactic',
      regionId: 'stargate',
      packId: 'stargate',
      kind: 'galaxy',
      name: 'Pegasus',
      coord: { anchorRelativeMpc: { x: 0.92, y: 0, z: 0 } },
      payload: { radiusM: 2.2e20 },
      createdAt: TS,
      updatedAt: TS,
    };
    await store.upsertEntity(pegasus);

    ACTIVE_WORLD_CACHE.setRegions(await store.listRegions());
    ACTIVE_WORLD_CACHE.setIntergalacticEntities([pegasus]);

    const pegasusAddr = parseAddressOrThrow(pegasus.address);
    const pos = objectPositionV2(DEFAULT_SEED, pegasusAddr);
    expect(pos).not.toBeNull();
    expect(pos!.x).toBeCloseTo(-200 * 4 * MPC_M + 0.92 * MPC_M, -15);
    expect(
      cellObjects(DEFAULT_SEED, -200, 0, 0).some((o) => formatAddress(o.address) === pegasus.address),
    ).toBe(true);

    const regionMap = new Map([[sgRegion.id, sgRegion]]);
    expect(resolveEntityRootPosition(pegasus, regionMap)).toEqual(pos);

    const templatedSol: WorldEntity = {
      id: 'sg-sol',
      address: 'v2/0.0.0.0.0.500001',
      scope: 'node',
      galaxyAddress: formatAddress(V2_HOME_GALAXY_ADDRESS),
      regionId: 'stargate',
      packId: 'stargate',
      kind: 'star-system',
      name: 'Sol',
      templateId: 'sol',
      offsetM: { x: 100 * LY_M, y: 0, z: 0 },
      payload: { planetOverrides: { Mars: { atmosphere: 0.55 } } },
      createdAt: TS,
      updatedAt: TS,
    };
    const resolvedSys = resolveEntityStarSystem(templatedSol)!;
    expect(resolvedSys.planets.length).toBe(8);
    expect(resolvedSys.planets.find((p) => p.name === 'Mars')?.atmosphere).toBe(0.55);

    ACTIVE_WORLD_CACHE.setGalaxyEntities(formatAddress(V2_HOME_GALAXY_ADDRESS), [templatedSol]);
    const stargateSolAddr = parseAddressOrThrow(templatedSol.address);
    expect(classifyNode(DEFAULT_SEED, stargateSolAddr)).toBe('star-system');
    expect(v2NodeName(DEFAULT_SEED, stargateSolAddr, 'star-system')).toBe('Sol · Stargate');
    expect(resolveSystem(DEFAULT_SEED, stargateSolAddr).planets.length).toBe(8);

    // Territory checks (disc-wedge & sphere)
    expect(
      isPointInTerritory(
        {
          kind: 'disc-wedge',
          galaxyAddress: 'v2/0.0.0.0',
          startAngleRad: 0,
          endAngleRad: Math.PI / 2,
          innerRadiusFraction: 0.2,
          outerRadiusFraction: 0.8,
        },
        { x: 0, y: 0, z: 0 },
        { angleRad: Math.PI / 4, rNorm: 0.5 },
      ),
    ).toBe(true);
    expect(
      isPointInTerritory(
        { kind: 'sphere', centerM: { x: 0, y: 0, z: 0 }, radiusM: 500 * LY_M },
        { x: 100 * LY_M, y: 0, z: 0 },
      ),
    ).toBe(true);
  });

  it('gates server writes via CAIRN_WRITE_TOKEN and separates shipped vs local archetypes', () => {
    expect(isWriteAuthorized({}, { writeToken: 'secret-123' }).ok).toBe(false);
    expect(
      isWriteAuthorized({ authorization: 'Bearer wrong' }, { writeToken: 'secret-123' }).ok,
    ).toBe(false);
    expect(
      isWriteAuthorized({ authorization: 'Bearer secret-123' }, { writeToken: 'secret-123' }).ok,
    ).toBe(true);

    const reg = new ArchetypeRegistry();
    reg.register({
      id: 'local-forerunner',
      name: 'Forerunner Hub',
      packId: 'halo',
      scope: 'local',
      kind: 'megastructure',
      weight: 1,
      spec: { kind: 'megastructure', megaStyle: 'forerunner' },
      createdAt: TS,
      updatedAt: TS,
    });
    expect(reg.pickForAddress(DEFAULT_SEED, V2_HOME_GALAXY_ADDRESS, 'megastructure', false)).toBeNull();
    expect(reg.pickForAddress(DEFAULT_SEED, V2_HOME_GALAXY_ADDRESS, 'megastructure', true)?.id).toBe(
      'local-forerunner',
    );
  });
});
