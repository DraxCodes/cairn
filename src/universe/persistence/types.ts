/**
 * Layer 2 persistence & multi-canon worldbuilding types (ADR-0025).
 *
 * All records use string IDs and ISO-8601 UTC timestamps so the schema maps 1:1 between
 * SQLite (`node:sqlite`), PostgreSQL, IndexedDB, and JSON/NDJSON packs.
 */

import type { Vec3 } from '../disc';
import type { AstroCoord } from '../catalog/types';
import type {
  IntergalacticKind,
  MegaStyle,
  NodeKind,
} from '../v2/taxonomy';
import type { Rgb } from '../v2/recipes';

export type RenderAssetKind =
  | 'procedural'
  | 'gltf-mesh'
  | 'modular-kitbash'
  | 'sdf-megastructure'
  | 'planet-maps'
  | 'nebula-volume';

export interface RenderAssetRef {
  readonly kind: RenderAssetKind;
  readonly uri?: string;
  readonly instanceLayout?: string;
  readonly scaleM?: number;
}

export interface CosmicRegion {
  readonly id: string;
  readonly name: string;
  readonly packId: string;
  readonly anchorCell: { readonly cx: number; readonly cy: number; readonly cz: number };
  readonly entryAddress: string;
  readonly lore?: string;
  readonly tags?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type EntityCoord =
  | AstroCoord
  | { readonly anchorRelativeMpc: Vec3 };

export interface WorldEntity {
  readonly id: string;
  /** Canonical Cairn address (`v2/cx.cy.cz.slot` or `v2/cx.cy.cz.slot.sector.node`). */
  readonly address: string;
  readonly scope: 'intergalactic' | 'node' | 'body';
  readonly galaxyAddress?: string | null;
  readonly cellKey?: string | null;
  readonly regionId: string;
  readonly packId: string;
  readonly kind: IntergalacticKind | NodeKind;
  readonly name: string;
  readonly subtitle?: string;
  /** Optional reusable template id (e.g. `'sol'`) for inheriting base planetary systems. */
  readonly templateId?: string;
  readonly coord?: EntityCoord;
  readonly offsetM?: Vec3;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly renderAsset?: RenderAssetRef;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TerritoryShape =
  | {
      readonly kind: 'sphere';
      readonly galaxyAddress?: string;
      readonly centerM: Vec3;
      readonly radiusM: number;
      readonly label?: string;
    }
  | {
      readonly kind: 'disc-wedge';
      readonly galaxyAddress: string;
      readonly startAngleRad: number;
      readonly endAngleRad: number;
      readonly innerRadiusFraction: number;
      readonly outerRadiusFraction: number;
      readonly label?: string;
    };

export interface ArchetypeSpec {
  readonly kind: IntergalacticKind | NodeKind;
  readonly megaStyle?: MegaStyle;
  readonly primaryColor?: Rgb;
  readonly accentColor?: Rgb;
  readonly radiusRangeM?: readonly [number, number];
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface CivilizationRecord {
  readonly id: string;
  readonly name: string;
  readonly regionId: string;
  readonly packId: string;
  readonly parentFactionId?: string;
  readonly era?: string;
  readonly alignment?: string;
  readonly kardashev: 1 | 2 | 3;
  readonly techStyle: MegaStyle;
  readonly homeAddress: string;
  readonly territories: readonly TerritoryShape[];
  readonly installations: readonly string[];
  readonly lore?: string;
  readonly archetypeSpec?: ArchetypeSpec;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ArchetypeRecord {
  readonly id: string;
  readonly name: string;
  readonly packId: string;
  readonly scope: 'shipped' | 'local';
  readonly kind: IntergalacticKind | NodeKind;
  readonly weight: number;
  readonly spec: ArchetypeSpec;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ConnectionKind =
  | 'wormhole'
  | 'supergate'
  | 'conduit'
  | 'hyperlane'
  | 'slipstream';

export interface ConnectionRecord {
  readonly id: string;
  readonly name: string;
  readonly packId: string;
  readonly kind: ConnectionKind;
  readonly fromAddress: string;
  readonly toAddress: string;
  readonly bidirectional: boolean;
  readonly travelSeconds?: number;
  readonly requiredDrive?: string;
  readonly visualStyle?: string;
  readonly lore?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type NetworkKind =
  | 'stargate'
  | 'mass-relay'
  | 'slipstream-hub'
  | 'warp-beacon';

export interface NetworkRecord {
  readonly id: string;
  readonly name: string;
  readonly packId: string;
  readonly kind: NetworkKind;
  readonly regionId?: string;
  readonly lore?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NetworkMemberRecord {
  readonly id: string;
  readonly networkId: string;
  readonly address: string;
  readonly code?: string;
  readonly label?: string;
  readonly tier?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NetworkWithMembers {
  readonly network: NetworkRecord;
  readonly members: readonly NetworkMemberRecord[];
}

export interface WorldPack {
  readonly version: number;
  readonly packId: string;
  readonly exportedAt: string;
  readonly regions: readonly CosmicRegion[];
  readonly entities: readonly WorldEntity[];
  readonly civilizations: readonly CivilizationRecord[];
  readonly archetypes: readonly ArchetypeRecord[];
  readonly connections: readonly ConnectionRecord[];
  readonly networks: readonly NetworkRecord[];
  readonly networkMembers: readonly NetworkMemberRecord[];
}

export type CatalogSpectralClass = 'M' | 'K' | 'G' | 'F' | 'A' | 'B' | 'O';

export interface CatalogStarPackedView {
  readonly galaxyAddress: string;
  readonly count: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly z: Float64Array;
  readonly sector: Int32Array;
  readonly nodeIndex: Int32Array;
  readonly brightness: Float32Array;
  readonly size: Float32Array;
  readonly colorRgb: Uint8Array;
  readonly flags: Uint8Array;
}

export interface CatalogStarDetail {
  readonly address: string;
  readonly galaxyAddress: string;
  readonly regionId: string;
  readonly packId: string;
  readonly source: string;
  readonly sourceId: string;
  readonly sector: number;
  readonly nodeIndex: number;
  readonly name?: string;
  readonly spectralClass: CatalogSpectralClass;
  readonly offsetM: Vec3;
  readonly color: Rgb;
  readonly brightness: number;
  readonly size: number;
  readonly absMag?: number;
  readonly appMag?: number;
  readonly distLy?: number;
  readonly raDeg?: number;
  readonly decDeg?: number;
  readonly lDeg?: number;
  readonly bDeg?: number;
  readonly tempK?: number;
  readonly cell: { readonly x: number; readonly y: number; readonly z: number };
  readonly isLandmark: boolean;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type WorldSearchCategory =
  | 'region'
  | 'entity'
  | 'star'
  | 'civilization'
  | 'origin'
  | 'address';

export interface WorldSearchOptions {
  readonly kind?: string;
  readonly regionId?: string;
  readonly limit?: number;
}

export interface WorldSearchResult {
  readonly id: string;
  readonly address: string;
  readonly name: string;
  readonly subtitle?: string;
  readonly category: WorldSearchCategory;
  readonly kind: string;
  readonly regionId?: string;
  readonly regionName?: string;
  readonly galaxyAddress?: string;
  readonly packId?: string;
  readonly distanceLabel?: string;
  readonly isLandmark?: boolean;
}

export interface WorldStoreStatus {
  readonly ok: boolean;
  readonly backend: 'sqlite' | 'postgres' | 'indexeddb' | 'memory';
  readonly schemaVersion: number;
  readonly writable: boolean;
  readonly authRequired: boolean;
  readonly counts: {
    readonly regions: number;
    readonly entities: number;
    readonly civilizations: number;
    readonly archetypes: number;
    readonly connections: number;
    readonly networks: number;
    readonly catalogStars?: number;
  };
}

export interface WorldStore {
  getStatus(): Promise<WorldStoreStatus>;
  listRegions(): Promise<readonly CosmicRegion[]>;
  upsertRegion(region: CosmicRegion): Promise<CosmicRegion>;
  deleteRegion(id: string): Promise<boolean>;

  queryByGalaxy(galaxyAddress: string): Promise<readonly WorldEntity[]>;
  queryByCells(cellKeys: readonly string[]): Promise<readonly WorldEntity[]>;
  queryGalaxyStarsBinary?(galaxyAddress: string, limit?: number): Promise<CatalogStarPackedView | null>;
  getCatalogStarByAddress?(address: string): Promise<CatalogStarDetail | null>;
  searchCatalogStars?(
    query: string,
    galaxyAddress?: string,
    limit?: number,
  ): Promise<readonly CatalogStarDetail[]>;
  searchWorld?(
    query: string,
    options?: WorldSearchOptions,
  ): Promise<readonly WorldSearchResult[]>;
  getEntityByAddress(address: string): Promise<WorldEntity | null>;
  upsertEntity(entity: WorldEntity): Promise<WorldEntity>;
  deleteEntity(id: string): Promise<boolean>;

  listCivilizations(filter?: {
    readonly regionId?: string;
    readonly packId?: string;
    readonly galaxyAddress?: string;
  }): Promise<readonly CivilizationRecord[]>;
  upsertCivilization(civ: CivilizationRecord): Promise<CivilizationRecord>;
  deleteCivilization(id: string): Promise<boolean>;

  listArchetypes(filter?: { readonly packId?: string; readonly scope?: 'shipped' | 'local' }): Promise<readonly ArchetypeRecord[]>;
  upsertArchetype(archetype: ArchetypeRecord): Promise<ArchetypeRecord>;
  deleteArchetype(id: string): Promise<boolean>;

  listConnections(filter?: { readonly address?: string; readonly packId?: string }): Promise<readonly ConnectionRecord[]>;
  upsertConnection(connection: ConnectionRecord): Promise<ConnectionRecord>;
  deleteConnection(id: string): Promise<boolean>;

  listNetworks(): Promise<readonly NetworkWithMembers[]>;
  upsertNetwork(network: NetworkRecord, members?: readonly NetworkMemberRecord[]): Promise<NetworkWithMembers>;
  deleteNetwork(id: string): Promise<boolean>;

  exportPack(packId: string): Promise<WorldPack>;
  importPack(pack: WorldPack): Promise<{ imported: number }>;
  exportSnapshotNdjson(): Promise<string>;
  importSnapshotNdjson(ndjson: string): Promise<{ imported: number }>;
}
