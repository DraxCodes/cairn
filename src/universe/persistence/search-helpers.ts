import { formatAddress, parseAddress } from '../../frame/address';
import { DEFAULT_CATALOG_REGISTRY } from '../catalog/loader';
import type {
  CivilizationRecord,
  CosmicRegion,
  WorldEntity,
  WorldSearchOptions,
  WorldSearchResult,
} from './types';

interface BuiltInOriginEntry {
  readonly id: string;
  readonly address: string;
  readonly name: string;
  readonly subtitle: string;
  readonly kind: string;
  readonly aliases: readonly string[];
}

const BUILT_IN_ORIGINS: readonly BuiltInOriginEntry[] = [
  {
    id: 'origin-sol',
    address: 'v2/0.0.0.0.0.0',
    name: 'Sol (Solar System)',
    subtitle: 'G2V home star · 8 planets, 22 moons, rings & belts',
    kind: 'star-system',
    aliases: ['sun', 'earth', 'mars', 'jupiter', 'saturn', 'solar system', 'sol'],
  },
  {
    id: 'origin-milky-way',
    address: 'v2/0.0.0.0',
    name: 'Milky Way Galaxy',
    subtitle: 'SBbc barred spiral home galaxy · Local Group',
    kind: 'galaxy',
    aliases: ['milky way', 'home galaxy', 'galaxy'],
  },
  {
    id: 'origin-sgr-a',
    address: 'v2/0.0.0.0.0.999999',
    name: 'Sagittarius A* (Sgr A*)',
    subtitle: '4.15M M☉ supermassive black hole · Galactic Centre',
    kind: 'black-hole',
    aliases: ['sgr a*', 'sgr a', 'sagittarius a', 'galactic center', 'galactic centre', 'smbh'],
  },
];

export function clampSearchLimit(rawLimit?: number, fallback: number = 24): number {
  const n = Number(rawLimit);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(50, Math.floor(n))) : fallback;
}

export function matchesSearchKind(kind: string, filterKind?: string): boolean {
  if (!filterKind || filterKind === 'all') return true;
  if (filterKind === 'exotic') {
    return kind === 'black-hole' || kind === 'supernova' || kind === 'megastructure';
  }
  if (filterKind === 'nebula') return kind === 'nebula' || kind === 'supernova';
  return kind === filterKind;
}

export function scoreSearchMatch(
  name: string,
  qLower: string,
  { isLandmark = false, baseBoost = 0 }: { isLandmark?: boolean; baseBoost?: number } = {},
): number {
  const n = name.trim().toLowerCase();
  let score = baseBoost + (isLandmark ? 50 : 0);
  if (!qLower) return score;
  if (n === qLower) score += 1000;
  else if (n.startsWith(qLower)) score += 500;
  else if (n.includes(` ${qLower}`) || n.includes(`(${qLower}`)) score += 260;
  else if (n.includes(qLower)) score += 120;
  else score += 25;
  return score;
}

export function matchDirectAddressResult(query: string): WorldSearchResult | null {
  const trimmed = query.trim();
  if (!/^v[12]\//i.test(trimmed)) return null;
  const normalizedInput = trimmed.replace(/^V/, 'v');
  const parsed = parseAddress(normalizedInput);
  if (!parsed.address) return null;
  const formatted = formatAddress(parsed.address);
  return {
    id: `addr-${formatted}`,
    address: formatted,
    name: `Address ${formatted}`,
    subtitle: `Direct navigation to ${formatted}`,
    category: 'address',
    kind: 'address',
    isLandmark: true,
  };
}

function formatMetaDistance(meta?: Readonly<Record<string, unknown>>): string | undefined {
  if (!meta) return undefined;
  const mpc = meta.distanceMpc;
  if (typeof mpc === 'number' && Number.isFinite(mpc) && mpc > 0) {
    return mpc >= 1 ? `${mpc.toFixed(1)} Mpc` : `${mpc.toFixed(3)} Mpc`;
  }
  const ly = meta.distanceLy;
  if (typeof ly === 'number' && Number.isFinite(ly) && ly > 0) {
    return `${Math.round(ly).toLocaleString('en-US')} ly`;
  }
  return undefined;
}

export function searchInMemoryWorld(
  query: string,
  options: WorldSearchOptions = {},
  sources: {
    readonly regions?: readonly CosmicRegion[];
    readonly entities?: readonly WorldEntity[];
    readonly civilizations?: readonly CivilizationRecord[];
    readonly includeCatalogRegistry?: boolean;
  } = {},
): readonly WorldSearchResult[] {
  const q = query.trim();
  const qLower = q.toLowerCase();
  const regionId = options.regionId?.trim() ?? '';
  const kindFilter = options.kind?.trim() ?? '';
  const limit = clampSearchLimit(options.limit, 24);

  const scored: Array<{ score: number; item: WorldSearchResult }> = [];
  const regionNameById = new Map((sources.regions ?? []).map((r) => [r.id, r.name]));

  // Built-in Sol / Milky Way / Sgr A* origins (live in local-group).
  if (!regionId || regionId === 'local-group') {
    for (const origin of BUILT_IN_ORIGINS) {
      if (!matchesSearchKind(origin.kind, kindFilter)) continue;
      if (qLower) {
        const matched =
          origin.name.toLowerCase().includes(qLower) ||
          origin.subtitle.toLowerCase().includes(qLower) ||
          origin.address.toLowerCase().includes(qLower) ||
          origin.aliases.some((a) => a.includes(qLower));
        if (!matched) continue;
      }
      scored.push({
        score: scoreSearchMatch(origin.name, qLower, { isLandmark: true, baseBoost: 180 }),
        item: {
          id: origin.id,
          address: origin.address,
          name: origin.name,
          subtitle: origin.subtitle,
          category: 'origin',
          kind: origin.kind,
          regionId: 'local-group',
          regionName: regionNameById.get('local-group') ?? 'Local Group (Real-World)',
          isLandmark: true,
        },
      });
    }
  }

  // Regions
  if (!kindFilter || kindFilter === 'all' || kindFilter === 'region') {
    for (const r of sources.regions ?? []) {
      if (regionId && r.id !== regionId) continue;
      if (qLower) {
        const hay = `${r.name} ${r.id} ${r.lore ?? ''} ${(r.tags ?? []).join(' ')} ${r.entryAddress}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }
      scored.push({
        score: scoreSearchMatch(r.name, qLower, { isLandmark: true, baseBoost: 150 }),
        item: {
          id: r.id,
          address: r.entryAddress,
          name: r.name,
          subtitle: r.lore || 'Cosmic Region',
          category: 'region',
          kind: 'region',
          regionId: r.id,
          regionName: r.name,
          packId: r.packId,
          isLandmark: true,
        },
      });
    }
  }

  // Cached/IndexedDB Entities
  for (const e of sources.entities ?? []) {
    if (regionId && e.regionId !== regionId) continue;
    if (!matchesSearchKind(e.kind, kindFilter)) continue;
    if (qLower) {
      const catIds = Array.isArray(e.meta?.catalogIds) ? e.meta.catalogIds.join(' ') : '';
      const hay = `${e.name} ${e.subtitle ?? ''} ${e.id} ${e.address} ${catIds}`.toLowerCase();
      const altMatch =
        /^([a-z]+)\s*(\d+)$/i.test(q) &&
        hay.replace(/\s+/g, '').includes(qLower.replace(/\s+/g, ''));
      if (!hay.includes(qLower) && !altMatch) continue;
    }
    const distLabel = formatMetaDistance(e.meta);
    scored.push({
      score: scoreSearchMatch(e.name, qLower, {
        isLandmark: e.packId === 'cairn-real-world',
        baseBoost: e.packId === 'cairn-real-world' ? 80 : 10,
      }),
      item: {
        id: e.id,
        address: e.address,
        name: e.name,
        subtitle: e.subtitle || `${e.kind}${distLabel ? ` · ${distLabel}` : ''}`,
        category: 'entity',
        kind: e.kind,
        regionId: e.regionId,
        regionName: regionNameById.get(e.regionId) ?? e.regionId,
        ...(e.galaxyAddress ? { galaxyAddress: e.galaxyAddress } : {}),
        packId: e.packId,
        ...(distLabel ? { distanceLabel: distLabel } : {}),
        isLandmark: e.packId === 'cairn-real-world',
      },
    });
  }

  // Civilizations
  if (matchesSearchKind('civilization', kindFilter)) {
    for (const c of sources.civilizations ?? []) {
      if (regionId && c.regionId !== regionId) continue;
      if (qLower) {
        const hay = `${c.name} ${c.lore ?? ''} ${c.era ?? ''} ${c.homeAddress}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }
      scored.push({
        score: scoreSearchMatch(c.name, qLower, { isLandmark: true, baseBoost: 110 }),
        item: {
          id: c.id,
          address: c.homeAddress,
          name: c.name,
          subtitle: c.lore || (c.era ? `Civilization · ${c.era}` : 'Civilization'),
          category: 'civilization',
          kind: 'civilization',
          regionId: c.regionId,
          regionName: regionNameById.get(c.regionId) ?? c.regionId,
          packId: c.packId,
          isLandmark: true,
        },
      });
    }
  }

  // Static `public/catalog/` fallback entries (works offline/static or before Vite restart)
  if (sources.includeCatalogRegistry !== false && (!regionId || regionId === 'local-group')) {
    const pushCatalogEntry = (
      entry: {
        readonly id: string;
        readonly name: string;
        readonly subtitle?: string;
        readonly kind: string;
        readonly meta?: Readonly<Record<string, unknown>>;
      },
      address: string,
      galaxyAddress?: string,
    ): void => {
      if (!matchesSearchKind(entry.kind, kindFilter)) return;
      if (qLower) {
        const catIds = Array.isArray(entry.meta?.catalogIds)
          ? (entry.meta.catalogIds as readonly string[]).join(' ')
          : '';
        const hay = `${entry.name} ${entry.subtitle ?? ''} ${entry.id} ${address} ${catIds}`.toLowerCase();
        if (!hay.includes(qLower) && !hay.replace(/\s+/g, '').includes(qLower.replace(/\s+/g, ''))) {
          return;
        }
      }
      const distLabel = formatMetaDistance(entry.meta);
      scored.push({
        score: scoreSearchMatch(entry.name, qLower, { isLandmark: true, baseBoost: 85 }),
        item: {
          id: entry.id,
          address,
          name: entry.name,
          subtitle: entry.subtitle || `${entry.kind}${distLabel ? ` · ${distLabel}` : ''}`,
          category: 'entity',
          kind: entry.kind,
          regionId: 'local-group',
          regionName: regionNameById.get('local-group') ?? 'Local Group (Real-World)',
          ...(galaxyAddress ? { galaxyAddress } : {}),
          packId: 'cairn-real-world',
          ...(distLabel ? { distanceLabel: distLabel } : {}),
          isLandmark: true,
        },
      });
    };

    for (const ig of DEFAULT_CATALOG_REGISTRY.allIntergalacticObjects()) {
      pushCatalogEntry(
        ig.entry as {
          readonly id: string;
          readonly name: string;
          readonly subtitle?: string;
          readonly kind: string;
          readonly meta?: Readonly<Record<string, unknown>>;
        },
        ig.addressStr,
      );
    }
    for (const node of DEFAULT_CATALOG_REGISTRY.allNodes()) {
      pushCatalogEntry(
        node.entry as {
          readonly id: string;
          readonly name: string;
          readonly subtitle?: string;
          readonly kind: string;
          readonly meta?: Readonly<Record<string, unknown>>;
        },
        node.addressStr,
        formatAddress(node.galaxyAddress),
      );
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  const seen = new Set<string>();
  const out: WorldSearchResult[] = [];
  for (const row of scored) {
    if (seen.has(row.item.address)) continue;
    seen.add(row.item.address);
    out.push(row.item);
    if (out.length >= limit) break;
  }
  return out;
}
