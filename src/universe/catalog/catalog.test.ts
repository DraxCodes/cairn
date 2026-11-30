// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatAddress, parseAddressOrThrow } from '../../frame/address';
import { DEFAULT_SEED } from '../../state/url-state';
import { displayScaleM } from '../../render/system-scene';
import { resolveV2Phenomenon } from '../../render/v2-phenomenon-scene';
import { CVOL_SPLAT_FLOATS, CVOL_VERSION_V3, CVOL_VERSION_V4, decodeCvol } from '../../gpu/nebula-volume-format';
import { AU_M, describeSystem } from '../system';
import { resolveSystem } from '../authored';
import {
  DEFAULT_CATALOG_REGISTRY,
  CATALOG_INTERGALACTIC_SLOT_MIN,
  CATALOG_INTERGALACTIC_SLOT_MAX,
  CATALOG_NODE_INDEX_MIN,
  CATALOG_NODE_INDEX_MAX,
  type CatalogIntergalacticEntry,
  type CatalogManifest,
  type CatalogNodeEntry,
} from './index';
import {
  V2_HOME_GALAXY_ADDRESS,
  cellObjects,
  classifyIntergalactic,
  classifyNode,
  galaxyRecipe,
  generateGalaxyV2,
  generateNebulaInterior,
  mergeGalaxyExternalNodes,
  objectPositionV2,
  v2NodeName,
  v2ObjectName,
} from '../v2';
import { rootPosition } from '../travel';

const CATALOG_DIR = path.resolve(process.cwd(), 'public', 'catalog');

function loadCatalogFromDisk(): void {
  DEFAULT_CATALOG_REGISTRY.clear();
  const manifest = JSON.parse(
    fs.readFileSync(path.join(CATALOG_DIR, 'manifest.json'), 'utf8'),
  ) as CatalogManifest;

  for (const rel of manifest.intergalactic) {
    const entries = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, rel), 'utf8'),
    ) as CatalogIntergalacticEntry[];
    DEFAULT_CATALOG_REGISTRY.registerIntergalacticEntries(entries);
  }
  for (const [galAddrStr, chunks] of Object.entries(manifest.galaxies)) {
    const galAddr = parseAddressOrThrow(galAddrStr);
    const ig = DEFAULT_CATALOG_REGISTRY.intergalacticByAddress(galAddr);
    const galRecipe = galaxyRecipe(DEFAULT_SEED, galAddr);
    for (const rel of chunks) {
      const entries = JSON.parse(
        fs.readFileSync(path.join(CATALOG_DIR, rel), 'utf8'),
      ) as CatalogNodeEntry[];
      DEFAULT_CATALOG_REGISTRY.registerGalaxyNodes(galAddr, entries, {
        radiusM: ig?.radiusM ?? galRecipe.radiusM,
        orientation: galRecipe.orientation,
      });
    }
  }
}

afterEach(() => {
  DEFAULT_CATALOG_REGISTRY.clear();
});

describe('public/catalog real-world astronomical datasets & Layer 1 resolution', () => {
  it('loads all manifest chunks cleanly with valid non-colliding bands', () => {
    loadCatalogFromDisk();
    const summary = DEFAULT_CATALOG_REGISTRY.summary();
    expect(summary.intergalacticCount).toBeGreaterThanOrEqual(25);
    expect(summary.nodeCount).toBeGreaterThanOrEqual(45);

    for (const obj of DEFAULT_CATALOG_REGISTRY.allIntergalacticObjects()) {
      expect(obj.entry.slot).toBeGreaterThanOrEqual(CATALOG_INTERGALACTIC_SLOT_MIN);
      expect(obj.entry.slot).toBeLessThanOrEqual(CATALOG_INTERGALACTIC_SLOT_MAX);
      expect(Number.isFinite(obj.position.x)).toBe(true);
      expect(Number.isFinite(obj.radiusM) && obj.radiusM > 0).toBe(true);
    }

    for (const node of DEFAULT_CATALOG_REGISTRY.nodesInGalaxy(V2_HOME_GALAXY_ADDRESS)) {
      expect(node.entry.nodeIndex).toBeGreaterThanOrEqual(CATALOG_NODE_INDEX_MIN);
      expect(node.entry.nodeIndex).toBeLessThanOrEqual(CATALOG_NODE_INDEX_MAX);
      expect(Number.isFinite(node.offsetM.x)).toBe(true);
      expect(Number.isFinite(node.radiusM) && node.radiusM > 0).toBe(true);
    }
  });

  it('surfaces Andromeda (M31) in cell (0,0,0) with real landmarks & recipe', () => {
    loadCatalogFromDisk();
    const cell0 = cellObjects(DEFAULT_SEED, 0, 0, 0);
    const m31Addr = parseAddressOrThrow('v2/0.0.0.1001');
    const m31 = cell0.find((o) => formatAddress(o.address) === 'v2/0.0.0.1001');
    expect(m31).toBeDefined();
    expect(classifyIntergalactic(DEFAULT_SEED, m31Addr)).toBe('galaxy');
    expect(v2ObjectName(DEFAULT_SEED, m31Addr, 'galaxy')).toBe('Andromeda (M31)');
    expect(objectPositionV2(DEFAULT_SEED, m31Addr)).toEqual(m31?.position);

    const m31Nodes = DEFAULT_CATALOG_REGISTRY.nodesInGalaxy(m31Addr);
    expect(m31Nodes.some((n) => n.entry.name.includes('Mayall II'))).toBe(true);
  });

  it('resolves Milky Way catalog nebulae, curated POIs, black holes, and exoplanet systems', () => {
    loadCatalogFromDisk();
    const mwNodes = DEFAULT_CATALOG_REGISTRY.nodesInGalaxy(V2_HOME_GALAXY_ADDRESS);

    const orion = mwNodes.find((n) => n.entry.id === 'm42-orion')!;
    expect(orion).toBeDefined();
    expect(classifyNode(DEFAULT_SEED, orion.address)).toBe('nebula');
    expect(v2NodeName(DEFAULT_SEED, orion.address, 'nebula')).toBe('Orion Nebula (M42)');
    const phenom = resolveV2Phenomenon(DEFAULT_SEED, orion.address);
    expect(phenom?.name).toBe('Orion Nebula (M42)');
    const interior = generateNebulaInterior(DEFAULT_SEED, orion.address);
    expect(interior.pois[0]?.name).toContain('Trapezium');

    const trappist = mwNodes.find((n) => n.entry.id === 'trappist-1')!;
    expect(trappist).toBeDefined();
    const sys = resolveSystem(DEFAULT_SEED, trappist.address);
    expect(sys.planets.length).toBe(7);

    const cygX1 = mwNodes.find((n) => n.entry.id === 'cygnus-x1')!;
    expect(cygX1).toBeDefined();
    expect(classifyNode(DEFAULT_SEED, cygX1.address)).toBe('black-hole');
    expect(rootPosition(DEFAULT_SEED, cygX1.address)).not.toBeNull();

    const baseGal = generateGalaxyV2(DEFAULT_SEED, V2_HOME_GALAXY_ADDRESS, 'low');
    const merged = mergeGalaxyExternalNodes(baseGal, V2_HOME_GALAXY_ADDRESS, DEFAULT_SEED);
    expect(merged.stars.length).toBe(baseGal.stars.length + mwNodes.length);
    expect(merged.stars.some((s) => s.landmark && formatAddress(s.address) === orion.addressStr)).toBe(
      true,
    );
  });

  it('gives every Milky Way catalog star-system valid planets and AU scale even when JSON omits planets', () => {
    loadCatalogFromDisk();
    const mwNodes = DEFAULT_CATALOG_REGISTRY.nodesInGalaxy(V2_HOME_GALAXY_ADDRESS);
    const starNodes = mwNodes.filter((n) => n.entry.kind === 'star-system');
    expect(starNodes.length).toBeGreaterThanOrEqual(15);

    for (const node of starNodes) {
      const sys = resolveSystem(DEFAULT_SEED, node.address);
      expect(sys.planets.length, `${node.entry.id} planets`).toBeGreaterThanOrEqual(1);
      for (let i = 1; i < sys.planets.length; i += 1) {
        expect(sys.planets[i]!.semiMajorAxisM).toBeGreaterThanOrEqual(
          sys.planets[i - 1]!.semiMajorAxisM,
        );
      }
      expect(displayScaleM(sys)).toBeGreaterThanOrEqual(0.01 * AU_M);
      const desc = describeSystem(sys);
      expect(desc).not.toContain('Infinity');
      expect(desc).not.toContain('NaN');
    }

    const alphaCen = starNodes.find((n) => n.entry.id === 'alpha-centauri')!;
    const alphaSys = resolveSystem(DEFAULT_SEED, alphaCen.address);
    expect(alphaSys.star.class).toBe('G');
    expect(alphaSys.planets.length).toBeGreaterThanOrEqual(3);

    const proxima = starNodes.find((n) => n.entry.id === 'proxima-centauri')!;
    const proximaSys = resolveSystem(DEFAULT_SEED, proxima.address);
    expect(proximaSys.planets.map((p) => p.name)).toEqual(['Proxima d', 'Proxima b', 'Proxima c']);

    const trappist = starNodes.find((n) => n.entry.id === 'trappist-1')!;
    expect(resolveSystem(DEFAULT_SEED, trappist.address).planets.length).toBe(7);
  });

  it('validates all six authored .cvol v4 hero atlases on disk', async () => {
    const heroIds = [
      'b33-horsehead',
      'm16-eagle',
      'm42-orion',
      'ngc3372-carina',
      'm20-trifid',
      'ngc2237-rosette',
    ];
    for (const id of heroIds) {
      const filePath = path.resolve('public/assets/packs/cairn-real-world/nebulae', `${id}.cvol`);
      const buf = fs.readFileSync(filePath);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const decoded = await decodeCvol(ab);
      const hdr = decoded.header;
      expect(hdr.version).toBe(CVOL_VERSION_V4);
      expect(hdr.volW).toBe(192);
      expect(hdr.volH).toBe(192);
      expect(hdr.volD).toBe(192);
      expect(hdr.tintW).toBe(192);
      expect(hdr.tintH).toBe(192);
      expect(hdr.tintD).toBe(192);
      expect(decoded.volumeData.byteLength).toBe(192 * 192 * 192 * 4);
      expect(decoded.tintData?.byteLength).toBe(192 * 192 * 192 * 4);
      const heroes = hdr.heroes ?? [];
      expect(heroes.length).toBeGreaterThanOrEqual(1);
      for (let i = 0; i < heroes.length; i += 1) {
        const h = heroes[i]!;
        expect(Math.abs(h.centerX) + h.halfExtentX).toBeLessThanOrEqual(hdr.aspectX + 1e-4);
        expect(Math.abs(h.centerY) + h.halfExtentY).toBeLessThanOrEqual(hdr.aspectY + 1e-4);
        expect(Math.abs(h.centerZ) + h.halfExtentZ).toBeLessThanOrEqual(hdr.aspectZ + 1e-4);
        expect(h.tileUMin).toBeLessThan(h.tileUMax);
      }
      const heroBytes = (hdr.heroW ?? 0) * (hdr.heroH ?? 0) * (hdr.heroD ?? 0) * 4;
      expect(decoded.heroData?.byteLength).toBe(heroBytes);
      expect(decoded.heroTintData?.byteLength).toBe(heroBytes);
      expect(hdr.splatCount ?? 0).toBeGreaterThan(0);
      expect(decoded.splatData?.length).toBe((hdr.splatCount ?? 0) * CVOL_SPLAT_FLOATS);
    }
  }, 25000);
});
