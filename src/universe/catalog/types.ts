/**
 * Contracts and address-band constants for Layer 1 real-world astronomical catalogs.
 */

import type { Address } from '../../frame/address';
import type { Vec3 } from '../disc';
import type { RootPosition } from '../layout';
import type { RenderAssetRef } from '../persistence/types';
import type { StarSystem } from '../system';
import type {
  BlackHoleRecipe,
  GalaxyOrientation,
  GalaxyRecipe,
  MegastructureRecipe,
  NebulaRecipe,
  Rgb,
  RoguePlanetRecipe,
  RogueStarRecipe,
  SupernovaRecipe,
} from '../v2/recipes';
import type { IntergalacticKind, NebulaMorphology, NodeKind } from '../v2/taxonomy';
import type { NebulaPoiKind } from '../v2/nebula-interior';

/** Collision-free reserved v2 address bands (ADR-0025). */
export const CATALOG_INTERGALACTIC_SLOT_MIN = 1_000;
export const CATALOG_INTERGALACTIC_SLOT_MAX = 99_999;
export const AUTHORED_INTERGALACTIC_SLOT_MIN = 100_000;

export const CATALOG_NODE_INDEX_MIN = 100_000;
export const CATALOG_NODE_INDEX_MAX = 499_999;
export const AUTHORED_NODE_INDEX_MIN = 500_000;
export const AUTHORED_NODE_INDEX_MAX = 899_999;

export type AstroCoord =
  | {
      readonly galactic: {
        readonly lDeg: number;
        readonly bDeg: number;
        readonly distanceLy?: number;
        readonly distanceMpc?: number;
      };
    }
  | {
      readonly equatorial: {
        readonly raDeg: number;
        readonly decDeg: number;
        readonly distanceLy?: number;
        readonly distanceMpc?: number;
      };
    }
  | {
      readonly offsetM: Vec3;
    };

export interface CatalogMeta {
  readonly catalogIds?: readonly string[];
  readonly constellation?: string;
  readonly spectralType?: string;
  readonly distanceLy?: number;
  readonly distanceMpc?: number;
  readonly massSolar?: number;
  readonly ageMyr?: number;
  readonly description?: string;
  readonly source?: string;
}

export interface CatalogPoiEntry {
  readonly id?: string;
  readonly name: string;
  readonly subtitle?: string;
  readonly kind: NebulaPoiKind;
  readonly offsetLy?: Vec3;
  readonly offsetM?: Vec3;
  readonly localOffset?: Vec3;
  readonly radiusAu?: number;
  readonly radiusLy?: number;
  readonly radiusM?: number;
  readonly tempK?: number;
  readonly color?: Rgb;
  readonly brightness?: number;
  readonly size?: number;
  readonly lightRadius?: number;
  readonly lightIntensity?: number;
}

export interface CatalogIntergalacticEntry {
  readonly id: string;
  readonly slot: number;
  readonly kind: IntergalacticKind;
  readonly name: string;
  readonly subtitle?: string;
  readonly coord: AstroCoord;
  readonly radiusM?: number;
  readonly radiusLy?: number;
  readonly galaxyRecipe?: Partial<GalaxyRecipe> & { readonly orientation?: Partial<GalaxyOrientation> };
  readonly blackHoleRecipe?: Partial<BlackHoleRecipe>;
  readonly rogueStarRecipe?: Partial<RogueStarRecipe>;
  readonly megastructureRecipe?: Partial<MegastructureRecipe>;
  readonly meta?: CatalogMeta;
}

export interface CatalogStarPlanetSpec {
  readonly name: string;
  readonly class: 'rock' | 'super-earth' | 'ice' | 'ocean' | 'gas';
  readonly semiMajorAxisAu: number;
  readonly radiusM: number;
  readonly spinPeriodS: number;
  readonly tiltDeg: number;
  readonly atmosphere: number;
  readonly hue?: number;
  readonly surfaceSeed?: number;
  readonly meanLongitudeDeg?: number;
}

export interface CatalogNodeEntry {
  readonly id: string;
  readonly nodeIndex: number;
  readonly kind: NodeKind;
  readonly name: string;
  readonly subtitle?: string;
  readonly coord: AstroCoord;
  readonly radiusLy?: number;
  readonly radiusM?: number;
  readonly brightness?: number;
  readonly color?: Rgb;
  readonly size?: number;
  readonly nebulaRecipe?: Partial<NebulaRecipe> & { readonly morphology?: NebulaMorphology };
  readonly blackHoleRecipe?: Partial<BlackHoleRecipe>;
  readonly supernovaRecipe?: Partial<SupernovaRecipe>;
  readonly rogueStarRecipe?: Partial<RogueStarRecipe>;
  readonly roguePlanetRecipe?: Partial<RoguePlanetRecipe>;
  readonly megastructureRecipe?: Partial<MegastructureRecipe>;
  readonly starSystem?: {
    readonly spectralClass?: 'M' | 'K' | 'G' | 'F' | 'A' | 'B' | 'O';
    readonly starRadiusM?: number;
    readonly planets?: readonly CatalogStarPlanetSpec[];
  };
  readonly pois?: readonly CatalogPoiEntry[];
  readonly renderAsset?: RenderAssetRef;
  readonly meta?: CatalogMeta;
}

export interface CatalogManifest {
  readonly version: number;
  readonly intergalactic: readonly string[];
  readonly galaxies: Readonly<Record<string, readonly string[]>>;
}

export interface ResolvedCatalogObject {
  readonly entry: CatalogIntergalacticEntry;
  readonly address: Address;
  readonly addressStr: string;
  readonly cellKey: string;
  readonly position: RootPosition;
  readonly radiusM: number;
}

export interface ResolvedCatalogNode {
  readonly entry: CatalogNodeEntry;
  readonly galaxyAddress: Address;
  readonly address: Address;
  readonly addressStr: string;
  readonly offsetM: Vec3;
  readonly radiusM: number;
  readonly color: Rgb;
  readonly brightness: number;
  readonly size: number;
  readonly system: StarSystem | null;
}
