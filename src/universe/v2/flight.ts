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
 * Two-stage per-frame advance ceiling for continuous destination approach:
 * 1. In cruise outside `outerZoneM` (star-system LOD reveal distance), cap advance so the camera
 *    enters the outer approach envelope without skipping past the slow reveal band.
 * 2. Inside `(brakeZoneM, outerZoneM]`, decelerate geometrically so planets, belts, rings, and
 *    comets fade in early and expand smoothly over ~0.65 s instead of popping in one warp frame.
 * 3. Inside `brakeZoneM` (`25 * endDistM`), settle smoothly down to orbital parking distance.
 */
export function computeApproachStepAdvanceM(
  prevRemToOrbitM: number,
  endDistM: number,
  outerApproachM: number,
  dt: number,
): number {
  const brakeZoneM = endDistM * 25;
  const outerZoneM = Math.max(brakeZoneM, outerApproachM);
  if (prevRemToOrbitM <= brakeZoneM) {
    return Math.max(endDistM * 1.2 * dt, prevRemToOrbitM * Math.min(0.65, 4.5 * dt));
  }
  if (prevRemToOrbitM <= outerZoneM) {
    return prevRemToOrbitM * Math.min(0.55, 3.0 * dt);
  }
  return Math.max(outerZoneM * 0.4, prevRemToOrbitM - outerZoneM * 0.96);
}

/** Simulation seconds elapsed per real wall-clock second during continuous flight (1 sim day / s). */
export const FLIGHT_SIM_SECONDS_PER_REAL_SECOND = 86_400;

/**
 * Constant simulation time scale used during interactive flight so every drive runs at its
 * own physical speed (`Sublight` ~1.7 AU/s, `Warp` 1 ly/s, `Transwarp` 100 ly/s, `Slipstream`
 * ~0.61 Mpc/s) rather than normalizing every trip to the same wall-clock duration.
 */
export function visualSimTimeScale(_drive: TravelDrive, _totalDistanceM?: number): number {
  return FLIGHT_SIM_SECONDS_PER_REAL_SECOND;
}

/** Seamlessly shift to a different drive mid-flight without snapping or resetting progress. */
export function changeFlightDrive(flight: FlightState, nextDrive: TravelDrive): FlightState {
  return {
    ...flight,
    drive: nextDrive,
  };
}

/**
 * Re-aim an in-flight state at a moving target (e.g. a star orbiting the galactic centre).
 * When `coMoveCurrent` is true (active cruise / braking), carry the ship's current position by
 * 100% of the target's per-frame orbital delta so closing velocity equals the drive's honest
 * speed and the braking envelope never fights cosmetic galactic rotation.
 */
export function trackMovingTarget(
  flight: FlightState,
  liveTarget: RootPosition,
  coMoveCurrent: boolean,
): FlightState {
  const prevTarget = flight.targetRootPos;
  const rawCur = flight.currentRootPos;
  const cur: RootPosition = coMoveCurrent
    ? {
        x: rawCur.x + (liveTarget.x - prevTarget.x),
        y: rawCur.y + (liveTarget.y - prevTarget.y),
        z: rawCur.z + (liveTarget.z - prevTarget.z),
      }
    : { ...rawCur };
  const distLeft = Math.hypot(
    liveTarget.x - cur.x,
    liveTarget.y - cur.y,
    liveTarget.z - cur.z,
  );
  return {
    ...flight,
    startRootPos: cur,
    currentRootPos: cur,
    targetRootPos: { ...liveTarget },
    totalDistanceM: distLeft > 0 ? distLeft : flight.totalDistanceM,
    traveledM: 0,
    remainingM: distLeft,
    progress: distLeft > 0 ? 0 : 1,
    arrived: distLeft <= 0,
  };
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
  const nextRemaining = Math.max(0, flight.remainingM - deltaM);
  const nextTraveled = Math.max(0, flight.totalDistanceM - nextRemaining);
  const progress = flight.totalDistanceM > 0 ? nextTraveled / flight.totalDistanceM : 1;
  const arrived = nextRemaining <= 0;

  const dx = flight.targetRootPos.x - flight.startRootPos.x;
  const dy = flight.targetRootPos.y - flight.startRootPos.y;
  const dz = flight.targetRootPos.z - flight.startRootPos.z;
  const remainingFraction = flight.totalDistanceM > 0 ? nextRemaining / flight.totalDistanceM : 0;

  const currentRootPos: RootPosition = arrived
    ? { ...flight.targetRootPos }
    : nextRemaining < flight.totalDistanceM * 0.5
      ? {
          x: flight.targetRootPos.x - dx * remainingFraction,
          y: flight.targetRootPos.y - dy * remainingFraction,
          z: flight.targetRootPos.z - dz * remainingFraction,
        }
      : {
          x: flight.startRootPos.x + dx * progress,
          y: flight.startRootPos.y + dy * progress,
          z: flight.startRootPos.z + dz * progress,
        };

  return {
    ...flight,
    currentRootPos,
    traveledM: nextTraveled,
    remainingM: nextRemaining,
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
