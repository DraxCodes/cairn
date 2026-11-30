import { describe, expect, it } from 'vitest';
import { parseAddressOrThrow, type Address } from '../frame/address';
import {
  ACTIVE_WORLD_CACHE,
  type WorldEntity,
} from '../universe/persistence';
import { DEFAULT_CATALOG_REGISTRY, type CatalogNodeEntry } from '../universe/catalog';
import {
  V2_HOME_GALAXY_ADDRESS,
  V2_SOL_ADDRESS,
  classifyIntergalactic,
  classifyNode,
  galaxyRecipe,
  generateNebulaInterior,
  nebulaRecipe,
  supernovaRecipe,
  v2NodeAddress,
  v2ObjectAddress,
  v2SmbhAddress,
  type IntergalacticKind,
  type NodeKind,
} from '../universe/v2';
import {
  NEBULA_MORPHOLOGY_CODE,
  NEBULA_SUBKIND_BOK_GLOBULE,
  NEBULA_SUBKIND_HERBIG_HARO,
  NEBULA_SUBKIND_LANDMARK_ANCHOR,
  PHENOMENON_FLOATS,
  approachDescriptorForStarSystem,
  applyPhenomenonAreaBudget,
  deduplicateStaticNebulae,
  defaultPhenomenonCamera,
  isPhenomenonInFrustum,
  phenomenonMaxVisibleDistM,
  phenomenonScreenAreaFrac,
  resolveV2Phenomenon,
  selectBudgetedPhenomena,
  writePhenomenonUniform,
  type V2PhenomenonDescriptor,
} from './v2-phenomenon-scene';
import { LY_M } from '../universe/disc';

function findNodeOfKind(kind: NodeKind) {
  for (let i = 1; i < 4000; i += 1) {
    const addr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, i);
    if (classifyNode('ugb-0', addr) === kind) return addr;
  }
  throw new Error(`No node found for kind ${kind}`);
}

function findIntergalacticOfKind(kind: IntergalacticKind) {
  for (let i = 1; i < 1000; i += 1) {
    const addr = v2ObjectAddress(i, -i, 2, 0);
    if (classifyIntergalactic('ugb-0', addr) === kind) return addr;
  }
  throw new Error(`No intergalactic object found for kind ${kind}`);
}

describe('v2-phenomenon-scene', () => {
  it('returns null for galaxies and star systems', () => {
    expect(resolveV2Phenomenon('ugb-0', V2_HOME_GALAXY_ADDRESS)).toBeNull();
    expect(resolveV2Phenomenon('ugb-0', V2_SOL_ADDRESS)).toBeNull();
  });

  it('resolves descriptors and packs finite uniforms for all 5 phenomenon kinds', () => {
    const addresses = [
      findNodeOfKind('nebula'),
      findNodeOfKind('black-hole'),
      findNodeOfKind('supernova'),
      findNodeOfKind('rogue-star'),
      findNodeOfKind('rogue-planet'),
      findNodeOfKind('megastructure'),
      v2SmbhAddress(V2_HOME_GALAXY_ADDRESS),
      findIntergalacticOfKind('rogue-star'),
      findIntergalacticOfKind('black-hole'),
      findIntergalacticOfKind('megastructure'),
    ];

    const buf = new Float32Array(PHENOMENON_FLOATS);
    for (const addr of addresses) {
      const desc = resolveV2Phenomenon('ugb-0', addr);
      expect(desc).not.toBeNull();
      expect(desc!.name.length).toBeGreaterThan(0);
      expect(desc!.subtitle.length).toBeGreaterThan(0);
      expect(desc!.radiusM).toBeGreaterThan(0);

      const cam = defaultPhenomenonCamera(desc!);
      writePhenomenonUniform(buf, desc!, cam, 16 / 9, 123.4);
      for (let i = 0; i < PHENOMENON_FLOATS; i += 1) {
        expect(Number.isFinite(buf[i]!)).toBe(true);
      }
      expect(buf[19]).toBe(1);
    }
  });

  it('returns null for the v2 root, a cell and a sector', () => {
    const root: Address = { version: 2, levels: [] };
    const cell: Address = { version: 2, levels: [0, 0, 0] };
    const sector: Address = { version: 2, levels: [0, 0, 0, 0, 0] };

    expect(resolveV2Phenomenon('ugb-0', root)).toBeNull();
    expect(resolveV2Phenomenon('ugb-0', cell)).toBeNull();
    expect(resolveV2Phenomenon('ugb-0', sector)).toBeNull();
  });

  it('reaches all 5 megastructure kinds with distinct subkind codes and finite uniforms', () => {
    // Megastructures are ~1% of intergalactic objects and the kind is uniform over the five
    // variants, so a deterministic scan of object addresses collects every variant in a
    // few thousand megastructures. The cap keeps the scan bounded if the generator changes.
    const found = new Map<number, V2PhenomenonDescriptor>();
    for (let i = 1; i < 200_000 && found.size < 5; i += 1) {
      const desc = resolveV2Phenomenon('ugb-0', v2ObjectAddress(i, -i, i * 3, 0));
      if (desc?.kind === 'megastructure' && !found.has(desc.subkindCode)) {
        found.set(desc.subkindCode, desc);
      }
    }

    expect([...found.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);

    const buf = new Float32Array(PHENOMENON_FLOATS);
    for (const [code, desc] of found) {
      expect(desc.subkindCode).toBe(code);
      expect(desc.name.length).toBeGreaterThan(0);
      expect(desc.subtitle.length).toBeGreaterThan(0);
      expect(desc.radiusM).toBeGreaterThan(0);

      const cam = defaultPhenomenonCamera(desc);
      writePhenomenonUniform(buf, desc, cam, 16 / 9, 123.4);
      for (let i = 0; i < PHENOMENON_FLOATS; i += 1) {
        expect(Number.isFinite(buf[i]!)).toBe(true);
      }
      // KIND_CODE.megastructure === 4, camera_up_subkind carries the megastructure variant.
      expect(buf[23]).toBe(4);
      expect(buf[27]).toBe(code);
    }
  });

  it('offsets the phenomenon centre when packing approach uniforms', () => {
    const desc = resolveV2Phenomenon('ugb-0', findNodeOfKind('nebula'))!;
    const offset = { x: desc.radiusM * 50, y: -desc.radiusM * 12, z: desc.radiusM * 8 };
    const cam = {
      x: offset.x + desc.radiusM * 4,
      y: offset.y + desc.radiusM * 1.5,
      z: offset.z - desc.radiusM * 3,
      yaw: 0.2,
      pitch: -0.1,
      target: { x: 0, y: 0, z: 0 },
    };
    const buf = new Float32Array(PHENOMENON_FLOATS);
    writePhenomenonUniform(buf, desc, cam, 16 / 9, 42, 0.75, offset);

    expect(buf[16]).toBeCloseTo(4, 4);
    expect(buf[17]).toBeCloseTo(1.5, 4);
    expect(buf[18]).toBeCloseTo(-3, 4);
    expect(buf[19]).toBe(1);
    expect(buf[35]).toBeCloseTo(0.75, 5);
  });

  it('builds a star-system approach descriptor matching the orrery host star', () => {
    const desc = approachDescriptorForStarSystem('ugb-0', V2_SOL_ADDRESS);
    expect(desc).not.toBeNull();
    expect(desc!.kind).toBe('rogue-star');
    expect(desc!.name).toBe('Sol');
    expect(desc!.radiusM).toBeGreaterThan(0);
    expect(Number.isFinite(desc!.radiusM)).toBe(true);
  });

  it('wraps huge epoch timestamps cleanly into [0, 4096) to preserve float32 shader precision', () => {
    const desc = resolveV2Phenomenon('ugb-0', findNodeOfKind('supernova'))!;
    const cam = defaultPhenomenonCamera(desc);
    const buf = new Float32Array(PHENOMENON_FLOATS);
    writePhenomenonUniform(buf, desc, cam, 16 / 9, 850_000_000.25);
    expect(buf[28]).toBeGreaterThanOrEqual(0);
    expect(buf[28]).toBeLessThan(4096);
    expect(Math.abs((buf[28]! % 1) - 0.25)).toBeLessThan(1e-3);
  });

  it('deduplicates procedural nebulae statically while preserving all landmarks and non-nebula nodes', () => {
    const items = [
      { id: 'proc-close-to-landmark', kind: 'nebula', x: 10, y: 0, z: 0, landmark: false },
      { id: 'lm-1', kind: 'nebula', x: 0, y: 0, z: 0, landmark: true },
      { id: 'lm-2', kind: 'nebula', x: 20, y: 0, z: 0, landmark: true },
      { id: 'sn-close', kind: 'supernova', x: 5, y: 0, z: 0, landmark: false },
      { id: 'proc-kept-1', kind: 'nebula', x: 200, y: 0, z: 0, landmark: false },
      { id: 'proc-dup', kind: 'nebula', x: 230, y: 10, z: 0, landmark: false },
      { id: 'proc-kept-2', kind: 'nebula', x: 350, y: 0, z: 0, landmark: false },
    ];
    const kept = deduplicateStaticNebulae(items, 95).map((x) => x.id);
    // Landmarks (lm-1, lm-2) are preserved regardless of proximity, and proc-close-to-landmark is
    // deterministically pruned even though it appeared earlier in input order.
    expect(kept).toEqual(['lm-1', 'lm-2', 'sn-close', 'proc-kept-1', 'proc-kept-2']);
  });

  it('culls off-screen phenomena conservatively while always keeping immersed nebulae', () => {
    const tanHalfFovY = Math.tan(Math.PI / 6); // 60° vertical FOV
    const aspect = 1.6;
    // Dead ahead
    expect(isPhenomenonInFrustum(0, 0, 1000, 1000, 50, tanHalfFovY, aspect)).toBe(true);
    // Grazing right frustum edge: 1000 * tan(30°) * 1.6 = ~923.76; sphere radius 50 intersects 960
    expect(isPhenomenonInFrustum(960, 0, 1000, 1386, 50, tanHalfFovY, aspect)).toBe(true);
    // Strictly outside right frustum plane
    expect(isPhenomenonInFrustum(1200, 0, 1000, 1562, 50, tanHalfFovY, aspect)).toBe(false);
    // Strictly outside top frustum plane
    expect(isPhenomenonInFrustum(0, 900, 1000, 1345, 50, tanHalfFovY, aspect)).toBe(false);
    // Strictly behind camera
    expect(isPhenomenonInFrustum(0, 0, -200, 200, 50, tanHalfFovY, aspect)).toBe(false);
    // Behind-facing vector but immersed inside boundRadiusM * 1.85 -> never culled
    expect(isPhenomenonInFrustum(0, 0, -60, 60, 50, tanHalfFovY, aspect)).toBe(true);
  });

  it('selects closest phenomena first and fades smoothly to zero at the budget cutoff', () => {
    const makeItems = (d1: number, d2: number, d3: number) => [
      { id: 'far', dist: d3, opacity: 0.9 },
      { id: 'mid', dist: d2, opacity: 0.9 },
      { id: 'near', dist: d1, opacity: 0.9 },
      { id: 'flight', dist: 5000, opacity: 1.0, alwaysVisible: true },
    ];
    // Budget of 3: keeps 'flight' (alwaysVisible) + 2 closest ('near', 'mid'); 'far' is excluded.
    const justInside = selectBudgetedPhenomena(makeItems(100, 990, 1000), 3);
    expect(justInside.map((x) => x.id)).toEqual(['flight', 'near', 'mid']);
    // 'flight' keeps full opacity even though dist === 5000 > budgetCutoff (1000)
    expect(justInside[0]!.opacity).toBeCloseTo(1.0, 5);
    // 'near' is well below fadeStart (650), so opacity stays unattenuated
    expect(justInside[1]!.opacity).toBeCloseTo(0.9, 5);
    // 'mid' at dist=990 just inside cutoff=1000 is faded smoothly near zero (no full-brightness pop)
    expect(justInside[2]!.opacity).toBeGreaterThan(0);
    expect(justInside[2]!.opacity).toBeLessThan(0.01);

    // Crossing the boundary slightly deeper (mid enters more clearly into view) stays continuous
    const slightlyCloser = selectBudgetedPhenomena(makeItems(100, 950, 1000), 3);
    expect(slightlyCloser[2]!.opacity).toBeGreaterThan(justInside[2]!.opacity);
    expect(slightlyCloser[2]!.opacity).toBeLessThan(0.1);
  });

  it('keeps compact remnants sub-resolution beyond 480 ly and caps screen overdraw area', () => {
    const planetaryMax = phenomenonMaxVisibleDistM({
      kind: 'nebula',
      subkindCode: 2,
      radiusM: 3 * LY_M,
    });
    const snMax = phenomenonMaxVisibleDistM({
      kind: 'supernova',
      subkindCode: 0,
      radiusM: 6 * LY_M,
    });
    const diffuseMax = phenomenonMaxVisibleDistM({
      kind: 'nebula',
      subkindCode: 0,
      radiusM: 25 * LY_M,
    });
    expect(planetaryMax).toBeLessThanOrEqual(480 * LY_M);
    expect(snMax).toBeLessThanOrEqual(480 * LY_M);
    expect(diffuseMax).toBeLessThanOrEqual(2200 * LY_M);
    expect(diffuseMax).toBeGreaterThan(planetaryMax);

    expect(phenomenonScreenAreaFrac(100, 100, 0.577, 1.77)).toBe(1);
    const items = [
      { dist: 100, opacity: 1.0, areaFrac: 0.9 },
      { dist: 200, opacity: 1.0, areaFrac: 0.9 },
      { dist: 300, opacity: 1.0, areaFrac: 0.9 },
    ];
    const budgeted = applyPhenomenonAreaBudget(items, 1.5);
    expect(budgeted.length).toBe(2);
    expect(budgeted[1]!.opacity).toBeCloseTo((1.5 - 0.9) / 0.9, 4);

    // Enclosing alwaysVisible entry keeps full opacity while counting its area against extras.
    const withParent = [
      { dist: 50, opacity: 1.0, alwaysVisible: true, areaFrac: 1.0 },
      { dist: 150, opacity: 1.0, areaFrac: 0.8 },
      { dist: 300, opacity: 1.0, areaFrac: 0.9 },
    ];
    const parentBudgeted = applyPhenomenonAreaBudget(withParent, 1.5);
    expect(parentBudgeted.length).toBe(2);
    expect(parentBudgeted[0]!.opacity).toBe(1.0);
    expect(parentBudgeted[1]!.opacity).toBeCloseTo((1.5 - 1.0) / 0.8, 4);
  });

  it('honors Layer 2 payload.radiusLy for OpenNGC nebulae and SNRs and diversifies templates', () => {
    const makeEntity = (
      id: string,
      address: string,
      kind: 'nebula' | 'supernova',
      payload: Record<string, unknown>,
    ): WorldEntity => ({
      id,
      address,
      scope: 'node',
      galaxyAddress: 'v2/0.0.0.0',
      cellKey: null,
      regionId: 'local-group',
      packId: 'openngc',
      kind,
      name: id,
      payload,
      meta: {},
      createdAt: '2026-11-28T00:00:00Z',
      updatedAt: '2026-11-28T00:00:00Z',
    });

    const pnAddr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, 400_901);
    const diffAddrA = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 1, 400_902);
    const diffAddrB = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 2, 400_903);
    const snrAddr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 3, 400_904);

    try {
      ACTIVE_WORLD_CACHE.setGalaxyEntities('v2/0.0.0.0', [
        makeEntity('openngc-pn-test', 'v2/0.0.0.0.0.400901', 'nebula', {
          radiusLy: 0.3,
          nebulaRecipe: { morphology: 'planetary', cavityRadius: 0.38, gasDensity: 1.25, dustDensity: 0.25 },
        }),
        makeEntity('openngc-diff-a', 'v2/0.0.0.0.1.400902', 'nebula', {
          radiusLy: 84.6,
          nebulaRecipe: { morphology: 'diffuse', cavityRadius: 0.24, gasDensity: 1.35, dustDensity: 0.95 },
        }),
        makeEntity('openngc-diff-b', 'v2/0.0.0.0.2.400903', 'nebula', {
          radiusLy: 18.2,
          nebulaRecipe: { morphology: 'diffuse', cavityRadius: 0.24, gasDensity: 1.35, dustDensity: 0.95 },
        }),
        makeEntity('openngc-snr-test', 'v2/0.0.0.0.3.400904', 'supernova', {
          radiusLy: 37.76,
          supernovaRecipe: { phase: 0.58, coreColor: [0.82, 0.94, 1], shellColor: [0.38, 0.84, 1] },
        }),
      ]);

      const pnRec = nebulaRecipe('ugb-0', pnAddr);
      const diffA = nebulaRecipe('ugb-0', diffAddrA);
      const diffB = nebulaRecipe('ugb-0', diffAddrB);
      const snrRec = supernovaRecipe('ugb-0', snrAddr);

      expect(pnRec.radiusM / LY_M).toBeCloseTo(0.3, 4);
      expect(diffA.radiusM / LY_M).toBeCloseTo(84.6, 4);
      expect(diffB.radiusM / LY_M).toBeCloseTo(18.2, 4);
      expect(snrRec.radiusM / LY_M).toBeCloseTo(37.76, 4);
      expect(diffA.innerColor).not.toEqual(diffB.innerColor);

      const desc = resolveV2Phenomenon('ugb-0', diffAddrA)!;
      const buf = new Float32Array(PHENOMENON_FLOATS);
      writePhenomenonUniform(buf, desc, defaultPhenomenonCamera(desc), 16 / 9, 0);
      expect(buf[39]).toBeCloseTo(84.6, 2);
    } finally {
      ACTIVE_WORLD_CACHE.clear();
    }
  });

  it('scales visibility horizon for giant complexes/SNRs and suppresses non-curated duplicates over curated landmarks', () => {
    const velaMax = phenomenonMaxVisibleDistM({
      kind: 'supernova',
      subkindCode: 0,
      radiusM: 50 * LY_M,
    });
    const carinaMax = phenomenonMaxVisibleDistM({
      kind: 'nebula',
      subkindCode: 0,
      radiusM: 110 * LY_M,
    });
    const ngc206Max = phenomenonMaxVisibleDistM({
      kind: 'nebula',
      subkindCode: 0,
      radiusM: 2000 * LY_M,
    });
    expect(velaMax).toBeCloseTo(2100 * LY_M, -15);
    expect(carinaMax).toBeCloseTo(3960 * LY_M, -15);
    expect(ngc206Max).toBeGreaterThan(6000 * LY_M);

    const items = [
      { id: 'openngc-rosette', kind: 'nebula', x: 108 * LY_M, y: 0, z: 0, landmark: true, curated: false, radiusM: 59.3 * LY_M },
      { id: 'curated-rosette', kind: 'nebula', x: 0, y: 0, z: 0, landmark: true, curated: true, radiusM: 65 * LY_M },
      { id: 'openngc-far', kind: 'nebula', x: 400 * LY_M, y: 0, z: 0, landmark: true, curated: false, radiusM: 20 * LY_M },
    ];
    const kept = deduplicateStaticNebulae(items, 260 * LY_M).map((x) => x.id);
    expect(kept).toEqual(['curated-rosette', 'openngc-far']);
  });

  it('packs 100-float light pocket, volumeBoxGain, and hero atlas uniforms and resolves dedicated POI subkinds 12, 13, and 14', () => {
    const nebAddr = findNodeOfKind('nebula');
    const desc = resolveV2Phenomenon('ugb-0', nebAddr)!;
    const buf = new Float32Array(PHENOMENON_FLOATS);
    expect(PHENOMENON_FLOATS).toBe(100);
    writePhenomenonUniform(buf, desc, defaultPhenomenonCamera(desc), 16 / 9, 12.5);
    for (let i = 0; i < PHENOMENON_FLOATS; i += 1) {
      expect(Number.isFinite(buf[i]!)).toBe(true);
    }
    expect(desc.lights?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(buf[55]).toBeGreaterThan(0);
    expect(buf[72]).toBe(0);
    expect(buf[75]).toBe(0);

    // When volumeHeroMeta is omitted, slots 76..95 are 0 and 96..99 carry finite default primaryLightDir.
    for (let i = 76; i <= 95; i++) {
      expect(buf[i]).toBe(0);
    }
    expect(Number.isFinite(buf[96]!)).toBe(true);
    expect(Number.isFinite(buf[97]!)).toBe(true);
    expect(Number.isFinite(buf[98]!)).toBe(true);
    expect(Number.isFinite(buf[99]!)).toBe(true);

    // When volumeHeroMeta is passed with 2 heroes, heroTileSize: 128, and primaryLightDir: [0.1, 0.9, 0.4, 1],
    // slots 76..99 pack exact expected hero metadata and primaryLightDir.
    const heroMeta = {
      heroTileSize: 128,
      primaryLightDir: [0.1, 0.9, 0.4, 1] as const,
      heroes: [
        {
          centerX: 0.1,
          centerY: 0.2,
          centerZ: 0.3,
          halfExtentX: 0.4,
          halfExtentY: 0.5,
          halfExtentZ: 0.6,
          tileUMin: 0.0,
          tileUMax: 0.5,
          gain: 1.2,
        },
        {
          centerX: -0.1,
          centerY: -0.2,
          centerZ: -0.3,
          halfExtentX: 0.3,
          halfExtentY: 0.3,
          halfExtentZ: 0.3,
          tileUMin: 0.5,
          tileUMax: 1.0,
          gain: 1.5,
        },
      ],
    };
    writePhenomenonUniform(buf, desc, defaultPhenomenonCamera(desc), 16 / 9, 12.5, 1, undefined, undefined, undefined, heroMeta);
    expect(buf[76]).toBeCloseTo(0.1, 5);
    expect(buf[79]).toBeCloseTo(1.2, 5);
    expect(buf[80]).toBeCloseTo(0.4, 5);
    expect(buf[83]).toBeCloseTo(0.0, 5);
    expect(buf[84]).toBeCloseTo(-0.1, 5);
    expect(buf[87]).toBeCloseTo(1.5, 5);
    expect(buf[91]).toBeCloseTo(0.5, 5);
    expect(buf[92]).toBeCloseTo(0.5, 5); // tileUMax0
    expect(buf[93]).toBeCloseTo(1.0, 5); // tileUMax1
    expect(buf[94]).toBe(2); // heroCount
    expect(buf[95]).toBeCloseTo(0.5 / 128, 5); // halfTexel
    expect(buf[96]).toBeCloseTo(0.1, 5);
    expect(buf[97]).toBeCloseTo(0.9, 5);
    expect(buf[98]).toBeCloseTo(0.4, 5);
    expect(buf[99]).toBeCloseTo(1.0, 5);

    // Explicit baked volume bounding extents & emission gain pack into slots 72..75.
    writePhenomenonUniform(buf, desc, defaultPhenomenonCamera(desc), 16 / 9, 12.5, 1, undefined, undefined, [1.38, 1.38, 0.78, 2.45]);
    expect(buf[72]).toBeCloseTo(1.38, 5);
    expect(buf[73]).toBeCloseTo(1.38, 5);
    expect(buf[74]).toBeCloseTo(0.78, 5);
    expect(buf[75]).toBeCloseTo(2.45, 5);

    // Non-light phenomenon zeroes out unused pocket slots.
    const bhAddr = findNodeOfKind('black-hole');
    const bhDesc = resolveV2Phenomenon('ugb-0', bhAddr)!;
    writePhenomenonUniform(buf, bhDesc, defaultPhenomenonCamera(bhDesc), 16 / 9, 12.5);
    expect(buf[55]).toBe(0);

    // Find a star-forming nebula with bok-globule / herbig-haro / pillars landmarks.
    let foundGlobule = false;
    let foundHh = false;
    let foundLandmark = false;
    for (let i = 1; i < 4000 && !(foundGlobule && foundHh && foundLandmark); i += 1) {
      const addr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, i);
      if (classifyNode('ugb-0', addr) !== 'nebula') continue;
      const interior = generateNebulaInterior('ugb-0', addr);
      for (const poi of interior.pois) {
        if (poi.kind === 'bok-globule' && !foundGlobule) {
          const pd = resolveV2Phenomenon('ugb-0', poi.address)!;
          expect(pd.subkindCode).toBe(NEBULA_SUBKIND_BOK_GLOBULE);
          foundGlobule = true;
        } else if (poi.kind === 'herbig-haro' && !foundHh) {
          const pd = resolveV2Phenomenon('ugb-0', poi.address)!;
          expect(pd.subkindCode).toBe(NEBULA_SUBKIND_HERBIG_HARO);
          foundHh = true;
        } else if (poi.kind === 'landmark' && !foundLandmark) {
          const pd = resolveV2Phenomenon('ugb-0', poi.address)!;
          expect(pd.subkindCode).toBe(NEBULA_SUBKIND_LANDMARK_ANCHOR);
          const cam = defaultPhenomenonCamera(pd);
          expect(cam.yaw).toBeCloseTo(pd.parentMorphologyCode === 7 ? 0.14 : 0.36, 4);
          expect(cam.pitch).toBeCloseTo(pd.parentMorphologyCode === 7 ? -0.06 : -0.18, 4);
          foundLandmark = true;
        }
      }
    }
    expect(foundGlobule).toBe(true);
    expect(foundHh).toBe(true);
    expect(foundLandmark).toBe(true);
  });

  it('aligns b33-horsehead camera framing, catalog POIs, and primary ionizing light pocket', () => {
    const horseheadEntry: CatalogNodeEntry = {
      id: 'b33-horsehead',
      nodeIndex: 100005,
      kind: 'nebula',
      name: 'Horsehead Nebula (B33 / IC 434)',
      subtitle: 'IC 434 ionization wall & dark headland · Orion',
      coord: { galactic: { lDeg: 206.95, bDeg: -16.79, distanceLy: 1375 } },
      radiusLy: 58,
      renderAsset: { kind: 'nebula-volume', uri: '/assets/packs/cairn-real-world/nebulae/b33-horsehead.cvol' },
      nebulaRecipe: {
        morphology: 'horsehead',
        cavityRadius: 0.16,
        gasDensity: 1.38,
        dustDensity: 1.55,
        noiseScale: 2.35,
        warpStrength: 0.88,
        innerColor: [0.98, 0.36, 0.48],
        midColor: [0.88, 0.16, 0.32],
        outerColor: [0.36, 0.08, 0.16],
      },
      pois: [
        { name: 'Barnard 33 · Horsehead Crest', subtitle: 'monumental dark dust headland · 4.5 ly', kind: 'landmark', localOffset: { x: 0, y: 0, z: 0 }, radiusLy: 4.5, color: [0.96, 0.36, 0.44] },
        { name: 'NGC 2023 · Blue Reflection Nebula', subtitle: 'HD 37903 reflection cavern', kind: 'ob-star', localOffset: { x: -0.26, y: -0.24, z: 0.06 }, radiusAu: 0.45, tempK: 22000, color: [0.46, 0.78, 1.0], brightness: 0.98, size: 1.48, lightRadius: 0.42, lightIntensity: 1.4 },
        { name: 'Sigma Orionis · Ionizing System', subtitle: 'O9.5V multiple star · IC 434 front', kind: 'stellar-nursery-core', localOffset: { x: 0.16, y: 0.64, z: 0.16 }, radiusAu: 0.65, tempK: 34000, color: [0.82, 0.9, 1.0], brightness: 1.0, size: 1.55, lightRadius: 0.78, lightIntensity: 1.45 },
        { name: 'NGC 2024 · Flame Nebula', subtitle: 'fiery emission cavity & dark branching dust tree', kind: 'landmark', localOffset: { x: -0.74, y: -0.08, z: 0.02 }, radiusLy: 20.0, color: [1.0, 0.62, 0.34], lightRadius: 0.46, lightIntensity: 1.3 },
        { name: 'Alnitak (Zeta Orionis)', subtitle: 'O9.5Ib ionizing supergiant · Orion Belt', kind: 'ob-star', localOffset: { x: -0.52, y: 0.24, z: 0.14 }, radiusAu: 0.72, tempK: 29500, color: [0.7, 0.88, 1.0], brightness: 1.0, size: 1.6, lightRadius: 0.62, lightIntensity: 1.75 },
      ],
    };
    const galRecipe = galaxyRecipe('ugb-0', V2_HOME_GALAXY_ADDRESS);
    DEFAULT_CATALOG_REGISTRY.clear();
    DEFAULT_CATALOG_REGISTRY.registerGalaxyNodes(V2_HOME_GALAXY_ADDRESS, [horseheadEntry], {
      radiusM: galRecipe.radiusM,
      orientation: galRecipe.orientation,
    });
    try {
      const addr = parseAddressOrThrow('v2/0.0.0.0.2.100005');
      const desc = resolveV2Phenomenon('ugb-0', addr)!;
      expect(desc).not.toBeNull();
      expect(desc.subkindCode).toBe(NEBULA_MORPHOLOGY_CODE.horsehead);
      expect(desc.radiusM).toBeCloseTo(58 * LY_M, 2);

      const cam = defaultPhenomenonCamera(desc);
      const camDistM = Math.hypot(cam.x - cam.target.x, cam.y - cam.target.y, cam.z - cam.target.z);
      expect(camDistM / LY_M).toBeCloseTo(258.1, 3);

      const interior = generateNebulaInterior('ugb-0', addr);
      expect(interior.pois.length).toBeGreaterThanOrEqual(5);
      const b33 = interior.pois[0]!;
      const flame = interior.pois[3]!;
      const alnitak = interior.pois[4]!;
      expect(b33.name).toContain('Barnard 33');
      expect(b33.kind).toBe('landmark');
      expect(Math.hypot(b33.offsetM.x, b33.offsetM.y, b33.offsetM.z)).toBeCloseTo(0, 3);
      expect(b33.radiusM / LY_M).toBeCloseTo(4.5, 4);

      expect(flame.name).toContain('Flame Nebula');
      expect(flame.kind).toBe('landmark');
      expect(flame.radiusM / LY_M).toBeCloseTo(20.0, 4);

      expect(alnitak.name).toContain('Alnitak');
      expect(alnitak.kind).toBe('ob-star');
      expect(desc.lights?.[0]?.intensity).toBeCloseTo(1.75, 4);

      const uBuf = new Float32Array(PHENOMENON_FLOATS);
      writePhenomenonUniform(
        uBuf,
        desc,
        cam,
        16 / 9,
        0,
        1.0,
        { x: 0, y: 0, z: 0 },
        undefined,
        [1.85, 1.62, 1.68, 1.92],
        { heroes: [], heroTileSize: 128, primaryLightDir: [0.1, 0.9, 0.2, 0.35] },
      );
      expect(uBuf[75]).toBeCloseTo(1.92, 5);
      expect(uBuf[99]).toBeCloseTo(0.35, 5);
      for (let i = 76; i < 96; i += 1) {
        expect(uBuf[i]).toBe(0);
      }
    } finally {
      DEFAULT_CATALOG_REGISTRY.clear();
    }
  });
});
