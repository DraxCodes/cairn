/**
 * Interruptible continuous 3D flight controller for v2.
 *
 * Flights advance in double-precision root space along the line between `from` and `to`.
 * Interrupting mid-flight queries the infinite 3D spatial grid at the exact stopped
 * coordinate in O(1) and rebases the camera onto the nearest object without snapping.
 */

import { type Address } from '../../frame/address';
import type { RootPosition } from '../layout';
import { rootPosition } from '../travel';
import type { TravelDrive } from './drives';
import { queryLocalField, type SpatialObject } from './spatial-grid';

export interface FlightState {
  readonly drive: TravelDrive;
  readonly from: Address;
  readonly to: Address;
  readonly startRootPos: RootPosition;
  readonly targetRootPos: RootPosition;
  readonly currentRootPos: RootPosition;
  readonly totalDistanceM: number;
  readonly traveledM: number;
  readonly remainingM: number;
  readonly progress: number;
  readonly elapsedSimS: number;
  readonly arrived: boolean;
}

export interface FlightStopResult {
  readonly stoppedRootPos: RootPosition;
  readonly nearestObject: SpatialObject;
  readonly relativeOffsetM: RootPosition;
  readonly elapsedSimS: number;
}

export function startFlight(
  seed: string,
  from: Address,
  to: Address,
  drive: TravelDrive,
  startOverride?: RootPosition,
  targetOverride?: RootPosition,
): FlightState | null {
  const startRootPos = startOverride ? { ...startOverride } : rootPosition(seed, from);
  const targetRootPos = targetOverride ? { ...targetOverride } : rootPosition(seed, to);
  if (!startRootPos || !targetRootPos) return null;

  const totalDistanceM = Math.hypot(
    targetRootPos.x - startRootPos.x,
    targetRootPos.y - startRootPos.y,
    targetRootPos.z - startRootPos.z,
  );
  if (!(totalDistanceM > 0)) return null;

  return {
    drive,
    from,
    to,
    startRootPos,
    targetRootPos,
    currentRootPos: { ...startRootPos },
    totalDistanceM,
    traveledM: 0,
    remainingM: totalDistanceM,
    progress: 0,
    elapsedSimS: 0,
    arrived: false,
  };
}

/** Smoothly slew camera yaw and pitch toward a target angle along the shortest arc. */
export function slewAngles(
  fromYaw: number,
  fromPitch: number,
  toYaw: number,
  toPitch: number,
  t: number,
): { readonly yaw: number; readonly pitch: number } {
  const clamped = Math.max(0, Math.min(1, t));
  const ease = clamped * clamped * (3 - 2 * clamped);
  const TAU = Math.PI * 2;
  const deltaYaw = ((((toYaw - fromYaw) % TAU) + TAU * 1.5) % TAU) - Math.PI;
  return {
    yaw: fromYaw + deltaYaw * ease,
    pitch: fromPitch + (toPitch - fromPitch) * ease,
  };
}

/**
 * Log-distance deceleration curve from `startDistM` down to `endDistM` over normalized `t ∈ [0, 1]`.
 * Because apparent size scales as `1 / distance`, geometric interpolation produces a steady,
 * natural visual approach as the destination comes into focus.
 */
export function approachDistance(startDistM: number, endDistM: number, t: number): number {
  if (!(startDistM > 0) || !(endDistM > 0)) return endDistM;
  const clamped = Math.max(0, Math.min(1, t));
  const easeOut = 1 - Math.pow(1 - clamped, 3);
  return startDistM * Math.pow(endDistM / startDistM, easeOut);
}

/**
 * Pick a comfortable simulation time-compression rate so visual flight across a trip
 * takes several seconds while still reflecting the selected drive's speed hierarchy
 * (sublight drifts gently, warp/transwarp cruise, slipstream crosses Mpc briskly).
 */
export function visualSimTimeScale(drive: TravelDrive, totalDistanceM: number): number {
  if (drive.speedMPerS === null || !(drive.speedMPerS > 0)) return 1;
  const realDurationS = totalDistanceM / drive.speedMPerS;
  const targetWallSeconds =
    drive.id === 'sublight'
      ? 24
      : drive.id === 'warp'
        ? 10
        : drive.id === 'transwarp'
          ? 8
          : 6.5;
  return Math.max(1, realDurationS / targetWallSeconds);
}

export function stepFlight(
  flight: FlightState,
  dtRealS: number,
  simTimeScale: number = 1,
): FlightState {
  if (flight.arrived || !(dtRealS > 0)) return flight;

  const scale = Math.max(0, simTimeScale);
  const speed = flight.drive.speedMPerS ?? flight.totalDistanceM;
  const deltaM = speed * dtRealS * scale;
  const nextTraveled = Math.min(flight.totalDistanceM, flight.traveledM + deltaM);
  const progress = nextTraveled / flight.totalDistanceM;
  const arrived = nextTraveled >= flight.totalDistanceM;

  const dx = flight.targetRootPos.x - flight.startRootPos.x;
  const dy = flight.targetRootPos.y - flight.startRootPos.y;
  const dz = flight.targetRootPos.z - flight.startRootPos.z;

  const currentRootPos: RootPosition = arrived
    ? { ...flight.targetRootPos }
    : {
        x: flight.startRootPos.x + dx * progress,
        y: flight.startRootPos.y + dy * progress,
        z: flight.startRootPos.z + dz * progress,
      };

  return {
    ...flight,
    currentRootPos,
    traveledM: nextTraveled,
    remainingM: Math.max(0, flight.totalDistanceM - nextTraveled),
    progress,
    elapsedSimS: flight.elapsedSimS + dtRealS * scale,
    arrived,
  };
}

/**
 * Stop an in-progress flight at its exact current 3D root coordinate and locate the nearest
 * addressable object in O(1) so the camera can rebase cleanly to the surrounding space.
 */
export function stopFlight(seed: string, flight: FlightState): FlightStopResult {
  const candidates = queryLocalField(seed, flight.currentRootPos, 1);
  let nearestObject = candidates[0]!;
  let bestDist = Infinity;

  for (const obj of candidates) {
    const d = Math.hypot(
      obj.position.x - flight.currentRootPos.x,
      obj.position.y - flight.currentRootPos.y,
      obj.position.z - flight.currentRootPos.z,
    );
    if (d < bestDist) {
      bestDist = d;
      nearestObject = obj;
    }
  }

  return {
    stoppedRootPos: { ...flight.currentRootPos },
    nearestObject,
    relativeOffsetM: {
      x: flight.currentRootPos.x - nearestObject.position.x,
      y: flight.currentRootPos.y - nearestObject.position.y,
      z: flight.currentRootPos.z - nearestObject.position.z,
    },
    elapsedSimS: flight.elapsedSimS,
  };
}
