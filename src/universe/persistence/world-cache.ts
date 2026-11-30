/**
 * In-memory `O(1)` runtime cache for active Layer 2 entities, regions, civilizations,
 * connections, and networks so the render/picking loop never queries storage per frame.
 */

import { formatAddress, type Address } from '../../frame/address';
import { LY_M, type Vec3 } from '../disc';
import { MPC_M, type RootPosition } from '../layout';
import { SOL_SYSTEM } from '../authored/sol';
import {
  AU_M,
  buildCatalogPlanet,
  generateSystem,
  orbitalPeriodSeconds,
  parseCatalogSpectralType,
  resolveCatalogBinaryCompanion,
  SIZE_FRACTION,
  type Planet,
  type Star,
  type StarClass,
  type StarSystem,
} from '../system';
import { packCatalogNodeKey, unpackStarSpectralClass } from './catalog-star-binary';
import {
  astroCoordToIntergalacticRootM,
  astroCoordToMilkyWayOffsetM,
  CATALOG_LOCAL_CELL_SIZE_M,
  catalogCellCoordsForPosition,
  DEFAULT_MILKY_WAY_ORIENTATION,
  formatCellKey,
} from '../catalog/coords';
import type { CatalogStarPlanetSpec } from '../catalog/types';
import { v2ObjectOf } from '../v2/address';
import type { GalaxyOrientationAngles } from '../v2/galaxy-motion';
import type {
  CatalogStarDetail,
  CatalogStarPackedView,
  CivilizationRecord,
  ConnectionRecord,
  CosmicRegion,
  NetworkWithMembers,
  TerritoryShape,
  WorldEntity,
} from './types';

const DEG = Math.PI / 180;

export function resolveRegionAnchorRootM(region: CosmicRegion): RootPosition {
  return {
    x: region.anchorCell.cx * CATALOG_LOCAL_CELL_SIZE_M,
    y: region.anchorCell.cy * CATALOG_LOCAL_CELL_SIZE_M,
    z: region.anchorCell.cz * CATALOG_LOCAL_CELL_SIZE_M,
  };
}

/**
 * Resolve the root-frame position of an intergalactic `WorldEntity` from either
 * `anchorRelativeMpc` (relative to its `CosmicRegion.anchorCell`) or `AstroCoord`.
 */
export function resolveEntityRootPosition(
  entity: WorldEntity,
  regionsById: ReadonlyMap<string, CosmicRegion>,
  milkyWayOrientation: GalaxyOrientationAngles = DEFAULT_MILKY_WAY_ORIENTATION,
): RootPosition | null {
  if (entity.coord && 'anchorRelativeMpc' in entity.coord) {
    const region = regionsById.get(entity.regionId);
    const anchor = region ? resolveRegionAnchorRootM(region) : { x: 0, y: 0, z: 0 };
    return {
      x: anchor.x + entity.coord.anchorRelativeMpc.x * MPC_M,
      y: anchor.y + entity.coord.anchorRelativeMpc.y * MPC_M,
      z: anchor.z + entity.coord.anchorRelativeMpc.z * MPC_M,
    };
  }
  if (entity.coord) {
    const region = regionsById.get(entity.regionId);
    const anchor = region ? resolveRegionAnchorRootM(region) : { x: 0, y: 0, z: 0 };
    const rel = astroCoordToIntergalacticRootM(entity.coord, milkyWayOrientation);
    return {
      x: anchor.x + rel.x,
      y: anchor.y + rel.y,
      z: anchor.z + rel.z,
    };
  }
  if (entity.offsetM) return entity.offsetM;
  return null;
}

/**
 * Resolve a `WorldEntity`'s intra-galactic offset (metres relative to its galaxy's home star).
 */
export function resolveEntityNodeOffsetM(
  entity: WorldEntity,
  galaxyOrientation: GalaxyOrientationAngles = DEFAULT_MILKY_WAY_ORIENTATION,
): Vec3 {
  if (entity.offsetM) return entity.offsetM;
  if (entity.coord && !('anchorRelativeMpc' in entity.coord)) {
    return astroCoordToMilkyWayOffsetM(entity.coord, galaxyOrientation);
  }
  return { x: 0, y: 0, z: 0 };
}

function resolveStarSpec(
  cls: 'M' | 'K' | 'G' | 'F' | 'A' | 'B' | 'O',
  spectralType?: string,
  starIdOrName?: string,
  subtitle?: string,
): Star {
  return parseCatalogSpectralType(cls as StarClass, spectralType, starIdOrName, subtitle);
}

/**
 * Resolve a `StarSystem` from a Layer 2 `WorldEntity` (supporting `templateId: 'sol'` +
 * sparse planet/star overrides so Star Trek / Stargate Sol share real Sol geometry cleanly).
 */
export function resolveEntityStarSystem(entity: WorldEntity): StarSystem | null {
  if (entity.kind !== 'star-system') return null;
  const entitySpectral =
    typeof entity.meta?.spectralType === 'string' ? entity.meta.spectralType : undefined;
  const payload = (entity.payload ?? {}) as {
    readonly starSystem?: {
      readonly spectralClass?: 'M' | 'K' | 'G' | 'F' | 'A' | 'B' | 'O';
      readonly planets?: readonly CatalogStarPlanetSpec[];
    };
    readonly planetOverrides?: Readonly<Record<string, Partial<CatalogStarPlanetSpec>>>;
  };

  if (entity.templateId === 'sol') {
    const overrides = payload.planetOverrides ?? {};
    const planets: Planet[] = SOL_SYSTEM.planets.map((p) => {
      const ov = overrides[p.name];
      if (!ov) return p;
      const semiMajorAxisM =
        typeof ov.semiMajorAxisAu === 'number' ? ov.semiMajorAxisAu * AU_M : p.semiMajorAxisM;
      const cls = ov.class ?? p.class;
      return {
        ...p,
        class: cls,
        semiMajorAxisM,
        orbitalPeriodS: orbitalPeriodSeconds(semiMajorAxisM),
        radiusM: ov.radiusM ?? p.radiusM,
        spinPeriodS: ov.spinPeriodS ?? p.spinPeriodS,
        tiltRad: typeof ov.tiltDeg === 'number' ? ov.tiltDeg * DEG : p.tiltRad,
        atmosphere: ov.atmosphere ?? p.atmosphere,
        hue: ov.hue ?? p.hue,
        surfaceSeed: ov.surfaceSeed ?? p.surfaceSeed,
        sizeFraction: SIZE_FRACTION[cls],
      };
    });
    return {
      version: SOL_SYSTEM.version,
      star: payload.starSystem?.spectralClass
        ? resolveStarSpec(payload.starSystem.spectralClass, entitySpectral, entity.id, entity.subtitle)
        : SOL_SYSTEM.star,
      planets,
      dwarfPlanets: SOL_SYSTEM.dwarfPlanets,
      comets: SOL_SYSTEM.comets,
      belts: SOL_SYSTEM.belts,
    };
  }

  const spec = payload.starSystem;
  if (!spec) return null;
  const star = resolveStarSpec(spec.spectralClass ?? 'G', entitySpectral, entity.id, entity.subtitle);
  const companion = resolveCatalogBinaryCompanion(entity.id) ?? resolveCatalogBinaryCompanion(entity.name);
  const planets: Planet[] = (spec.planets ?? []).map((p, index) =>
    buildCatalogPlanet({
      index,
      name: p.name,
      class: p.class,
      semiMajorAxisM: p.semiMajorAxisAu * AU_M,
      radiusM: p.radiusM,
      phaseRad: (p.meanLongitudeDeg ?? index * 47) * DEG,
      spinPeriodS: p.spinPeriodS,
      tiltRad: p.tiltDeg * DEG,
      atmosphere: p.atmosphere,
      hue: p.hue ?? 0.45,
      surfaceSeed: p.surfaceSeed ?? ((index + 1) * 0.17) % 1,
    }),
  );
  return companion ? { version: 1, star, companion, planets } : { version: 1, star, planets };
}

/** Check whether a galaxy-local coordinate `(pos, discPolar)` lies inside a `TerritoryShape`. */
export function isPointInTerritory(
  territory: TerritoryShape,
  pointOffsetM: Vec3,
  discContext?: { readonly angleRad: number; readonly rNorm: number },
): boolean {
  if (territory.kind === 'sphere') {
    const dx = pointOffsetM.x - territory.centerM.x;
    const dy = pointOffsetM.y - territory.centerM.y;
    const dz = pointOffsetM.z - territory.centerM.z;
    return dx * dx + dy * dy + dz * dz <= territory.radiusM * territory.radiusM;
  }
  if (!discContext) return false;
  if (
    discContext.rNorm < territory.innerRadiusFraction ||
    discContext.rNorm > territory.outerRadiusFraction
  ) {
    return false;
  }
  const TAU = Math.PI * 2;
  const norm = (a: number): number => ((a % TAU) + TAU) % TAU;
  const start = norm(territory.startAngleRad);
  const end = norm(territory.endAngleRad);
  const ang = norm(discContext.angleRad);
  if (start <= end) return ang >= start && ang <= end;
  return ang >= start || ang <= end;
}

export class WorldRuntimeCache {
  private readonly regionsById = new Map<string, CosmicRegion>();
  private readonly igByCell = new Map<string, WorldEntity[]>();
  private readonly igByAddress = new Map<string, WorldEntity>();
  private readonly nodesByGalaxy = new Map<string, WorldEntity[]>();
  private readonly nodeByAddress = new Map<string, WorldEntity>();
  private readonly systemsByAddress = new Map<string, StarSystem>();
  private readonly catalogStarsByGalaxy = new Map<string, CatalogStarPackedView>();
  private readonly catalogStarIndexByGalaxy = new Map<string, Map<number, number>>();
  private readonly catalogStarDetails = new Map<string, CatalogStarDetail>();
  private readonly catalogStarSystems = new Map<string, StarSystem>();
  private readonly civilizations: CivilizationRecord[] = [];
  private readonly connections: ConnectionRecord[] = [];
  private readonly networks: NetworkWithMembers[] = [];

  setRegions(regions: readonly CosmicRegion[]): void {
    this.regionsById.clear();
    for (const r of regions) this.regionsById.set(r.id, r);
  }

  getRegion(regionId: string): CosmicRegion | null {
    return this.regionsById.get(regionId) ?? null;
  }

  listRegions(): readonly CosmicRegion[] {
    return [...this.regionsById.values()];
  }

  setIntergalacticEntities(entities: readonly WorldEntity[]): void {
    this.igByCell.clear();
    this.igByAddress.clear();
    for (const e of entities) {
      if (e.scope !== 'intergalactic') continue;
      this.igByAddress.set(e.address, e);
      const pos = resolveEntityRootPosition(e, this.regionsById);
      const cell = pos
        ? catalogCellCoordsForPosition(pos)
        : null;
      const key =
        e.cellKey ?? (cell ? formatCellKey(cell.cx, cell.cy, cell.cz) : '0.0.0');
      const list = this.igByCell.get(key) ?? [];
      list.push(e);
      this.igByCell.set(key, list);
    }
  }

  setGalaxyEntities(galaxyAddress: string, entities: readonly WorldEntity[]): void {
    const prev = this.nodesByGalaxy.get(galaxyAddress) ?? [];
    for (const old of prev) {
      this.nodeByAddress.delete(old.address);
      this.systemsByAddress.delete(old.address);
    }
    const next: WorldEntity[] = [];
    for (const e of entities) {
      if (e.scope === 'intergalactic') continue;
      next.push(e);
      this.nodeByAddress.set(e.address, e);
      const sys = resolveEntityStarSystem(e);
      if (sys) this.systemsByAddress.set(e.address, sys);
    }
    this.nodesByGalaxy.set(galaxyAddress, next);
  }

  /** Merge a single fetched `WorldEntity` (e.g. search destination) without replacing active cells. */
  upsertEntityCache(entity: WorldEntity): void {
    if (entity.scope === 'intergalactic') {
      this.igByAddress.set(entity.address, entity);
      const pos = resolveEntityRootPosition(entity, this.regionsById);
      const cell = pos ? catalogCellCoordsForPosition(pos) : null;
      const key =
        entity.cellKey ?? (cell ? formatCellKey(cell.cx, cell.cy, cell.cz) : '0.0.0');
      const list = this.igByCell.get(key) ?? [];
      const existingIdx = list.findIndex((item) => item.address === entity.address);
      if (existingIdx >= 0) list[existingIdx] = entity;
      else list.push(entity);
      this.igByCell.set(key, list);
      return;
    }

    this.nodeByAddress.set(entity.address, entity);
    const sys = resolveEntityStarSystem(entity);
    if (sys) this.systemsByAddress.set(entity.address, sys);
    if (entity.galaxyAddress) {
      const list = this.nodesByGalaxy.get(entity.galaxyAddress) ?? [];
      const existingIdx = list.findIndex((item) => item.address === entity.address);
      if (existingIdx >= 0) list[existingIdx] = entity;
      else list.push(entity);
      this.nodesByGalaxy.set(entity.galaxyAddress, list);
    }
  }

  listCachedEntities(): readonly WorldEntity[] {
    return [...this.igByAddress.values(), ...this.nodeByAddress.values()];
  }

  setCivilizations(civs: readonly CivilizationRecord[]): void {
    this.civilizations.length = 0;
    this.civilizations.push(...civs);
  }

  setConnections(conns: readonly ConnectionRecord[]): void {
    this.connections.length = 0;
    this.connections.push(...conns);
  }

  setNetworks(nets: readonly NetworkWithMembers[]): void {
    this.networks.length = 0;
    this.networks.push(...nets);
  }

  intergalacticInCell(cx: number, cy: number, cz: number): readonly WorldEntity[] {
    return this.igByCell.get(formatCellKey(cx, cy, cz)) ?? [];
  }

  intergalacticByAddress(address: Address): WorldEntity | null {
    const obj = v2ObjectOf(address) ?? address;
    return this.igByAddress.get(formatAddress(obj)) ?? null;
  }

  nodesInGalaxy(galaxyAddress: Address): readonly WorldEntity[] {
    const obj = v2ObjectOf(galaxyAddress) ?? galaxyAddress;
    return this.nodesByGalaxy.get(formatAddress(obj)) ?? [];
  }

  nodeByAddr(address: Address): WorldEntity | null {
    return this.nodeByAddress.get(formatAddress(address)) ?? null;
  }

  systemFor(address: Address): StarSystem | null {
    return this.systemsByAddress.get(formatAddress(address)) ?? null;
  }

  private static normalizeGalaxyKey(addrOrStr: Address | string): string {
    if (typeof addrOrStr === 'string') {
      return addrOrStr.replace(/^v\d+\//, '');
    }
    return `${addrOrStr.levels[0] ?? 0}.${addrOrStr.levels[1] ?? 0}.${addrOrStr.levels[2] ?? 0}.${addrOrStr.levels[3] ?? 0}`;
  }

  setGalaxyCatalogStars(galaxyAddress: string, packed: CatalogStarPackedView | null): void {
    const key = WorldRuntimeCache.normalizeGalaxyKey(galaxyAddress);
    this.catalogStarSystems.clear();
    if (!packed || packed.count === 0) {
      this.catalogStarsByGalaxy.delete(key);
      this.catalogStarIndexByGalaxy.delete(key);
      return;
    }
    this.catalogStarsByGalaxy.set(key, packed);
    const idxMap = new Map<number, number>();
    for (let i = 0; i < packed.count; i += 1) {
      idxMap.set(
        packCatalogNodeKey(packed.sector[i]!, packed.nodeIndex[i]!),
        i,
      );
    }
    this.catalogStarIndexByGalaxy.set(key, idxMap);
  }

  catalogStarsInGalaxy(galaxyAddress: Address | string): CatalogStarPackedView | null {
    if (this.catalogStarsByGalaxy.size === 0) return null;
    return this.catalogStarsByGalaxy.get(WorldRuntimeCache.normalizeGalaxyKey(galaxyAddress)) ?? null;
  }

  private lookupCatalogStarIndex(address: Address): {
    readonly packed: CatalogStarPackedView;
    readonly index: number;
  } | null {
    if (this.catalogStarsByGalaxy.size === 0) return null;
    if (address.version !== 2 || address.levels.length < 6) return null;
    const gKey = WorldRuntimeCache.normalizeGalaxyKey(address);
    const idxMap = this.catalogStarIndexByGalaxy.get(gKey);
    if (!idxMap) return null;
    const rowIdx = idxMap.get(
      packCatalogNodeKey(address.levels[4]!, address.levels[5]!),
    );
    if (rowIdx === undefined) return null;
    const packed = this.catalogStarsByGalaxy.get(gKey);
    return packed ? { packed, index: rowIdx } : null;
  }

  hasCatalogStar(address: Address): boolean {
    return this.lookupCatalogStarIndex(address) !== null || this.catalogStarDetail(address) !== null;
  }

  catalogStarOffsetM(address: Address): Vec3 | null {
    const hit = this.lookupCatalogStarIndex(address);
    if (hit) {
      return {
        x: hit.packed.x[hit.index]!,
        y: hit.packed.y[hit.index]!,
        z: hit.packed.z[hit.index]!,
      };
    }
    const detail = this.catalogStarDetail(address);
    return detail ? detail.offsetM : null;
  }

  catalogStarSpectralClass(address: Address): StarClass | 'B' | 'O' | null {
    const hit = this.lookupCatalogStarIndex(address);
    if (!hit) return null;
    return unpackStarSpectralClass(hit.packed.flags[hit.index]!);
  }

  resolveCatalogStarSystem(address: Address): StarSystem | null {
    const hit = this.lookupCatalogStarIndex(address);
    if (!hit) return null;
    const key = formatAddress(address);
    const cached = this.catalogStarSystems.get(key);
    if (cached) return cached;
    const specClass = unpackStarSpectralClass(hit.packed.flags[hit.index]!);
    const generated = generateSystem('cairn-catalog', address);
    const star = resolveStarSpec(specClass);
    const sys: StarSystem = { ...generated, star };
    this.catalogStarSystems.set(key, sys);
    return sys;
  }

  setCatalogStarDetail(detail: CatalogStarDetail): void {
    this.catalogStarDetails.set(detail.address, detail);
  }

  catalogStarDetail(address: Address): CatalogStarDetail | null {
    if (this.catalogStarDetails.size === 0) return null;
    return this.catalogStarDetails.get(formatAddress(address)) ?? null;
  }

  rootPositionForObject(address: Address): RootPosition | null {
    const entity = this.intergalacticByAddress(address);
    if (!entity) return null;
    return resolveEntityRootPosition(entity, this.regionsById);
  }

  radiusForEntity(entity: WorldEntity): number {
    const payload = (entity.payload ?? {}) as {
      readonly radiusM?: number;
      readonly radiusLy?: number;
      readonly galaxyRecipe?: { readonly radiusM?: number };
    };
    if (typeof payload.radiusM === 'number' && Number.isFinite(payload.radiusM)) {
      return payload.radiusM;
    }
    if (typeof payload.radiusLy === 'number' && Number.isFinite(payload.radiusLy)) {
      return payload.radiusLy * LY_M;
    }
    if (typeof payload.galaxyRecipe?.radiusM === 'number') {
      return payload.galaxyRecipe.radiusM;
    }
    return entity.scope === 'intergalactic' ? 4.5e20 : 10 * LY_M;
  }

  connectionsFrom(address: Address): readonly ConnectionRecord[] {
    const addrStr = formatAddress(address);
    return this.connections.filter(
      (c) => c.fromAddress === addrStr || (c.bidirectional && c.toAddress === addrStr),
    );
  }

  listCivilizations(): readonly CivilizationRecord[] {
    return this.civilizations;
  }

  listNetworks(): readonly NetworkWithMembers[] {
    return this.networks;
  }

  /** Format display name, adding region badge only for non-origin regions with common names. */
  formatDisplayName(entity: WorldEntity): string {
    const region = this.regionsById.get(entity.regionId);
    if (region && entity.regionId !== 'local-group' && !entity.name.includes(region.name)) {
      return `${entity.name} · ${region.name}`;
    }
    return entity.name;
  }

  clear(): void {
    this.regionsById.clear();
    this.igByCell.clear();
    this.igByAddress.clear();
    this.nodesByGalaxy.clear();
    this.nodeByAddress.clear();
    this.systemsByAddress.clear();
    this.catalogStarsByGalaxy.clear();
    this.catalogStarIndexByGalaxy.clear();
    this.catalogStarDetails.clear();
    this.catalogStarSystems.clear();
    this.civilizations.length = 0;
    this.connections.length = 0;
    this.networks.length = 0;
  }
}

export const ACTIVE_WORLD_CACHE = new WorldRuntimeCache();
