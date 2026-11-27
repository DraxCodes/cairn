import { describe, expect, it } from 'vitest';
import { formatAddress } from '../../frame/address';
import { LY_M } from '../disc';
import {
  DEFAULT_DRIVE_REGISTRY,
  FLIGHT_SIM_SECONDS_PER_REAL_SECOND,
  V2_HOME_GALAXY_ADDRESS,
  V2_SOL_ADDRESS,
  approachDistance,
  changeFlightDrive,
  computeApproachStepAdvanceM,
  createDriveRegistry,
  slewAngles,
  startFlight,
  stepFlight,
  stopFlight,
  trackMovingTarget,
  v2NodeAddress,
  v2ObjectAddress,
  visualSimTimeScale,
  type TravelDrive,
} from './index';

describe('v2 TravelDrive registry', () => {
  it('lists all 5 built-in drives and allows registering custom drives dynamically', () => {
    const registry = createDriveRegistry();
    expect(registry.list().map((d) => d.id)).toEqual([
      'sublight',
      'warp',
      'transwarp',
      'slipstream',
      'hyperdrive',
      'wormhole',
    ]);

    const spore: TravelDrive = {
      id: 'spore-jump',
      label: 'Spore',
      speedMPerS: null,
      fixedElapsedS: 120,
      scaleHint: 'any',
      interruptible: false,
      legacyMethod: 'wormhole',
      description: 'Mycelial network jump',
    };
    registry.register(spore);
    expect(registry.get('spore-jump')).toEqual(spore);
    expect(registry.list()).toHaveLength(7);
  });

  it('prices speed-based and fixed-cost drives accurately', () => {
    const warpQuote = DEFAULT_DRIVE_REGISTRY.priceTrip('warp', 9.460_730_472_580_8e15);
    expect(warpQuote).not.toBeNull();
    expect(warpQuote!.elapsedS).toBeCloseTo(86_400, 3);

    const wormholeQuote = DEFAULT_DRIVE_REGISTRY.priceTrip('wormhole', 1e25);
    expect(wormholeQuote).not.toBeNull();
    expect(wormholeQuote!.elapsedS).toBe(3_600);
  });

  it('recommends appropriate drives by address scale', () => {
    const otherGalaxy = v2ObjectAddress(2, -1, 1, 0);
    expect(DEFAULT_DRIVE_REGISTRY.recommendDrive(V2_HOME_GALAXY_ADDRESS, otherGalaxy).id).toBe(
      'hyperdrive',
    );

    const otherNode = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 1, 42);
    expect(DEFAULT_DRIVE_REGISTRY.recommendDrive(V2_SOL_ADDRESS, otherNode).id).toBe('warp');

    const bodyA = { version: 2, levels: [0, 0, 0, 0, 0, 0, 1] };
    const bodyB = { version: 2, levels: [0, 0, 0, 0, 0, 0, 3] };
    expect(DEFAULT_DRIVE_REGISTRY.recommendDrive(bodyA, bodyB).id).toBe('sublight');
  });

  it('auto-selects drive tiers smoothly across distance scales', () => {
    expect(DEFAULT_DRIVE_REGISTRY.recommendDriveForDistance(0.01 * LY_M).id).toBe('sublight');
    expect(DEFAULT_DRIVE_REGISTRY.recommendDriveForDistance(10 * LY_M).id).toBe('warp');
    expect(DEFAULT_DRIVE_REGISTRY.recommendDriveForDistance(300 * LY_M).id).toBe('transwarp');
    expect(DEFAULT_DRIVE_REGISTRY.recommendDriveForDistance(25_000 * LY_M).id).toBe('slipstream');
    expect(DEFAULT_DRIVE_REGISTRY.recommendDriveForDistance(913_000 * LY_M).id).toBe('hyperdrive');
  });
});

describe('v2 interruptible continuous flight', () => {
  it('runs each drive at its own physical speed without normalizing trips to one duration', () => {
    const sublight = DEFAULT_DRIVE_REGISTRY.get('sublight')!;
    const warp = DEFAULT_DRIVE_REGISTRY.get('warp')!;
    const transwarp = DEFAULT_DRIVE_REGISTRY.get('transwarp')!;
    const simScale = visualSimTimeScale(sublight, 100 * LY_M);
    expect(simScale).toBe(FLIGHT_SIM_SECONDS_PER_REAL_SECOND);

    // Sublight over a 100 ly trip should barely dent remaining distance after 3 real seconds
    const startPos = { x: 0, y: 0, z: 0 };
    const endPos = { x: 100 * LY_M, y: 0, z: 0 };
    let flight = startFlight('ugb-0', V2_HOME_GALAXY_ADDRESS, V2_SOL_ADDRESS, sublight, startPos, endPos)!;
    flight = stepFlight(flight, 3.0, simScale);
    expect(flight.arrived).toBe(false);
    expect(flight.remainingM).toBeGreaterThan(99.99 * LY_M);

    // Shifting mid-flight to Warp advances 1 ly/s; shifting to Transwarp advances 100 ly/s
    flight = changeFlightDrive(flight, warp);
    const beforeWarp = flight.remainingM;
    flight = stepFlight(flight, 1.0, simScale);
    expect(beforeWarp - flight.remainingM).toBeCloseTo(1 * LY_M, -10);

    flight = changeFlightDrive(flight, transwarp);
    flight = stepFlight(flight, 1.0, simScale);
    expect(flight.arrived).toBe(true);
    expect(flight.remainingM).toBe(0);
    expect(flight.currentRootPos).toEqual(flight.targetRootPos);
  });

  it('advances slipstream across galactic distances and arrives cleanly', () => {
    const dest = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, 42);
    const drive = DEFAULT_DRIVE_REGISTRY.get('slipstream')!;
    let flight = startFlight(
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      dest,
      drive,
      { x: 0, y: 0, z: 0 },
      { x: 24_000 * LY_M, y: 0, z: 0 },
    )!;
    expect(flight).not.toBeNull();
    expect(flight.progress).toBe(0);
    expect(flight.arrived).toBe(false);

    const simScale = visualSimTimeScale(drive, flight.totalDistanceM);
    flight = stepFlight(flight, 2.0, simScale);
    expect(flight.arrived).toBe(false);
    expect(flight.remainingM).toBeCloseTo(16_000 * LY_M, -14);

    for (let i = 0; i < 12 && !flight.arrived; i += 1) {
      flight = stepFlight(flight, 0.5, simScale);
    }

    expect(flight.arrived).toBe(true);
    expect(flight.progress).toBe(1);
    expect(flight.remainingM).toBe(0);
    expect(flight.currentRootPos).toEqual(flight.targetRootPos);
  });

  it('rebases honestly onto the nearest spatial object when stopped mid-flight', () => {
    const dest = v2ObjectAddress(2, 1, -2, 0);
    const drive = DEFAULT_DRIVE_REGISTRY.get('slipstream')!;
    let flight = startFlight('ugb-0', V2_HOME_GALAXY_ADDRESS, dest, drive)!;
    const simScale = visualSimTimeScale(drive, flight.totalDistanceM);
    flight = stepFlight(flight, 2.0, simScale);
    expect(flight.arrived).toBe(false);

    const stop = stopFlight('ugb-0', flight);
    expect(stop.nearestObject.address.version).toBe(2);
    expect(formatAddress(stop.nearestObject.address).startsWith('v2/')).toBe(true);

    // Reconstructed world position matches exact stopped root coordinate
    const reconstructedX = stop.nearestObject.position.x + stop.relativeOffsetM.x;
    const reconstructedY = stop.nearestObject.position.y + stop.relativeOffsetM.y;
    const reconstructedZ = stop.nearestObject.position.z + stop.relativeOffsetM.z;

    expect(reconstructedX).toBeCloseTo(stop.stoppedRootPos.x, -8);
    expect(reconstructedY).toBeCloseTo(stop.stoppedRootPos.y, -8);
    expect(reconstructedZ).toBeCloseTo(stop.stoppedRootPos.z, -8);
  });

  it('starts from an explicit live camera position without teleporting and slews along the shortest yaw arc', () => {
    const drive = DEFAULT_DRIVE_REGISTRY.get('warp')!;
    const liveCam = { x: 1.4e21, y: -5e20, z: 2.2e20 };
    const destPos = { x: 0, y: 0, z: 0 };
    const flight = startFlight(
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      V2_SOL_ADDRESS,
      drive,
      liveCam,
      destPos,
    )!;
    expect(flight.startRootPos).toEqual(liveCam);
    expect(flight.currentRootPos).toEqual(liveCam);
    expect(flight.targetRootPos).toEqual(destPos);

    // Wrapping across +pi / -pi takes the shortest 0.4 rad path instead of spinning 5.88 rad
    const mid = slewAngles(Math.PI - 0.2, 0, -Math.PI + 0.2, 0.4, 0.5);
    expect(mid.yaw).toBeCloseTo(Math.PI, 4);
    expect(mid.pitch).toBeCloseTo(0.2, 4);
  });

  it('interpolates approachDistance monotonically along a geometric log-ease curve', () => {
    const start = 1400;
    const end = 100;
    expect(approachDistance(start, end, 0)).toBeCloseTo(start, 6);
    expect(approachDistance(start, end, 1)).toBeCloseTo(end, 6);
    const d25 = approachDistance(start, end, 0.25);
    const d50 = approachDistance(start, end, 0.5);
    const d75 = approachDistance(start, end, 0.75);
    expect(d25).toBeLessThan(start);
    expect(d50).toBeLessThan(d25);
    expect(d75).toBeLessThan(d50);
    expect(d75).toBeGreaterThan(end);
  });

  it('closes cleanly through the braking zone onto an orbiting star without stalling', () => {
    const AU_M = 1.495_978_707e11;
    const drive = DEFAULT_DRIVE_REGISTRY.get('slipstream')!;
    const endDistM = 67.05 * AU_M;
    const brakeZoneM = endDistM * 25;
    const simScale = visualSimTimeScale(drive, 26_000 * LY_M);
    const orbitSpeedMPerS = 15.4 * LY_M; // cosmetic galactic orbital motion of Sol (~974,000 AU/s)

    let targetX = 26_000 * LY_M;
    let flight = startFlight(
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      V2_SOL_ADDRESS,
      drive,
      { x: 0, y: 0, z: 0 },
      { x: targetX, y: 0, z: 0 },
    )!;

    // Step at 165 FPS with the same braking clamp main.ts uses (6.5s cruise + ~3.2s brake < 12s)
    const dt = 1 / 165;
    let settled = false;
    for (let step = 0; step < 165 * 12; step += 1) {
      targetX += orbitSpeedMPerS * dt;
      flight = trackMovingTarget(flight, { x: targetX, y: 0, z: 0 }, true);

      const prevRemToOrbitM = Math.max(0, flight.remainingM - endDistM);
      let effDt = dt;
      const maxAdvanceM =
        prevRemToOrbitM <= brakeZoneM
          ? Math.max(endDistM * 0.25 * dt, prevRemToOrbitM * Math.min(0.65, 2.0 * dt))
          : Math.max(brakeZoneM * 0.4, prevRemToOrbitM - brakeZoneM * 0.85);
      const maxDt = maxAdvanceM / (drive.speedMPerS! * simScale);
      if (effDt > maxDt) effDt = maxDt;

      flight = stepFlight(flight, effDt, simScale);
      if (flight.arrived || flight.remainingM <= endDistM * 1.04) {
        settled = true;
        break;
      }
    }

    expect(settled).toBe(true);
    expect(flight.remainingM).toBeLessThanOrEqual(endDistM * 1.04);
  });

  it('allows Warp (1 ly/s) to close on a star orbiting faster in cosmetic galactic rotation', () => {
    const drive = DEFAULT_DRIVE_REGISTRY.get('warp')!;
    const simScale = visualSimTimeScale(drive, 4.2 * LY_M);
    const orbitSpeedMPerS = 15.4 * LY_M;

    let targetZ = 4.2 * LY_M;
    let flight = startFlight(
      'ugb-0',
      V2_SOL_ADDRESS,
      v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, 1),
      drive,
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: targetZ },
    )!;

    const dt = 1 / 60;
    for (let step = 0; step < 60 * 5; step += 1) {
      targetZ += orbitSpeedMPerS * dt;
      flight = trackMovingTarget(flight, { x: 0, y: 0, z: targetZ }, true);
      flight = stepFlight(flight, dt, simScale);
      if (flight.arrived) break;
    }

    expect(flight.arrived).toBe(true);
    expect(flight.remainingM).toBe(0);
  });

  it('uses two-stage deceleration to enter the outer star-system reveal band smoothly without skipping to brakeZoneM', () => {
    const AU_M = 1.495_978_707e11;
    const scaleM = 30.07 * AU_M;
    const endDistM = 2.23 * scaleM;
    const brakeZoneM = endDistM * 25;
    const outerApproachM = 420 * scaleM;
    const dt = 1 / 60;

    // 1. From far cruise, single step enters outerApproachM near 0.96x instead of jumping straight into ~47 * scaleM.
    const cruiseRem = 5_000 * scaleM;
    const advCruise = computeApproachStepAdvanceM(cruiseRem, endDistM, outerApproachM, dt);
    const nextRem = cruiseRem - advCruise;
    expect(nextRem).toBeCloseTo(outerApproachM * 0.96, -8);
    expect(nextRem).toBeGreaterThan(brakeZoneM * 6);

    // 2. Inside (brakeZoneM, outerApproachM], steps smoothly rather than collapsing in 1 frame.
    let rem = nextRem;
    let stepsInRevealBand = 0;
    while (rem > brakeZoneM && stepsInRevealBand < 200) {
      rem -= computeApproachStepAdvanceM(rem, endDistM, outerApproachM, dt);
      stepsInRevealBand += 1;
    }
    expect(stepsInRevealBand).toBeGreaterThanOrEqual(20);
    expect(rem).toBeLessThanOrEqual(brakeZoneM);

    // 3. Inside brakeZoneM, asymptotic settling converges below arrival tolerance.
    for (let i = 0; i < 600 && rem > endDistM * 0.005; i += 1) {
      rem -= computeApproachStepAdvanceM(rem, endDistM, outerApproachM, dt);
    }
    expect(rem).toBeLessThanOrEqual(endDistM * 0.005);
  });

  it('advances small AU steps across 100 Mpc without stalling and settles within 2s from 25*endDistM', () => {
    const AU_M = 1.495_978_707e11;
    const hyperdrive = DEFAULT_DRIVE_REGISTRY.get('hyperdrive')!;
    const farDistM = 3.085_677_58e24; // ~100 Mpc
    let flight = startFlight(
      'ugb-0',
      V2_HOME_GALAXY_ADDRESS,
      v2ObjectAddress(10, 0, 0, 0),
      hyperdrive,
      { x: 0, y: 0, z: 0 },
      { x: farDistM, y: 0, z: 0 },
    )!;
    // Jump near the destination braking zone where remainingM ~ 2 AU while totalDistanceM ~ 100 Mpc.
    flight = {
      ...flight,
      remainingM: 2 * AU_M,
      traveledM: farDistM - 2 * AU_M,
      currentRootPos: { x: farDistM - 2 * AU_M, y: 0, z: 0 },
    };
    const next = stepFlight(flight, 1e-6, 1);
    expect(next.remainingM).toBeLessThan(flight.remainingM);

    const endDistM = 60 * AU_M;
    const outerApproachM = 420 * 30 * AU_M;
    const dt = 1 / 60;
    let rem = endDistM * 25;
    let steps = 0;
    while (rem > endDistM * 0.02 && steps < 120) {
      rem -= computeApproachStepAdvanceM(rem, endDistM, outerApproachM, dt);
      steps += 1;
    }
    expect(rem).toBeLessThanOrEqual(endDistM * 0.02);
  });
});
