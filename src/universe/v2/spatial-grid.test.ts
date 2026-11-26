import { describe, expect, it } from 'vitest';
import { formatAddress, parseAddressOrThrow } from '../../frame/address';
import { resolveSystem } from '../authored';
import { SOL_SYSTEM } from '../authored/sol';
import {
  LOCAL_CELL_SIZE_M,
  SUPER_CELL_SIZE_M,
  SUPER_CELL_STRIDE,
  V2_HOME_GALAXY_ADDRESS,
  V2_SOL_ADDRESS,
  V2_SOL_ADDRESS_STR,
  blackHoleRecipe,
  cellCoordsForPosition,
  cellObjectCount,
  cellObjects,
  classifyIntergalactic,
  classifyNode,
  galaxyRecipe,
  isSuperCellHeroAddress,
  isV2Address,
  megastructureRecipe,
  nebulaRecipe,
  objectPositionV2,
  queryDeepField,
  queryLocalField,
  rogueStarRecipe,
  supernovaRecipe,
  v2CellOf,
  v2KindOf,
  v2NodeAddress,
  v2ObjectAddress,
  v2ObjectOf,
} from './index';

describe('v2 address ladder & anchors', () => {
  it('round-trips v2 addresses through parseAddressOrThrow and formatAddress', () => {
    const samples = [
      'v2/',
      'v2/0.0.0',
      'v2/0.0.0.0',
      'v2/0.0.0.0.0',
      V2_SOL_ADDRESS_STR,
      'v2/500.-1200.340.2.3.18842.1',
    ];
    for (const raw of samples) {
      const parsed = parseAddressOrThrow(raw);
      expect(isV2Address(parsed)).toBe(true);
      expect(formatAddress(parsed)).toBe(raw);
    }
  });

  it('classifies every v2 depth kind accurately', () => {
    expect(v2KindOf(parseAddressOrThrow('v2/'))).toBe('universe');
    expect(v2KindOf(parseAddressOrThrow('v2/1.-2.3'))).toBe('cell');
    expect(v2KindOf(parseAddressOrThrow('v2/1.-2.3.0'))).toBe('intergalactic');
    expect(v2KindOf(parseAddressOrThrow('v2/1.-2.3.0.2'))).toBe('sector');
    expect(v2KindOf(parseAddressOrThrow('v2/1.-2.3.0.2.42'))).toBe('node');
    expect(v2KindOf(parseAddressOrThrow('v2/1.-2.3.0.2.42.3'))).toBe('body');
  });

  it('anchors V2_HOME_GALAXY_ADDRESS at origin and resolves V2_SOL_ADDRESS to SOL_SYSTEM', () => {
    expect(objectPositionV2('ugb-0', V2_HOME_GALAXY_ADDRESS)).toEqual({ x: 0, y: 0, z: 0 });
    expect(classifyIntergalactic('ugb-0', V2_HOME_GALAXY_ADDRESS)).toBe('galaxy');
    expect(classifyNode('ugb-0', V2_SOL_ADDRESS)).toBe('star-system');
    expect(resolveSystem('ugb-0', V2_SOL_ADDRESS)).toBe(SOL_SYSTEM);
    expect(resolveSystem('another-seed', V2_SOL_ADDRESS)).toBe(SOL_SYSTEM);
  });

  it('extracts cell and object ancestors cleanly', () => {
    const node = v2NodeAddress(v2ObjectAddress(4, -5, 6, 1), 2, 99);
    expect(v2CellOf(node)).toEqual({ cx: 4, cy: -5, cz: 6 });
    expect(formatAddress(v2ObjectOf(node)!)).toBe('v2/4.-5.6.1');
    expect(v2CellOf(parseAddressOrThrow('v1/0.0.0'))).toBeNull();
    expect(v2ObjectOf(parseAddressOrThrow('v2/0.0.0'))).toBeNull();
  });
});

describe('v2 3D spatial grid', () => {
  it('places origin inside cell (0, 0, 0) and computes distant cell positions in O(1)', () => {
    expect(cellCoordsForPosition({ x: 0, y: 0, z: 0 })).toEqual({ cx: 0, cy: 0, cz: 0 });

    const farObjects = cellObjects('ugb-0', 500, -1200, 340);
    expect(farObjects.length).toBeGreaterThanOrEqual(1);
    expect(farObjects.length).toBe(cellObjectCount('ugb-0', 500, -1200, 340));

    for (const obj of farObjects) {
      expect(objectPositionV2('ugb-0', obj.address)).toEqual(obj.position);
    }

    const outOfRangeSlot = v2ObjectAddress(500, -1200, 340, 99);
    expect(objectPositionV2('ugb-0', outOfRangeSlot)).toBeNull();
  });

  it('guarantees zero duplicate addresses between queryLocalField and queryDeepField', () => {
    const farPos = {
      x: 120 * SUPER_CELL_SIZE_M + 0.3 * LOCAL_CELL_SIZE_M,
      y: -45 * SUPER_CELL_SIZE_M,
      z: 18 * SUPER_CELL_SIZE_M,
    };
    const localRadius = 2;
    const local = queryLocalField('ugb-0', farPos, localRadius);
    const deep = queryDeepField('ugb-0', farPos, 2, localRadius);

    expect(local.length).toBeGreaterThanOrEqual(125); // (2*2+1)^3 cells * >=1 object
    expect(deep.length).toBeGreaterThan(0);

    const localKeys = new Set(local.map((o) => formatAddress(o.address)));
    for (const hero of deep) {
      expect(hero.isSuperCellHero).toBe(true);
      expect(hero.kind).toBe('galaxy');
      expect(localKeys.has(formatAddress(hero.address))).toBe(false);
    }
  });

  it('always classifies super-cell hero anchors as galaxies', () => {
    const hero = v2ObjectAddress(SUPER_CELL_STRIDE * 3, -SUPER_CELL_STRIDE * 2, 0, 0);
    expect(isSuperCellHeroAddress(hero)).toBe(true);
    expect(classifyIntergalactic('ugb-0', hero)).toBe('galaxy');
  });
});

describe('v2 taxonomy & deterministic recipes', () => {
  it('reproduces all intergalactic and intra-galactic classifications and recipes deterministically', () => {
    const objAddr = v2ObjectAddress(7, -3, 12, 0);
    const nodeAddr = v2NodeAddress(objAddr, 1, 42);

    expect(classifyIntergalactic('seed-a', objAddr)).toBe(classifyIntergalactic('seed-a', objAddr));
    expect(classifyNode('seed-a', nodeAddr)).toBe(classifyNode('seed-a', nodeAddr));

    expect(galaxyRecipe('seed-a', objAddr)).toEqual(galaxyRecipe('seed-a', objAddr));
    expect(nebulaRecipe('seed-a', nodeAddr)).toEqual(nebulaRecipe('seed-a', nodeAddr));
    expect(blackHoleRecipe('seed-a', nodeAddr)).toEqual(blackHoleRecipe('seed-a', nodeAddr));
    expect(supernovaRecipe('seed-a', nodeAddr)).toEqual(supernovaRecipe('seed-a', nodeAddr));
    expect(megastructureRecipe('seed-a', nodeAddr)).toEqual(megastructureRecipe('seed-a', nodeAddr));
    expect(rogueStarRecipe('seed-a', objAddr)).toEqual(rogueStarRecipe('seed-a', objAddr));
  });

  it('produces all intergalactic and intra-galactic taxonomy kinds across a sample', () => {
    const igKinds = new Set<string>();
    for (let i = 1; i < 400; i += 1) {
      igKinds.add(classifyIntergalactic('ugb-0', v2ObjectAddress(i, i * 2, -i, 0)));
    }
    expect(igKinds).toEqual(new Set(['galaxy', 'rogue-star', 'black-hole', 'megastructure']));

    const nodeKinds = new Set<string>();
    const galaxy = v2ObjectAddress(1, 0, 0, 0);
    for (let i = 0; i < 1500; i += 1) {
      nodeKinds.add(classifyNode('ugb-0', v2NodeAddress(galaxy, 0, i)));
    }
    expect(nodeKinds).toEqual(
      new Set([
        'star-system',
        'rogue-star',
        'rogue-planet',
        'nebula',
        'black-hole',
        'supernova',
        'megastructure',
      ]),
    );
  });
});
