import { describe, expect, it } from 'vitest';
import { formatAddress } from '../../frame/address';
import {
  DEFAULT_DRIVE_REGISTRY,
  V2_HOME_GALAXY_ADDRESS,
  V2_SOL_ADDRESS,
  approachDistance,
  createDriveRegistry,
  slewAngles,
  startFlight,
  stepFlight,
  stopFlight,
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
    expect(registry.list()).toHaveLength(6);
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
      'slipstream',
    );

    const otherNode = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 1, 42);
    expect(DEFAULT_DRIVE_REGISTRY.recommendDrive(V2_SOL_ADDRESS, otherNode).id).toBe('warp');

    const bodyA = { version: 2, levels: [0, 0, 0, 0, 0, 0, 1] };
    const bodyB = { version: 2, levels: [0, 0, 0, 0, 0, 0, 3] };
    expect(DEFAULT_DRIVE_REGISTRY.recommendDrive(bodyA, bodyB).id).toBe('sublight');
  });
});

describe('v2 interruptible continuous flight', () => {
  it('advances monotonically from start to target and arrives cleanly', () => {
    const dest = v2ObjectAddress(1, 0, -1, 0);
    const drive = DEFAULT_DRIVE_REGISTRY.get('slipstream')!;
    let flight = startFlight('ugb-0', V2_HOME_GALAXY_ADDRESS, dest, drive)!;
    expect(flight).not.toBeNull();
    expect(flight.progress).toBe(0);
    expect(flight.arrived).toBe(false);

    const simScale = visualSimTimeScale(drive, flight.totalDistanceM);
    let prevRemaining = flight.remainingM;
    for (let i = 0; i < 6; i += 1) {
      flight = stepFlight(flight, 0.5, simScale);
      expect(flight.remainingM).toBeLessThanOrEqual(prevRemaining);
      prevRemaining = flight.remainingM;
    }

    // Complete remaining flight
    for (let i = 0; i < 30 && !flight.arrived; i += 1) {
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
});
