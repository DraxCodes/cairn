// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatAddress, parseAddressOrThrow } from '../../frame/address';
import { DEFAULT_SEED } from '../../state/url-state';
import { resolveV2Phenomenon } from '../../render/v2-phenomenon-scene';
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
});
