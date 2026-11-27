/**
 * Offline / static-site fallback `WorldStore` backed by IndexedDB (`cairn-world-v1`),
 * with an in-memory map fallback when `indexedDB` is unavailable (e.g. unit tests).
 */

import { searchInMemoryWorld } from './search-helpers';
import type {
  ArchetypeRecord,
  CatalogStarDetail,
  CatalogStarPackedView,
  CivilizationRecord,
  ConnectionRecord,
  CosmicRegion,
  NetworkMemberRecord,
  NetworkRecord,
  NetworkWithMembers,
  WorldEntity,
  WorldPack,
  WorldSearchOptions,
  WorldSearchResult,
  WorldStore,
  WorldStoreStatus,
} from './types';

const DB_NAME = 'cairn-world-v1';
const DB_VERSION = 1;
const STORES = [
  'regions',
  'entities',
  'civilizations',
  'archetypes',
  'connections',
  'networks',
  'network_members',
] as const;

type StoreName = (typeof STORES)[number];

function nowIso(): string {
  return new Date().toISOString();
}

function defaultLocalGroupRegion(): CosmicRegion {
  const ts = '2026-11-26T00:00:00.000Z';
  return {
    id: 'local-group',
    name: 'Local Group (Real-World)',
    packId: 'cairn-real-world',
    anchorCell: { cx: 0, cy: 0, cz: 0 },
    entryAddress: 'v2/0.0.0.0',
    lore: 'Origin cosmic neighborhood hosting the Milky Way, Sol, Andromeda (M31), Triangulum, and Local Group dwarfs.',
    tags: ['real-world', 'origin'],
    createdAt: ts,
    updatedAt: ts,
  };
}

export class IndexedDbWorldStore implements WorldStore {
  private readonly mem: Record<StoreName, Map<string, unknown>> = {
    regions: new Map(),
    entities: new Map(),
    civilizations: new Map(),
    archetypes: new Map(),
    connections: new Map(),
    networks: new Map(),
    network_members: new Map(),
  };

  constructor(private readonly useIndexedDb: boolean = typeof indexedDB !== 'undefined') {
    const origin = defaultLocalGroupRegion();
    this.mem.regions.set(origin.id, origin);
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (!this.useIndexedDb || typeof indexedDB === 'undefined') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const storeName of STORES) {
            if (!db.objectStoreNames.contains(storeName)) {
              const store = db.createObjectStore(storeName, { keyPath: 'id' });
              if (storeName === 'entities') {
                store.createIndex('address', 'address', { unique: true });
                store.createIndex('galaxyAddress', 'galaxyAddress', { unique: false });
                store.createIndex('cellKey', 'cellKey', { unique: false });
              } else if (storeName === 'network_members') {
                store.createIndex('networkId', 'networkId', { unique: false });
              }
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  private async getAll<T>(storeName: StoreName): Promise<T[]> {
    const db = await this.openDb();
    if (!db) return [...this.mem[storeName].values()] as T[];
    return new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => {
        db.close();
        const rows = Array.isArray(req.result) ? (req.result as T[]) : [];
        if (storeName === 'regions' && rows.length === 0) {
          resolve([defaultLocalGroupRegion() as unknown as T]);
        } else {
          resolve(rows);
        }
      };
      req.onerror = () => {
        db.close();
        resolve([...this.mem[storeName].values()] as T[]);
      };
    });
  }

  private async putOne<T extends { readonly id: string }>(
    storeName: StoreName,
    value: T,
  ): Promise<T> {
    this.mem[storeName].set(value.id, value);
    const db = await this.openDb();
    if (!db) return value;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error ?? new Error(`Failed to write ${storeName}`));
      };
    });
    return value;
  }

  private async deleteOne(storeName: StoreName, id: string): Promise<boolean> {
    const existed = this.mem[storeName].delete(id);
    const db = await this.openDb();
    if (!db) return existed;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(id);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    });
    return true;
  }

  async getStatus(): Promise<WorldStoreStatus> {
    const [regions, entities, civilizations, archetypes, connections, networks] = await Promise.all([
      this.getAll<CosmicRegion>('regions'),
      this.getAll<WorldEntity>('entities'),
      this.getAll<CivilizationRecord>('civilizations'),
      this.getAll<ArchetypeRecord>('archetypes'),
      this.getAll<ConnectionRecord>('connections'),
      this.getAll<NetworkRecord>('networks'),
    ]);
    return {
      ok: true,
      backend: this.useIndexedDb && typeof indexedDB !== 'undefined' ? 'indexeddb' : 'memory',
      schemaVersion: 1,
      writable: true,
      authRequired: false,
      counts: {
        regions: regions.length,
        entities: entities.length,
        civilizations: civilizations.length,
        archetypes: archetypes.length,
        connections: connections.length,
        networks: networks.length,
        catalogStars: 0,
      },
    };
  }

  async listRegions(): Promise<readonly CosmicRegion[]> {
    const list = await this.getAll<CosmicRegion>('regions');
    return list.sort((a, b) => a.id.localeCompare(b.id));
  }

  async upsertRegion(region: CosmicRegion): Promise<CosmicRegion> {
    const ts = nowIso();
    return this.putOne('regions', {
      ...region,
      createdAt: region.createdAt || ts,
      updatedAt: region.updatedAt || ts,
    });
  }

  deleteRegion(id: string): Promise<boolean> {
    return this.deleteOne('regions', id);
  }

  async queryByGalaxy(galaxyAddress: string): Promise<readonly WorldEntity[]> {
    const all = await this.getAll<WorldEntity>('entities');
    return all.filter((e) => e.galaxyAddress === galaxyAddress);
  }

  async queryByCells(cellKeys: readonly string[]): Promise<readonly WorldEntity[]> {
    const set = new Set(cellKeys);
    const all = await this.getAll<WorldEntity>('entities');
    return all.filter((e) => e.cellKey && set.has(e.cellKey));
  }

  async queryGalaxyStarsBinary(): Promise<CatalogStarPackedView | null> {
    return null;
  }

  async getCatalogStarByAddress(): Promise<CatalogStarDetail | null> {
    return null;
  }

  async searchCatalogStars(): Promise<readonly CatalogStarDetail[]> {
    return [];
  }

  async searchWorld(
    query: string,
    options: WorldSearchOptions = {},
  ): Promise<readonly WorldSearchResult[]> {
    const [regions, entities, civilizations] = await Promise.all([
      this.listRegions(),
      this.getAll<WorldEntity>('entities'),
      this.getAll<CivilizationRecord>('civilizations'),
    ]);
    return searchInMemoryWorld(query, options, {
      regions,
      entities,
      civilizations,
      includeCatalogRegistry: true,
    });
  }

  async getEntityByAddress(address: string): Promise<WorldEntity | null> {
    const all = await this.getAll<WorldEntity>('entities');
    return all.find((e) => e.address === address) ?? null;
  }

  async upsertEntity(entity: WorldEntity): Promise<WorldEntity> {
    const ts = nowIso();
    return this.putOne('entities', {
      ...entity,
      createdAt: entity.createdAt || ts,
      updatedAt: entity.updatedAt || ts,
    });
  }

  async deleteEntity(id: string): Promise<boolean> {
    const all = await this.getAll<WorldEntity>('entities');
    const match = all.find((e) => e.id === id || e.address === id);
    if (!match) return false;
    return this.deleteOne('entities', match.id);
  }

  async listCivilizations(filter?: {
    readonly regionId?: string;
    readonly packId?: string;
    readonly galaxyAddress?: string;
  }): Promise<readonly CivilizationRecord[]> {
    let list = await this.getAll<CivilizationRecord>('civilizations');
    if (filter?.regionId) list = list.filter((c) => c.regionId === filter.regionId);
    if (filter?.packId) list = list.filter((c) => c.packId === filter.packId);
    if (filter?.galaxyAddress) {
      const g = filter.galaxyAddress;
      list = list.filter(
        (c) =>
          c.homeAddress.startsWith(`${g}.`) ||
          c.territories.some((t) => t.galaxyAddress === g),
      );
    }
    return list;
  }

  async upsertCivilization(civ: CivilizationRecord): Promise<CivilizationRecord> {
    const ts = nowIso();
    return this.putOne('civilizations', {
      ...civ,
      createdAt: civ.createdAt || ts,
      updatedAt: civ.updatedAt || ts,
    });
  }

  deleteCivilization(id: string): Promise<boolean> {
    return this.deleteOne('civilizations', id);
  }

  async listArchetypes(filter?: {
    readonly packId?: string;
    readonly scope?: 'shipped' | 'local';
  }): Promise<readonly ArchetypeRecord[]> {
    let list = await this.getAll<ArchetypeRecord>('archetypes');
    if (filter?.packId) list = list.filter((a) => a.packId === filter.packId);
    if (filter?.scope) list = list.filter((a) => a.scope === filter.scope);
    return list;
  }

  async upsertArchetype(archetype: ArchetypeRecord): Promise<ArchetypeRecord> {
    const ts = nowIso();
    return this.putOne('archetypes', {
      ...archetype,
      createdAt: archetype.createdAt || ts,
      updatedAt: archetype.updatedAt || ts,
    });
  }

  deleteArchetype(id: string): Promise<boolean> {
    return this.deleteOne('archetypes', id);
  }

  async listConnections(filter?: {
    readonly address?: string;
    readonly packId?: string;
  }): Promise<readonly ConnectionRecord[]> {
    let list = await this.getAll<ConnectionRecord>('connections');
    if (filter?.packId) list = list.filter((c) => c.packId === filter.packId);
    if (filter?.address) {
      const a = filter.address;
      list = list.filter((c) => c.fromAddress === a || (c.bidirectional && c.toAddress === a));
    }
    return list;
  }

  async upsertConnection(connection: ConnectionRecord): Promise<ConnectionRecord> {
    const ts = nowIso();
    return this.putOne('connections', {
      ...connection,
      createdAt: connection.createdAt || ts,
      updatedAt: connection.updatedAt || ts,
    });
  }

  deleteConnection(id: string): Promise<boolean> {
    return this.deleteOne('connections', id);
  }

  async listNetworks(): Promise<readonly NetworkWithMembers[]> {
    const [networks, members] = await Promise.all([
      this.getAll<NetworkRecord>('networks'),
      this.getAll<NetworkMemberRecord>('network_members'),
    ]);
    return networks.map((network) => ({
      network,
      members: members.filter((m) => m.networkId === network.id),
    }));
  }

  async upsertNetwork(
    network: NetworkRecord,
    members?: readonly NetworkMemberRecord[],
  ): Promise<NetworkWithMembers> {
    const ts = nowIso();
    const savedNet = await this.putOne('networks', {
      ...network,
      createdAt: network.createdAt || ts,
      updatedAt: network.updatedAt || ts,
    });
    if (Array.isArray(members)) {
      const existing = await this.getAll<NetworkMemberRecord>('network_members');
      for (const m of existing) {
        if (m.networkId === network.id) await this.deleteOne('network_members', m.id);
      }
      for (const m of members) {
        await this.putOne('network_members', {
          ...m,
          networkId: network.id,
          createdAt: m.createdAt || ts,
          updatedAt: m.updatedAt || ts,
        });
      }
    }
    const latestMembers = (await this.getAll<NetworkMemberRecord>('network_members')).filter(
      (m) => m.networkId === network.id,
    );
    return { network: savedNet, members: latestMembers };
  }

  async deleteNetwork(id: string): Promise<boolean> {
    const members = await this.getAll<NetworkMemberRecord>('network_members');
    for (const m of members) {
      if (m.networkId === id) await this.deleteOne('network_members', m.id);
    }
    return this.deleteOne('networks', id);
  }

  async exportPack(packId: string): Promise<WorldPack> {
    const [regions, entities, civilizations, archetypes, connections, netWithMembers] =
      await Promise.all([
        this.listRegions(),
        this.getAll<WorldEntity>('entities'),
        this.listCivilizations({ packId }),
        this.listArchetypes({ packId }),
        this.listConnections({ packId }),
        this.listNetworks(),
      ]);
    const matchingNets = netWithMembers.filter((n) => n.network.packId === packId);
    return {
      version: 1,
      packId,
      exportedAt: nowIso(),
      regions: regions.filter((r) => r.packId === packId),
      entities: entities.filter((e) => e.packId === packId),
      civilizations,
      archetypes,
      connections,
      networks: matchingNets.map((n) => n.network),
      networkMembers: matchingNets.flatMap((n) => [...n.members]),
    };
  }

  async importPack(pack: WorldPack): Promise<{ imported: number }> {
    let imported = 0;
    for (const r of pack.regions ?? []) {
      await this.upsertRegion(r);
      imported += 1;
    }
    for (const e of pack.entities ?? []) {
      await this.upsertEntity(e);
      imported += 1;
    }
    for (const c of pack.civilizations ?? []) {
      await this.upsertCivilization(c);
      imported += 1;
    }
    for (const a of pack.archetypes ?? []) {
      await this.upsertArchetype(a);
      imported += 1;
    }
    for (const conn of pack.connections ?? []) {
      await this.upsertConnection(conn);
      imported += 1;
    }
    for (const net of pack.networks ?? []) {
      const members = (pack.networkMembers ?? []).filter((m) => m.networkId === net.id);
      await this.upsertNetwork(net, members);
      imported += 1;
    }
    return { imported };
  }

  async exportSnapshotNdjson(): Promise<string> {
    const lines = [
      JSON.stringify({ type: 'meta', schemaVersion: 1, exportedAt: nowIso() }),
    ];
    for (const r of await this.listRegions()) lines.push(JSON.stringify({ type: 'region', data: r }));
    for (const e of await this.getAll<WorldEntity>('entities')) {
      lines.push(JSON.stringify({ type: 'entity', data: e }));
    }
    for (const c of await this.listCivilizations()) {
      lines.push(JSON.stringify({ type: 'civilization', data: c }));
    }
    for (const a of await this.listArchetypes()) {
      lines.push(JSON.stringify({ type: 'archetype', data: a }));
    }
    for (const conn of await this.listConnections()) {
      lines.push(JSON.stringify({ type: 'connection', data: conn }));
    }
    for (const { network, members } of await this.listNetworks()) {
      lines.push(JSON.stringify({ type: 'network', data: network }));
      for (const m of members) {
        lines.push(JSON.stringify({ type: 'networkMember', data: m }));
      }
    }
    return `${lines.join('\n')}\n`;
  }

  async importSnapshotNdjson(ndjson: string): Promise<{ imported: number }> {
    const lines = ndjson
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const networks: NetworkRecord[] = [];
    const membersByNet = new Map<string, NetworkMemberRecord[]>();
    let imported = 0;
    for (const line of lines) {
      const parsed = JSON.parse(line) as { type?: string; data?: unknown };
      if (parsed.type === 'region') {
        await this.upsertRegion(parsed.data as CosmicRegion);
        imported += 1;
      } else if (parsed.type === 'entity') {
        await this.upsertEntity(parsed.data as WorldEntity);
        imported += 1;
      } else if (parsed.type === 'civilization') {
        await this.upsertCivilization(parsed.data as CivilizationRecord);
        imported += 1;
      } else if (parsed.type === 'archetype') {
        await this.upsertArchetype(parsed.data as ArchetypeRecord);
        imported += 1;
      } else if (parsed.type === 'connection') {
        await this.upsertConnection(parsed.data as ConnectionRecord);
        imported += 1;
      } else if (parsed.type === 'network') {
        networks.push(parsed.data as NetworkRecord);
      } else if (parsed.type === 'networkMember') {
        const m = parsed.data as NetworkMemberRecord;
        const list = membersByNet.get(m.networkId) ?? [];
        list.push(m);
        membersByNet.set(m.networkId, list);
      }
    }
    for (const n of networks) {
      await this.upsertNetwork(n, membersByNet.get(n.id) ?? []);
      imported += 1;
    }
    return { imported };
  }
}
