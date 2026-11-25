import { describe, expect, it } from 'vitest';
import { parseAddressOrThrow } from '../frame/address';
import { candidateAddresses } from './field';
import { fieldLabel, galaxyName } from './galaxy-name';

const ADDRESS = parseAddressOrThrow('v1/-7');

describe('a name is presentation, the address is identity', () => {
  it('is deterministic: the same address always names the same galaxy', () => {
    expect(galaxyName(ADDRESS)).toBe(galaxyName(parseAddressOrThrow('v1/-7')));
    expect(galaxyName(ADDRESS)).toBe(galaxyName(ADDRESS));
  });

  it('pronounces two syllables and starts with a capital', () => {
    for (const address of candidateAddresses(1, 64)) {
      const name = galaxyName(address);
      expect(name.length).toBeGreaterThan(3);
      expect(name[0]).toBe(name[0]!.toUpperCase());
      expect(name[0]).not.toBe(name[0]!.toLowerCase());
    }
  });

  it('spreads over the lexicon instead of collapsing onto one name', () => {
    const names = new Set(candidateAddresses(1, 128).map((address) => galaxyName(address)));
    // A hash that ignored the ordinal would give one name; collisions are allowed but must be rare.
    expect(names.size).toBeGreaterThan(100);
  });

  it('labels with the address it was derived from, so the popup is self-verifying', () => {
    expect(fieldLabel(ADDRESS)).toBe(`${galaxyName(ADDRESS)} · v1/-7`);
  });

  it('does not depend on the sign-free spelling', () => {
    // `v1/7` and `v1/-7` are different galaxies and must not share a name by construction.
    expect(galaxyName(parseAddressOrThrow('v1/7'))).not.toBe(galaxyName(ADDRESS));
  });
});