import { describe, expect, it } from 'vitest';
import { parseAddressOrThrow } from '../../frame/address';
import {
  V2_HOME_GALAXY_ADDRESS,
  V2_SOL_ADDRESS_STR,
  v2NodeAddress,
  v2NodeName,
  v2ObjectAddress,
  v2ObjectName,
  v2SmbhAddress,
  type IntergalacticKind,
  type NodeKind,
} from './index';

const INTERGALACTIC_KINDS: readonly IntergalacticKind[] = [
  'galaxy',
  'rogue-star',
  'black-hole',
  'megastructure',
];

const NODE_KINDS: readonly NodeKind[] = [
  'star-system',
  'rogue-star',
  'rogue-planet',
  'black-hole',
  'nebula',
  'supernova',
  'megastructure',
];

describe('v2 deterministic names', () => {
  it('keeps the authored names for the home galaxy and Sol', () => {
    expect(v2ObjectName('ugb-0', parseAddressOrThrow('v2/0.0.0.0'), 'galaxy')).toBe('Milky Way');
    expect(v2ObjectName('another-seed', parseAddressOrThrow('v2/0.0.0.0'), 'galaxy')).toBe(
      'Milky Way',
    );
    expect(v2NodeName('ugb-0', parseAddressOrThrow(V2_SOL_ADDRESS_STR), 'star-system')).toBe('Sol');
    expect(v2NodeName('another-seed', parseAddressOrThrow(V2_SOL_ADDRESS_STR), 'star-system')).toBe(
      'Sol',
    );
    expect(v2NodeName('ugb-0', v2SmbhAddress(V2_HOME_GALAXY_ADDRESS), 'black-hole')).toBe(
      'Sagittarius A*',
    );
  });

  it('is deterministic and non-empty for every intergalactic kind', () => {
    const address = v2ObjectAddress(11, -23, 7, 3);

    for (const kind of INTERGALACTIC_KINDS) {
      const first = v2ObjectName('name-seed', address, kind);
      expect(first.length, kind).toBeGreaterThan(0);
      expect(v2ObjectName('name-seed', address, kind), kind).toBe(first);
      expect(v2ObjectName('name-seed', parseAddressOrThrow('v2/11.-23.7.3'), kind), kind).toBe(
        first,
      );
    }
  });

  it('is deterministic and non-empty for every node kind', () => {
    const address = v2NodeAddress(v2ObjectAddress(4, 9, -2, 1), 5, 188);

    for (const kind of NODE_KINDS) {
      const first = v2NodeName('name-seed', address, kind);
      expect(first.length, kind).toBeGreaterThan(0);
      expect(v2NodeName('name-seed', address, kind), kind).toBe(first);
    }
  });

  it('gives each kind at one address its own naming convention', () => {
    const object = v2ObjectAddress(-6, 2, 14, 0);
    const node = v2NodeAddress(object, 0, 7);

    const objectNames = INTERGALACTIC_KINDS.map((kind) => v2ObjectName('name-seed', object, kind));
    const nodeNames = NODE_KINDS.map((kind) => v2NodeName('name-seed', node, kind));

    expect(new Set(objectNames).size).toBe(INTERGALACTIC_KINDS.length);
    expect(new Set(nodeNames).size).toBe(NODE_KINDS.length);
  });
});