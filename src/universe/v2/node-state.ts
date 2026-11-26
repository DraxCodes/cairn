/**
 * Extensible pure-function seam for time-evolving node state (future civilizations,
 * expanding/collapsing empires, beacons, or sci-fi overlays).
 *
 * Extensions evaluate deterministically from `(seed, address, kind, simTimeS)` so revisiting a
 * coordinate days or weeks later reflects continuous chronological evolution without server state.
 */

import type { Address } from '../../frame/address';
import type { NodeKind } from './taxonomy';

export interface NodeContext {
  readonly seed: string;
  readonly address: Address;
  readonly kind: NodeKind;
  readonly simTimeS: number;
}

export interface NodeExtension {
  readonly id: string;
  evaluate(ctx: NodeContext): Record<string, unknown> | null;
}

export class NodeExtensionRegistry {
  private readonly extensions = new Map<string, NodeExtension>();

  register(extension: NodeExtension): void {
    this.extensions.set(extension.id, extension);
  }

  list(): readonly NodeExtension[] {
    return [...this.extensions.values()];
  }

  evaluateAll(ctx: NodeContext): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const ext of this.extensions.values()) {
      const result = ext.evaluate(ctx);
      if (result !== null) {
        out[ext.id] = result;
      }
    }
    return out;
  }
}

export const DEFAULT_NODE_EXTENSIONS = new NodeExtensionRegistry();
