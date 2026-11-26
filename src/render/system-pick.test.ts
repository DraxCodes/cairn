import { describe, expect, it } from 'vitest';
import { SOL_SYSTEM } from '../universe/authored/sol';
import { AU_M, mapOrbitRadiusUnits } from '../universe/system';
import { projectPoint } from './camera';
import { pickSystemBody } from './system-pick';
import { buildSceneFrame, defaultSystemCamera, displayScaleM } from './system-scene';

describe('system body picking', () => {
  it('picks a planet projected on screen from system overview', () => {
    const camera = defaultSystemCamera(SOL_SYSTEM);
    const frame = buildSceneFrame(SOL_SYSTEM, camera, 0, 16 / 9, 1080);
    const saturn = frame.bodies.find((b) => b.id === 'saturn')!;
    const proj = projectPoint(frame.viewProjection, saturn.center);
    const xPx = (proj.x * 0.5 + 0.5) * 1920;
    const yPx = (0.5 - proj.y * 0.5) * 1080;

    const hit = pickSystemBody(frame, 1920, 1080, xPx, yPx);
    expect(hit).not.toBeNull();
    expect(hit?.id).toBe('saturn');
    expect(hit?.bodyKind).toBe('planet');
  });

  it('picks a moon when hovering directly over it around a focused planet', () => {
    const scale = displayScaleM(SOL_SYSTEM);
    const saturnInit = buildSceneFrame(SOL_SYSTEM, defaultSystemCamera(SOL_SYSTEM), 0, 16 / 9, 1080).bodies.find(
      (b) => b.id === 'saturn',
    )!;
    const cam = {
      x: saturnInit.worldPosM.x,
      y: saturnInit.worldPosM.y + 0.04 * scale,
      z: saturnInit.worldPosM.z + 0.09 * scale,
      yaw: 0,
      pitch: -0.42,
      target: { ...saturnInit.worldPosM },
    };
    const frame = buildSceneFrame(SOL_SYSTEM, cam, 0, 16 / 9, 1080, 0, {
      focusedBodyId: 'saturn',
      focusBlend: 1,
    });
    const titan = frame.bodies.find((b) => b.id === 'titan')!;
    const proj = projectPoint(frame.viewProjection, titan.center);
    const xPx = (proj.x * 0.5 + 0.5) * 1920;
    const yPx = (0.5 - proj.y * 0.5) * 1080;

    const hit = pickSystemBody(frame, 1920, 1080, xPx, yPx);
    expect(hit?.id).toBe('titan');
    expect(hit?.parentId).toBe('saturn');
  });

  it('returns null when the system is faded out into the galaxy view', () => {
    const frame = buildSceneFrame(SOL_SYSTEM, defaultSystemCamera(SOL_SYSTEM), 0, 16 / 9, 1080, 0.85);
    expect(pickSystemBody(frame, 1920, 1080, 960, 540)).toBeNull();
  });

  it('picks the Main Asteroid Belt on the ecliptic plane while planets still win over belts', () => {
    const camera = defaultSystemCamera(SOL_SYSTEM);
    const frame = buildSceneFrame(SOL_SYSTEM, camera, 0, 16 / 9, 1080);

    // Project a point in the middle of the Main Asteroid Belt (2.75 AU) at azimuth 0.8 rad.
    const scale = displayScaleM(SOL_SYSTEM);
    const midUnits = mapOrbitRadiusUnits(2.75 * AU_M, scale, 'orrery');
    const beltPt = {
      x: midUnits * Math.cos(0.8) - camera.x / scale,
      y: -camera.y / scale,
      z: midUnits * Math.sin(0.8) - camera.z / scale,
    };
    const proj = projectPoint(frame.viewProjection, beltPt);
    const xPx = (proj.x * 0.5 + 0.5) * 1920;
    const yPx = (0.5 - proj.y * 0.5) * 1080;

    const beltHit = pickSystemBody(frame, 1920, 1080, xPx, yPx, 12, {
      system: SOL_SYSTEM,
      camera,
      timeSeconds: 0,
    });
    expect(beltHit?.id).toBe('main-asteroid-belt');
    expect(beltHit?.bodyKind).toBe('belt');
    expect(beltHit?.azimuthRad).toBeCloseTo(0.8, 1);

    // Clicking Earth must still pick Earth, not a belt.
    const earth = frame.bodies.find((b) => b.id === 'earth')!;
    const earthProj = projectPoint(frame.viewProjection, earth.center);
    const earthHit = pickSystemBody(
      frame,
      1920,
      1080,
      (earthProj.x * 0.5 + 0.5) * 1920,
      (0.5 - earthProj.y * 0.5) * 1080,
      12,
      { system: SOL_SYSTEM, camera, timeSeconds: 0 },
    );
    expect(earthHit?.id).toBe('earth');
  });
});
