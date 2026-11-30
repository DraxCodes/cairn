/**
 * Runtime Layer 1 astronomical catalog registry & multi-chunk async loader.
 *
 * Design guarantees:
 * - Zero per-frame allocation or scanning: intergalactic entries are indexed by `cellKey` (`O(1)`)
 *   and galaxy landmarks are indexed by `galaxyAddress` (`O(1)`), lazy-loaded once per galaxy/boot.
 * - No circular imports into `recipes.ts`, `taxonomy.ts`, `names.ts`, or `spatial-grid.ts`.
 */

import { formatAddress, type Address } from '../../frame/address';
import { GALAXY_RADIUS_MAX_M } from '../../render/scale';
import { LY_M, type Vec3 } from '../disc';
import { sectorCountForSize, sectorIndexForAngle } from '../levels';
import {
  AU_M,
  buildCatalogPlanet,
  generateSystem,
  parseCatalogSpectralType,
  resolveCatalogBinaryCompanion,
  type Planet,
  type Star,
  type StarClass,
  type StarSystem,
} from '../system';
import { V2_HOME_GALAXY_ADDRESS, v2NodeAddress, v2ObjectAddress, v2ObjectOf } from '../v2/address';
import { rotateGalaxyPoint, type GalaxyOrientationAngles } from '../v2/galaxy-motion';
import type { Rgb } from '../v2/recipes';
import {
  astroCoordToIntergalacticRootM,
  astroCoordToMilkyWayOffsetM,
  catalogCellCoordsForPosition,
  DEFAULT_MILKY_WAY_ORIENTATION,
  DEFAULT_MILKY_WAY_RADIUS_M,
  formatCellKey,
} from './coords';
import {
  CATALOG_INTERGALACTIC_SLOT_MAX,
  CATALOG_INTERGALACTIC_SLOT_MIN,
  CATALOG_NODE_INDEX_MAX,
  CATALOG_NODE_INDEX_MIN,
  type CatalogIntergalacticEntry,
  type CatalogManifest,
  type CatalogNodeEntry,
  type ResolvedCatalogNode,
  type ResolvedCatalogObject,
} from './types';

const DEG = Math.PI / 180;
const DEFAULT_INTERGALACTIC_RADIUS_M = 3.5e20;

function resolveCatalogStar(
  cls: 'M' | 'K' | 'G' | 'F' | 'A' | 'B' | 'O',
  spectralType?: string,
  starIdOrName?: string,
  subtitle?: string,
): Star {
  return parseCatalogSpectralType(cls as StarClass, spectralType, starIdOrName, subtitle);
}

function defaultNodeColor(entry: CatalogNodeEntry): Rgb {
  if (entry.color) return entry.color;
  switch (entry.kind) {
    case 'nebula':
      return entry.nebulaRecipe?.innerColor ?? [1.0, 0.45, 0.62];
    case 'black-hole':
      return entry.blackHoleRecipe?.innerColor ?? [1.0, 0.82, 0.56];
    case 'supernova':
      return entry.supernovaRecipe?.shellColor ?? [0.45, 0.86, 1.0];
    case 'rogue-star':
      return entry.rogueStarRecipe?.color ?? [0.85, 0.93, 1.0];
    case 'rogue-planet':
      return entry.roguePlanetRecipe?.baseColor ?? [0.55, 0.64, 0.82];
    case 'megastructure':
      return entry.megastructureRecipe?.emissiveColor ?? [0.4, 0.92, 1.0];
    case 'star-system': {
      const cls = entry.starSystem?.spectralClass ?? 'G';
      return resolveCatalogStar(cls, entry.meta?.spectralType, entry.id, entry.subtitle).color;
    }
  }
}

function buildCatalogStarSystem(entry: CatalogNodeEntry, address: Address): StarSystem | null {
  if (entry.kind !== 'star-system') return null;
  const spec = entry.starSystem;
  if (!spec) return null;
  const star = resolveCatalogStar(
    spec.spectralClass ?? 'G',
    entry.meta?.spectralType,
    entry.id,
    entry.subtitle,
  );
  const companion = resolveCatalogBinaryCompanion(entry.id) ?? resolveCatalogBinaryCompanion(entry.name);
  if (!spec.planets || spec.planets.length === 0) {
    const generated = generateSystem('cairn-catalog', address);
    return companion ? { ...generated, star, companion } : { ...generated, star };
  }
  const sortedPlanets = [...spec.planets].sort((a, b) => a.semiMajorAxisAu - b.semiMajorAxisAu);
  const planets: Planet[] = sortedPlanets.map((p, index) =>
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

function rotateWorldToDiscLocal(p: Vec3, orientation: GalaxyOrientationAngles): Vec3 {
  // Inverse of rotateGalaxyPoint (orthogonal transpose: -tilt X, -roll Z, -yaw Y).
  const cx = Math.cos(-orientation.tiltRad);
  const sx = Math.sin(-orientation.tiltRad);
  const x1 = p.x;
  const y1 = p.y * cx - p.z * sx;
  const z1 = p.y * sx + p.z * cx;

  const cz = Math.cos(-orientation.rollRad);
  const sz = Math.sin(-orientation.rollRad);
  const x2 = x1 * cz - y1 * sz;
  const y2 = x1 * sz + y1 * cz;
  const z2 = z1;

  const cy = Math.cos(-orientation.yawRad);
  const sy = Math.sin(-orientation.yawRad);
  return {
    x: x2 * cy + z2 * sy,
    y: y2,
    z: -x2 * sy + z2 * cy,
  };
}

function resolveIntergalacticRadiusM(entry: CatalogIntergalacticEntry): number {
  if (typeof entry.radiusM === 'number' && Number.isFinite(entry.radiusM)) return entry.radiusM;
  if (typeof entry.radiusLy === 'number' && Number.isFinite(entry.radiusLy)) {
    return entry.radiusLy * LY_M;
  }
  if (typeof entry.galaxyRecipe?.radiusM === 'number' && Number.isFinite(entry.galaxyRecipe.radiusM)) {
    return entry.galaxyRecipe.radiusM;
  }
  return DEFAULT_INTERGALACTIC_RADIUS_M;
}

function resolveNodeRadiusM(entry: CatalogNodeEntry): number {
  if (typeof entry.radiusM === 'number' && Number.isFinite(entry.radiusM)) return entry.radiusM;
  if (typeof entry.radiusLy === 'number' && Number.isFinite(entry.radiusLy)) {
    return entry.radiusLy * LY_M;
  }
  if (typeof entry.nebulaRecipe?.radiusM === 'number') return entry.nebulaRecipe.radiusM;
  if (typeof entry.supernovaRecipe?.radiusM === 'number') return entry.supernovaRecipe.radiusM;
  if (typeof entry.blackHoleRecipe?.radiusM === 'number') return entry.blackHoleRecipe.radiusM;
  if (typeof entry.rogueStarRecipe?.radiusM === 'number') return entry.rogueStarRecipe.radiusM;
  if (typeof entry.megastructureRecipe?.radiusM === 'number') return entry.megastructureRecipe.radiusM;
  return entry.kind === 'nebula' ? 12 * LY_M : 1.5 * AU_M;
}

export class CatalogRegistry {
  private manifest: CatalogManifest | null = null;
  private manifestPromise: Promise<CatalogManifest | null> | null = null;
  private intergalacticLoaded = false;
  private intergalacticPromise: Promise<void> | null = null;
  private readonly loadedGalaxies = new Set<string>();
  private readonly galaxyPromises = new Map<string, Promise<void>>();

  private readonly igByCell = new Map<string, ResolvedCatalogObject[]>();
  private readonly igByAddress = new Map<string, ResolvedCatalogObject>();

  private readonly nodesByGalaxy = new Map<string, ResolvedCatalogNode[]>();
  private readonly nodeByAddr = new Map<string, ResolvedCatalogNode>();

  registerIntergalacticEntries(
    entries: readonly CatalogIntergalacticEntry[],
    milkyWayOrientation: GalaxyOrientationAngles = DEFAULT_MILKY_WAY_ORIENTATION,
  ): readonly ResolvedCatalogObject[] {
    const out: ResolvedCatalogObject[] = [];
    for (const entry of entries) {
      if (entry.slot < CATALOG_INTERGALACTIC_SLOT_MIN || entry.slot > CATALOG_INTERGALACTIC_SLOT_MAX) {
        throw new Error(
          `Catalog intergalactic slot ${entry.slot} (${entry.id}) must be within [${CATALOG_INTERGALACTIC_SLOT_MIN}, ${CATALOG_INTERGALACTIC_SLOT_MAX}]`,
        );
      }
      const position = astroCoordToIntergalacticRootM(entry.coord, milkyWayOrientation);
      const cell = catalogCellCoordsForPosition(position);
      const cellKey = formatCellKey(cell.cx, cell.cy, cell.cz);
      const address = v2ObjectAddress(cell.cx, cell.cy, cell.cz, entry.slot);
      const addressStr = formatAddress(address);
      const resolved: ResolvedCatalogObject = {
        entry,
        address,
        addressStr,
        cellKey,
        position,
        radiusM: resolveIntergalacticRadiusM(entry),
      };

      const prev = this.igByAddress.get(addressStr);
      this.igByAddress.set(addressStr, resolved);

      const list = this.igByCell.get(cellKey) ?? [];
      if (prev) {
        const idx = list.findIndex((item) => item.addressStr === addressStr);
        if (idx >= 0) list[idx] = resolved;
        else list.push(resolved);
      } else {
        list.push(resolved);
      }
      this.igByCell.set(cellKey, list);
      out.push(resolved);
    }
    return out;
  }

  registerGalaxyNodes(
    galaxyAddress: Address,
    entries: readonly CatalogNodeEntry[],
    galaxyFrame: {
      readonly radiusM: number;
      readonly orientation: GalaxyOrientationAngles;
    } = {
      radiusM: DEFAULT_MILKY_WAY_RADIUS_M,
      orientation: DEFAULT_MILKY_WAY_ORIENTATION,
    },
  ): readonly ResolvedCatalogNode[] {
    const obj = v2ObjectOf(galaxyAddress) ?? galaxyAddress;
    const galaxyKey = formatAddress(obj);
    const sectorCount = sectorCountForSize(Math.min(1, galaxyFrame.radiusM / GALAXY_RADIUS_MAX_M));
    const homeLocalX = 0.55 * galaxyFrame.radiusM;
    const out: ResolvedCatalogNode[] = [];

    for (const entry of entries) {
      if (entry.nodeIndex < CATALOG_NODE_INDEX_MIN || entry.nodeIndex > CATALOG_NODE_INDEX_MAX) {
        throw new Error(
          `Catalog node index ${entry.nodeIndex} (${entry.id}) must be within [${CATALOG_NODE_INDEX_MIN}, ${CATALOG_NODE_INDEX_MAX}]`,
        );
      }
      const offsetM = astroCoordToMilkyWayOffsetM(entry.coord, galaxyFrame.orientation);
      const discLocal = rotateWorldToDiscLocal(offsetM, galaxyFrame.orientation);
      // Azimuth around the galactic centre (home star sits at discLocal (+0.55 R, 0, 0)).
      const azimuth = Math.atan2(discLocal.z, discLocal.x + homeLocalX);
      const sector = sectorIndexForAngle(azimuth, sectorCount, 0);
      const address = v2NodeAddress(obj, sector, entry.nodeIndex);
      const addressStr = formatAddress(address);

      const resolved: ResolvedCatalogNode = {
        entry,
        galaxyAddress: obj,
        address,
        addressStr,
        offsetM,
        radiusM: resolveNodeRadiusM(entry),
        color: defaultNodeColor(entry),
        brightness: entry.brightness ?? (entry.kind === 'nebula' ? 0.92 : 0.95),
        size: entry.size ?? (entry.kind === 'nebula' ? 1.55 : 1.35),
        system: buildCatalogStarSystem(entry, address),
      };

      const prev = this.nodeByAddr.get(addressStr);
      this.nodeByAddr.set(addressStr, resolved);

      const list = this.nodesByGalaxy.get(galaxyKey) ?? [];
      if (prev) {
        const idx = list.findIndex((item) => item.addressStr === addressStr);
        if (idx >= 0) list[idx] = resolved;
        else list.push(resolved);
      } else {
        list.push(resolved);
      }
      this.nodesByGalaxy.set(galaxyKey, list);
      out.push(resolved);
    }
    return out;
  }

  intergalacticObjectsInCell(cx: number, cy: number, cz: number): readonly ResolvedCatalogObject[] {
    return this.igByCell.get(formatCellKey(cx, cy, cz)) ?? [];
  }

  intergalacticByAddress(address: Address): ResolvedCatalogObject | null {
    const obj = v2ObjectOf(address) ?? address;
    return this.igByAddress.get(formatAddress(obj)) ?? null;
  }

  allIntergalacticObjects(): readonly ResolvedCatalogObject[] {
    return [...this.igByAddress.values()];
  }

  nodesInGalaxy(galaxyAddress: Address): readonly ResolvedCatalogNode[] {
    const obj = v2ObjectOf(galaxyAddress) ?? galaxyAddress;
    return this.nodesByGalaxy.get(formatAddress(obj)) ?? [];
  }

  allNodes(): readonly ResolvedCatalogNode[] {
    return [...this.nodeByAddr.values()];
  }

  nodeByAddress(address: Address): ResolvedCatalogNode | null {
    return this.nodeByAddr.get(formatAddress(address)) ?? null;
  }

  systemFor(address: Address): StarSystem | null {
    return this.nodeByAddress(address)?.system ?? null;
  }

  async loadManifest(baseUrl: string = '/catalog'): Promise<CatalogManifest | null> {
    if (this.manifest) return this.manifest;
    if (typeof fetch !== 'function') return null;
    if (!this.manifestPromise) {
      this.manifestPromise = (async () => {
        try {
          const res = await fetch(`${baseUrl}/manifest.json`);
          if (!res.ok) return null;
          const json = (await res.json()) as CatalogManifest;
          this.manifest = json;
          return json;
        } catch {
          return null;
        }
      })();
    }
    return this.manifestPromise;
  }

  async loadIntergalacticCatalog(
    baseUrl: string = '/catalog',
    milkyWayOrientation: GalaxyOrientationAngles = DEFAULT_MILKY_WAY_ORIENTATION,
  ): Promise<void> {
    if (this.intergalacticLoaded) return;
    if (typeof fetch !== 'function') return;
    if (!this.intergalacticPromise) {
      this.intergalacticPromise = (async () => {
        const manifest = await this.loadManifest(baseUrl);
        if (!manifest) return;
        const chunks = await Promise.all(
          manifest.intergalactic.map(async (rel) => {
            try {
              const res = await fetch(`${baseUrl}/${rel}`);
              if (!res.ok) return [] as CatalogIntergalacticEntry[];
              const parsed = await res.json();
              return Array.isArray(parsed)
                ? (parsed as CatalogIntergalacticEntry[])
                : ((parsed?.entries ?? []) as CatalogIntergalacticEntry[]);
            } catch {
              return [] as CatalogIntergalacticEntry[];
            }
          }),
        );
        for (const entries of chunks) {
          if (entries.length > 0) {
            this.registerIntergalacticEntries(entries, milkyWayOrientation);
          }
        }
        this.intergalacticLoaded = true;
      })();
    }
    await this.intergalacticPromise;
  }

  async loadGalaxyCatalog(
    galaxyAddress: Address,
    baseUrl: string = '/catalog',
    galaxyFrame?: { readonly radiusM: number; readonly orientation: GalaxyOrientationAngles },
  ): Promise<void> {
    const obj = v2ObjectOf(galaxyAddress) ?? galaxyAddress;
    const key = formatAddress(obj);
    if (this.loadedGalaxies.has(key)) return;
    if (typeof fetch !== 'function') return;

    const existing = this.galaxyPromises.get(key);
    if (existing) {
      await existing;
      return;
    }

    const promise = (async () => {
      await this.loadIntergalacticCatalog(baseUrl);
      const manifest = await this.loadManifest(baseUrl);
      if (!manifest) return;
      const chunkPaths = manifest.galaxies[key] ?? [];
      if (chunkPaths.length === 0) {
        this.loadedGalaxies.add(key);
        return;
      }

      const igObj = this.igByAddress.get(key);
      const igOrient = igObj?.entry.galaxyRecipe?.orientation;
      const resolvedFrame = galaxyFrame ?? {
        radiusM: igObj?.radiusM ?? DEFAULT_MILKY_WAY_RADIUS_M,
        orientation:
          igOrient &&
          typeof igOrient.tiltRad === 'number' &&
          typeof igOrient.yawRad === 'number' &&
          typeof igOrient.rollRad === 'number'
            ? {
                tiltRad: igOrient.tiltRad,
                yawRad: igOrient.yawRad,
                rollRad: igOrient.rollRad,
              }
            : DEFAULT_MILKY_WAY_ORIENTATION,
      };

      const chunks = await Promise.all(
        chunkPaths.map(async (rel) => {
          try {
            const res = await fetch(`${baseUrl}/${rel}`);
            if (!res.ok) return [] as CatalogNodeEntry[];
            const parsed = await res.json();
            return Array.isArray(parsed)
              ? (parsed as CatalogNodeEntry[])
              : ((parsed?.entries ?? []) as CatalogNodeEntry[]);
          } catch {
            return [] as CatalogNodeEntry[];
          }
        }),
      );
      for (const entries of chunks) {
        if (entries.length > 0) {
          this.registerGalaxyNodes(obj, entries, resolvedFrame);
        }
      }
      this.loadedGalaxies.add(key);
    })();

    this.galaxyPromises.set(key, promise);
    await promise;
  }

  clear(): void {
    this.manifest = null;
    this.manifestPromise = null;
    this.intergalacticLoaded = false;
    this.intergalacticPromise = null;
    this.loadedGalaxies.clear();
    this.galaxyPromises.clear();
    this.igByCell.clear();
    this.igByAddress.clear();
    this.nodesByGalaxy.clear();
    this.nodeByAddr.clear();
  }

  summary(): {
    readonly intergalacticCount: number;
    readonly galaxyCount: number;
    readonly nodeCount: number;
    readonly loadedGalaxies: readonly string[];
  } {
    return {
      intergalacticCount: this.igByAddress.size,
      galaxyCount: this.nodesByGalaxy.size,
      nodeCount: this.nodeByAddr.size,
      loadedGalaxies: [...this.loadedGalaxies],
    };
  }
}

export const DEFAULT_CATALOG_REGISTRY = new CatalogRegistry();

/** Helper to rotate a disc-local vector cleanly when building custom catalog previews. */
export function rotateCatalogDiscOffset(
  discLocal: Vec3,
  orientation: GalaxyOrientationAngles = DEFAULT_MILKY_WAY_ORIENTATION,
): Vec3 {
  return rotateGalaxyPoint(discLocal, orientation);
}

/** Expose home galaxy constant cleanly for convenience. */
export { V2_HOME_GALAXY_ADDRESS };
