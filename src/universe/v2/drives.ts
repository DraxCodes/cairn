/**
 * Extensible travel drive registry for v2.
 *
 * Any drive is legal for any trip (including sublight across intergalactic space);
 * drives differ in speed, fixed transit time, and whether flight can be interrupted mid-way.
 */

import { ancestorAddress, sameAddress, type Address } from '../../frame/address';
import { LY_M } from '../disc';
import type { TravelMethod } from '../travel';
import { V2_NODE_DEPTH, V2_OBJECT_DEPTH, isV2Address, v2ObjectOf } from './address';

export const SECONDS_PER_DAY = 86_400;
export const SPEED_OF_LIGHT_M_PER_S = 299_792_458;

export type DriveScaleHint = 'system' | 'local' | 'sector' | 'intergalactic' | 'any';

export interface TravelDrive {
  readonly id: string;
  readonly label: string;
  /** Metres per universe second, or `null` for instantaneous/fixed-cost drives (wormhole). */
  readonly speedMPerS: number | null;
  /** Fixed universe seconds elapsed when `speedMPerS === null`. */
  readonly fixedElapsedS?: number;
  readonly scaleHint: DriveScaleHint;
  readonly interruptible: boolean;
  readonly legacyMethod: TravelMethod;
  readonly description: string;
}

export interface DriveTripQuote {
  readonly drive: TravelDrive;
  readonly distanceM: number;
  readonly elapsedS: number;
}

export interface DriveRegistry {
  list(): readonly TravelDrive[];
  get(id: string): TravelDrive | undefined;
  register(drive: TravelDrive): void;
  priceTrip(driveId: string, distanceM: number): DriveTripQuote | null;
  recommendDrive(from: Address, to: Address): TravelDrive;
  recommendDriveForDistance(distanceM: number): TravelDrive;
}

export const DEFAULT_DRIVES: readonly TravelDrive[] = Object.freeze([
  {
    id: 'sublight',
    label: 'Sublight',
    speedMPerS: 0.01 * SPEED_OF_LIGHT_M_PER_S,
    scaleHint: 'system',
    interruptible: true,
    legacyMethod: 'impulse',
    description: '0.01c sublight thruster — meditative free-flight across systems or voids',
  },
  {
    id: 'warp',
    label: 'Warp',
    speedMPerS: LY_M / SECONDS_PER_DAY,
    scaleHint: 'local',
    interruptible: true,
    legacyMethod: 'warp',
    description: '1 ly/day — cruising between neighbouring solar systems',
  },
  {
    id: 'transwarp',
    label: 'Transwarp',
    speedMPerS: (100 * LY_M) / SECONDS_PER_DAY,
    scaleHint: 'sector',
    interruptible: true,
    legacyMethod: 'transwarp',
    description: '100 ly/day — crossing galactic sectors and arms',
  },
  {
    id: 'slipstream',
    label: 'Slipstream',
    speedMPerS: (4_000 * LY_M) / SECONDS_PER_DAY,
    scaleHint: 'intergalactic',
    interruptible: true,
    legacyMethod: 'hyperspace',
    description: '4,000 ly/day — high-speed galactic corridor cruising',
  },
  {
    id: 'hyperdrive',
    label: 'Hyperdrive',
    speedMPerS: (250_000 * LY_M) / SECONDS_PER_DAY,
    scaleHint: 'intergalactic',
    interruptible: true,
    legacyMethod: 'hyperspace',
    description: '250,000 ly/day — intergalactic void corridor',
  },
  {
    id: 'wormhole',
    label: 'Wormhole',
    speedMPerS: null,
    fixedElapsedS: 3_600,
    scaleHint: 'any',
    interruptible: false,
    legacyMethod: 'wormhole',
    description: 'Instant fold — 1 hour transit regardless of distance',
  },
]);

export function createDriveRegistry(
  initial: readonly TravelDrive[] = DEFAULT_DRIVES,
): DriveRegistry {
  const drives = new Map<string, TravelDrive>();
  for (const drive of initial) {
    drives.set(drive.id, drive);
  }

  return {
    list() {
      return [...drives.values()];
    },
    get(id: string) {
      return drives.get(id);
    },
    register(drive: TravelDrive) {
      drives.set(drive.id, drive);
    },
    priceTrip(driveId: string, distanceM: number): DriveTripQuote | null {
      const drive = drives.get(driveId);
      if (!drive || !Number.isFinite(distanceM) || distanceM < 0) return null;
      const elapsedS =
        drive.speedMPerS !== null
          ? distanceM / drive.speedMPerS
          : (drive.fixedElapsedS ?? 3_600);
      return { drive, distanceM, elapsedS };
    },
    recommendDrive(from: Address, to: Address): TravelDrive {
      const fallback = drives.get('slipstream') ?? [...drives.values()][0]!;
      if (isV2Address(from) && isV2Address(to)) {
        const objA = v2ObjectOf(from);
        const objB = v2ObjectOf(to);
        if (objA && objB && !sameAddress(objA, objB)) {
          return drives.get('hyperdrive') ?? fallback;
        }
        if (
          from.levels.length >= V2_NODE_DEPTH &&
          to.levels.length >= V2_NODE_DEPTH &&
          sameAddress(ancestorAddress(from, V2_NODE_DEPTH), ancestorAddress(to, V2_NODE_DEPTH))
        ) {
          return drives.get('sublight') ?? fallback;
        }
        if (from.levels.length >= V2_OBJECT_DEPTH && to.levels.length >= V2_OBJECT_DEPTH) {
          return drives.get('warp') ?? fallback;
        }
      }
      return fallback;
    },
    recommendDriveForDistance(distanceM: number): TravelDrive {
      const fallback = drives.get('slipstream') ?? [...drives.values()][0]!;
      if (!Number.isFinite(distanceM) || distanceM < 0) return fallback;
      const ly = distanceM / LY_M;
      if (ly < 0.05) return drives.get('sublight') ?? fallback;
      if (ly < 25) return drives.get('warp') ?? fallback;
      if (ly < 2_000) return drives.get('transwarp') ?? fallback;
      if (ly < 120_000) return drives.get('slipstream') ?? fallback;
      return drives.get('hyperdrive') ?? fallback;
    },
  };
}

export const DEFAULT_DRIVE_REGISTRY: DriveRegistry = createDriveRegistry();
