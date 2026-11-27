/**
 * Remote HTTP `WorldStore` client talking to `/api/world/...` (Vite dev middleware or
 * standalone `server/serve.mjs`).
 */

import { decodeCatalogStarsBinary } from './catalog-star-binary';
import { clampSearchLimit } from './search-helpers';
import { ACTIVE_WORLD_CACHE } from './world-cache';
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

export class RemoteWorldStore implements WorldStore {
  private writeToken: string | null;

  constructor(
    private readonly baseUrl: string = '/api/world',
    writeToken: string | null = null,
  ) {
    this.writeToken = writeToken;
  }

  setWriteToken(token: string | null): void {
    this.writeToken = token;
  }

  private headers(isWrite: boolean, contentType: string = 'application/json'): Record<string, string> {
    const out: Record<string, string> = {};
    if (contentType) out['Content-Type'] = contentType;
    if (isWrite && this.writeToken) {
      out.Authorization = `Bearer ${this.writeToken}`;
    }
    return out;
  }

  private async getJson<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`);
    if (!res.ok) throw new Error(`World API GET ${path} failed (${res.status})`);
    return (await res.json()) as T;
  }

  private async sendJson<T>(method: 'PUT' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(true),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as T & { ok?: boolean; error?: string };
    if (!res.ok) {
      throw new Error(json?.error ?? `World API ${method} ${path} failed (${res.status})`);
    }
    return json;
  }

  getStatus(): Promise<WorldStoreStatus> {
    return this.getJson<WorldStoreStatus>('/status');
  }

  async listRegions(): Promise<readonly CosmicRegion[]> {
    const res = await this.getJson<{ regions: CosmicRegion[] }>('/regions');
    return res.regions ?? [];
  }

  async upsertRegion(region: CosmicRegion): Promise<CosmicRegion> {
    const res = await this.sendJson<{ region: CosmicRegion }>('PUT', '/regions', region);
    return res.region;
  }

  async deleteRegion(id: string): Promise<boolean> {
    const res = await this.sendJson<{ deleted: boolean }>(
      'DELETE',
      `/regions/${encodeURIComponent(id)}`,
    );
    return Boolean(res.deleted);
  }

  async queryByGalaxy(galaxyAddress: string): Promise<readonly WorldEntity[]> {
    const res = await this.getJson<{ entities: WorldEntity[] }>(
      `/galaxy?address=${encodeURIComponent(galaxyAddress)}`,
    );
    return res.entities ?? [];
  }

  async queryByCells(cellKeys: readonly string[]): Promise<readonly WorldEntity[]> {
    if (cellKeys.length === 0) return [];
    const res = await this.getJson<{ entities: WorldEntity[] }>(
      `/cells?keys=${encodeURIComponent(cellKeys.join(','))}`,
    );
    return res.entities ?? [];
  }

  private async tryGetJson<T>(path: string): Promise<T | null> {
    try {
      const res = await fetch(`${this.baseUrl}${path}`);
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  async queryGalaxyStarsBinary(
    galaxyAddress: string,
    limit: number = 120_000,
  ): Promise<CatalogStarPackedView | null> {
    try {
      const res = await fetch(
        `${this.baseUrl}/galaxy-stars.bin?address=${encodeURIComponent(galaxyAddress)}&limit=${encodeURIComponent(String(limit))}`,
      );
      if (!res.ok) return null;
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('text/html') || contentType.includes('application/json')) {
        return null;
      }
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 16) return null;
      return decodeCatalogStarsBinary(galaxyAddress, buf);
    } catch {
      return null;
    }
  }

  async getCatalogStarByAddress(address: string): Promise<CatalogStarDetail | null> {
    const json = await this.tryGetJson<{ star?: CatalogStarDetail | null }>(
      `/catalog-star?address=${encodeURIComponent(address)}`,
    );
    return json?.star ?? null;
  }

  async searchCatalogStars(
    query: string,
    galaxyAddress?: string,
    limit: number = 25,
  ): Promise<readonly CatalogStarDetail[]> {
    const q = query.trim();
    if (!q) return [];
    const qs = new URLSearchParams({ q, limit: String(limit) });
    if (galaxyAddress) qs.set('galaxy', galaxyAddress);
    const json = await this.tryGetJson<{ stars?: CatalogStarDetail[] }>(
      `/catalog-stars/search?${qs.toString()}`,
    );
    return json?.stars ?? [];
  }

  async searchWorld(
    query: string,
    options: WorldSearchOptions = {},
  ): Promise<readonly WorldSearchResult[]> {
    const limit = clampSearchLimit(options.limit, 24);
    const qs = new URLSearchParams();
    if (query.trim()) qs.set('q', query.trim());
    if (options.kind && options.kind !== 'all') qs.set('kind', options.kind);
    if (options.regionId) qs.set('regionId', options.regionId);
    qs.set('limit', String(limit));

    const json = await this.tryGetJson<{
      ok?: boolean;
      results?: WorldSearchResult[];
      regions?: CosmicRegion[];
    }>(`/search?${qs.toString()}`);

    if (json?.ok && Array.isArray(json.results)) {
      if (Array.isArray(json.regions) && json.regions.length > 0) {
        ACTIVE_WORLD_CACHE.setRegions(json.regions);
      }
      return json.results;
    }

    // Fallback when running against a pre-restart server: query `/catalog-stars/search` only
    // (the in-memory cache + static catalog search is merged by `searchUniverse`).
    const wantStars = !options.kind || options.kind === 'all' || options.kind === 'star-system';
    if (!wantStars || !query.trim()) return [];
    const stars = await this.searchCatalogStars(query, undefined, limit);
    return stars
      .filter((s) => !options.regionId || s.regionId === options.regionId)
      .slice(0, limit)
      .map((s) => ({
        id: s.sourceId,
        address: s.address,
        name: s.name || s.sourceId,
        subtitle: `${s.spectralClass}-class star${typeof s.distLy === 'number' ? ` · ${s.distLy.toFixed(1)} ly` : ''}`,
        category: 'star',
        kind: 'star-system',
        regionId: s.regionId,
        galaxyAddress: s.galaxyAddress,
        packId: s.packId,
        ...(typeof s.distLy === 'number' ? { distanceLabel: `${s.distLy.toFixed(1)} ly` } : {}),
        isLandmark: s.isLandmark,
      }));
  }

  async getEntityByAddress(address: string): Promise<WorldEntity | null> {
    const res = await this.getJson<{ entity: WorldEntity | null }>(
      `/entity?address=${encodeURIComponent(address)}`,
    );
    return res.entity ?? null;
  }

  async upsertEntity(entity: WorldEntity): Promise<WorldEntity> {
    const res = await this.sendJson<{ entity: WorldEntity }>('PUT', '/entities', entity);
    return res.entity;
  }

  async deleteEntity(id: string): Promise<boolean> {
    const res = await this.sendJson<{ deleted: boolean }>(
      'DELETE',
      `/entities/${encodeURIComponent(id)}`,
    );
    return Boolean(res.deleted);
  }

  async listCivilizations(filter?: {
    readonly regionId?: string;
    readonly packId?: string;
    readonly galaxyAddress?: string;
  }): Promise<readonly CivilizationRecord[]> {
    const qs = new URLSearchParams();
    if (filter?.regionId) qs.set('regionId', filter.regionId);
    if (filter?.packId) qs.set('packId', filter.packId);
    if (filter?.galaxyAddress) qs.set('galaxyAddress', filter.galaxyAddress);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.getJson<{ civilizations: CivilizationRecord[] }>(
      `/civilizations${suffix}`,
    );
    return res.civilizations ?? [];
  }

  async upsertCivilization(civ: CivilizationRecord): Promise<CivilizationRecord> {
    const res = await this.sendJson<{ civilization: CivilizationRecord }>(
      'PUT',
      '/civilizations',
      civ,
    );
    return res.civilization;
  }

  async deleteCivilization(id: string): Promise<boolean> {
    const res = await this.sendJson<{ deleted: boolean }>(
      'DELETE',
      `/civilizations/${encodeURIComponent(id)}`,
    );
    return Boolean(res.deleted);
  }

  async listArchetypes(filter?: {
    readonly packId?: string;
    readonly scope?: 'shipped' | 'local';
  }): Promise<readonly ArchetypeRecord[]> {
    const qs = new URLSearchParams();
    if (filter?.packId) qs.set('packId', filter.packId);
    if (filter?.scope) qs.set('scope', filter.scope);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.getJson<{ archetypes: ArchetypeRecord[] }>(`/archetypes${suffix}`);
    return res.archetypes ?? [];
  }

  async upsertArchetype(archetype: ArchetypeRecord): Promise<ArchetypeRecord> {
    const res = await this.sendJson<{ archetype: ArchetypeRecord }>('PUT', '/archetypes', archetype);
    return res.archetype;
  }

  async deleteArchetype(id: string): Promise<boolean> {
    const res = await this.sendJson<{ deleted: boolean }>(
      'DELETE',
      `/archetypes/${encodeURIComponent(id)}`,
    );
    return Boolean(res.deleted);
  }

  async listConnections(filter?: {
    readonly address?: string;
    readonly packId?: string;
  }): Promise<readonly ConnectionRecord[]> {
    const qs = new URLSearchParams();
    if (filter?.address) qs.set('address', filter.address);
    if (filter?.packId) qs.set('packId', filter.packId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.getJson<{ connections: ConnectionRecord[] }>(`/connections${suffix}`);
    return res.connections ?? [];
  }

  async upsertConnection(connection: ConnectionRecord): Promise<ConnectionRecord> {
    const res = await this.sendJson<{ connection: ConnectionRecord }>(
      'PUT',
      '/connections',
      connection,
    );
    return res.connection;
  }

  async deleteConnection(id: string): Promise<boolean> {
    const res = await this.sendJson<{ deleted: boolean }>(
      'DELETE',
      `/connections/${encodeURIComponent(id)}`,
    );
    return Boolean(res.deleted);
  }

  async listNetworks(): Promise<readonly NetworkWithMembers[]> {
    const res = await this.getJson<{ networks: NetworkWithMembers[] }>('/networks');
    return res.networks ?? [];
  }

  async upsertNetwork(
    network: NetworkRecord,
    members?: readonly NetworkMemberRecord[],
  ): Promise<NetworkWithMembers> {
    const res = await this.sendJson<NetworkWithMembers>('PUT', '/networks', { network, members });
    return { network: res.network, members: res.members };
  }

  async deleteNetwork(id: string): Promise<boolean> {
    const res = await this.sendJson<{ deleted: boolean }>(
      'DELETE',
      `/networks/${encodeURIComponent(id)}`,
    );
    return Boolean(res.deleted);
  }

  async exportPack(packId: string): Promise<WorldPack> {
    const res = await this.getJson<{ pack: WorldPack }>(
      `/pack?packId=${encodeURIComponent(packId)}`,
    );
    return res.pack;
  }

  importPack(pack: WorldPack): Promise<{ imported: number }> {
    return this.sendJson<{ imported: number }>('POST', '/pack', pack);
  }

  async exportSnapshotNdjson(): Promise<string> {
    const res = await fetch(`${this.baseUrl}/snapshot`);
    if (!res.ok) throw new Error(`World API GET /snapshot failed (${res.status})`);
    return res.text();
  }

  async importSnapshotNdjson(ndjson: string): Promise<{ imported: number }> {
    const res = await fetch(`${this.baseUrl}/snapshot`, {
      method: 'POST',
      headers: this.headers(true, 'application/x-ndjson; charset=utf-8'),
      body: ndjson,
    });
    const json = (await res.json()) as { imported: number; error?: string };
    if (!res.ok) throw new Error(json?.error ?? `World API POST /snapshot failed (${res.status})`);
    return { imported: json.imported };
  }
}
