/**
 * A name for a galaxy, so a hover can say *which* light it is.
 *
 * **The name is presentation, not identity.** The address is the identity (ADR-0008): the same
 * address is the same galaxy on every machine forever, and the name is a hash of it, so it is stable
 * too — but the address is what a link carries and what a test asserts. Two addresses may collide on a
 * name; that is allowed, and is why the popup shows both the name and the address it was pronounced
 * from. Nothing here is persisted, hashed into content, or fed back into a seed.
 *
 * The lexicon is pronounceable on purpose. A coordinate read aloud is a serial number; a name read
 * aloud is a place. The hover's job is to make a faint smudge into a thing a person could talk about.
 */

import { formatAddress, type Address } from '../frame/address';
import { fnv1a32 } from '../lib/hash';

/** Leading syllables: hard starts, so a name reads as a neighbour rather than a disease. */
const ONSET = [
  'ka',
  've',
  'tor',
  'mel',
  'an',
  'sa',
  'ith',
  'cor',
  'lu',
  'rae',
  'nyx',
  'bel',
  'dra',
  'oth',
  'sel',
  'vae',
  'pha',
  'gre',
  'ul',
  'mar',
  'cy',
  'eos',
  'hal',
  'tol',
  'zar',
  'ume',
  'rei',
  'sol',
  'tha',
  'ori',
] as const;

/** Trailing syllables: softer endings, plus a small set of suffixes for a little variety. */
const CODA = [
  'ra',
  'nis',
  'th',
  'ius',
  'a',
  'os',
  'eth',
  'ar',
  'un',
  'iel',
  'on',
  'ula',
  'ix',
  'en',
  'or',
  'ath',
  'is',
  'ea',
  'mai',
  'dun',
  'ke',
  'vey',
  'ri',
  'une',
] as const;

const SUFFIX = ['', '', '', ' Major', ' Minor', ' Prime', ' A', ' B'] as const;

/**
 * The name for an address. Deterministic: the same address names the same galaxy on every machine.
 *
 * The hash is over the formatted address, because that is the canonical spelling (`formatAddress` is
 * the one that `parseAddressOrThrow` round-trips), not over the JS object or its key order.
 */
export function galaxyName(address: Address): string {
  const hash = fnv1a32(formatAddress(address));
  const onset = ONSET[hash % ONSET.length]!;
  const coda = CODA[Math.floor(hash / ONSET.length) % CODA.length]!;
  const suffix = SUFFIX[Math.floor(hash / (ONSET.length * CODA.length)) % SUFFIX.length]!;
  return `${onset[0]!.toUpperCase()}${onset.slice(1)}${coda}${suffix}`;
}

/** "Melra · v1/-7" — the name and the address that produced it. Never a link; the address is. */
export function fieldLabel(address: Address): string {
  return `${galaxyName(address)} · ${formatAddress(address)}`;
}
