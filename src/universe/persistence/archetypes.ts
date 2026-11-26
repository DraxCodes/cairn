/**
 * Procedural Archetype Seed registry (ADR-0025).
 *
 * Separates `shipped` archetypes (versioned alongside Layer 0 so standard shared URLs remain
 * deterministic) from `local` server/user archetypes (opt-in variation seeds for self-hosted
 * universes).
 */

import { formatAddress, type Address } from '../../frame/address';
import { fnv1a32 } from '../../lib/hash';
import { createRng } from '../../lib/random';
import type { IntergalacticKind, NodeKind } from '../v2/taxonomy';
import type { ArchetypeRecord } from './types';

export class ArchetypeRegistry {
  private readonly items = new Map<string, ArchetypeRecord>();

  register(archetype: ArchetypeRecord): void {
    this.items.set(archetype.id, archetype);
  }

  replaceScope(scope: 'shipped' | 'local', records: readonly ArchetypeRecord[]): void {
    for (const [id, item] of this.items.entries()) {
      if (item.scope === scope) this.items.delete(id);
    }
    for (const rec of records) {
      this.items.set(rec.id, rec);
    }
  }

  list(kind?: IntergalacticKind | NodeKind, includeLocal: boolean = false): readonly ArchetypeRecord[] {
    const out: ArchetypeRecord[] = [];
    for (const item of this.items.values()) {
      if (!includeLocal && item.scope !== 'shipped') continue;
      if (kind && item.kind !== kind) continue;
      out.push(item);
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Deterministically pick a weighted archetype for `(seed, address)` or return `null`. */
  pickForAddress(
    seed: string,
    address: Address,
    kind: IntergalacticKind | NodeKind,
    includeLocal: boolean = false,
  ): ArchetypeRecord | null {
    const candidates = this.list(kind, includeLocal);
    if (candidates.length === 0) return null;
    let total = 0;
    for (const c of candidates) {
      if (c.weight > 0) total += c.weight;
    }
    if (total <= 0) return null;

    const rng = createRng(fnv1a32(`${seed}|${formatAddress(address)}|archetype|${kind}|v1`));
    let target = rng.next() * total;
    for (const c of candidates) {
      if (c.weight <= 0) continue;
      target -= c.weight;
      if (target <= 0) return c;
    }
    return candidates[candidates.length - 1] ?? null;
  }

  clear(): void {
    this.items.clear();
  }
}

export const DEFAULT_ARCHETYPE_REGISTRY = new ArchetypeRegistry();
