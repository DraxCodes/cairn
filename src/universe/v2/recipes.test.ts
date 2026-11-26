import { describe, expect, it } from 'vitest';
import { formatAddress, type Address } from '../../frame/address';
import {
  blackHoleRecipe,
  galaxyRecipe,
  megastructureRecipe,
  nebulaRecipe,
  roguePlanetRecipe,
  rogueStarRecipe,
  supernovaRecipe,
  v2NodeAddress,
  v2ObjectAddress,
  v2SmbhAddress,
  type GalaxyMorphology,
} from './index';

const SEED = 'ugb-0';

interface Sample {
  readonly object: Address;
  readonly node: Address;
}

/** 240 objects spread across cells, slots, sectors and nodes: well past the 200-address floor. */
const SAMPLES: readonly Sample[] = Array.from({ length: 240 }, (_, index) => {
  const object = v2ObjectAddress(index * 7 - 350, index * 13 - 700, index * -5 + 120, index % 8);
  return { object, node: v2NodeAddress(object, index % 5, index * 3) };
});

interface NumericLeaf {
  readonly path: string;
  readonly value: number;
}

/** Every number anywhere in a recipe, with its dotted path, so no field is silently skipped. */
function numericLeaves(value: unknown, path = ''): NumericLeaf[] {
  if (typeof value === 'number') return [{ path, value }];
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => numericLeaves(entry, `${path}[${index}]`));
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) =>
      numericLeaves(entry, path === '' ? key : `${path}.${key}`),
    );
  }
  return [];
}

function recipeSet(sample: Sample): ReadonlyArray<{
  readonly label: string;
  readonly recipe: unknown;
}> {
  return [
    { label: 'galaxyRecipe', recipe: galaxyRecipe(SEED, sample.object) },
    { label: 'nebulaRecipe', recipe: nebulaRecipe(SEED, sample.node) },
    { label: 'blackHoleRecipe/node', recipe: blackHoleRecipe(SEED, sample.node) },
    { label: 'blackHoleRecipe/smbh', recipe: blackHoleRecipe(SEED, v2SmbhAddress(sample.object)) },
    { label: 'blackHoleRecipe/object', recipe: blackHoleRecipe(SEED, sample.object) },
    { label: 'supernovaRecipe', recipe: supernovaRecipe(SEED, sample.node) },
    { label: 'megastructureRecipe/node', recipe: megastructureRecipe(SEED, sample.node) },
    { label: 'megastructureRecipe/object', recipe: megastructureRecipe(SEED, sample.object) },
    { label: 'rogueStarRecipe', recipe: rogueStarRecipe(SEED, sample.object) },
    { label: 'roguePlanetRecipe', recipe: roguePlanetRecipe(SEED, sample.node) },
  ];
}

describe('v2 recipes stay inside their declared parameter ranges', () => {
  it('never emits NaN or any non-finite number across 240 addresses', () => {
    for (const sample of SAMPLES) {
      for (const { label, recipe } of recipeSet(sample)) {
        for (const leaf of numericLeaves(recipe)) {
          expect(
            Number.isFinite(leaf.value),
            `${label} ${leaf.path} at ${formatAddress(sample.object)}`,
          ).toBe(true);
        }
      }
    }
  });

  it('never emits a negative radius across 240 addresses', () => {
    for (const sample of SAMPLES) {
      for (const { label, recipe } of recipeSet(sample)) {
        for (const leaf of numericLeaves(recipe)) {
          if (!/radius/i.test(leaf.path)) continue;
          expect(
            leaf.value,
            `${label} ${leaf.path} at ${formatAddress(sample.object)}`,
          ).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it('keeps every RGB channel inside [0, 1] across 240 addresses', () => {
    for (const sample of SAMPLES) {
      for (const { label, recipe } of recipeSet(sample)) {
        for (const leaf of numericLeaves(recipe)) {
          if (!/color/i.test(leaf.path)) continue;
          const where = `${label} ${leaf.path} at ${formatAddress(sample.object)}`;
          expect(leaf.value, where).toBeGreaterThanOrEqual(0);
          expect(leaf.value, where).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('galaxyRecipe produces all six GalaxyMorphology variants', () => {
    const seen = new Set<GalaxyMorphology>();
    for (const sample of SAMPLES) {
      seen.add(galaxyRecipe(SEED, sample.object).morphology);
    }

    expect(seen).toEqual(
      new Set<GalaxyMorphology>([
        'spiral',
        'barred-spiral',
        'elliptical',
        'lenticular',
        'irregular',
        'ring',
      ]),
    );
  });
});