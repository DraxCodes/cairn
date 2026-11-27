import { describe, expect, it } from 'vitest';
import { parseAddressOrThrow } from '../frame/address';
import {
  APPROACH_SYSTEM_MAX_DIST_M,
  BODY_MESH_KIND,
  BODY_VISUAL_PROFILE,
  NEAR_UNITS,
  STAR_CORE_RADIUS,
  STAR_DISPLAY_RADIUS,
  STAR_MIN_PX,
  buildSceneFrame,
  computeApproachSystemLod,
  defaultSystemCamera,
  displayScaleM,
  hasAtmosphereShell,
  hueToRgb,
  planetColor,
  resolveBodyMeshKind,
  resolveBodyOblateness,
  resolveBodyVisualProfile,
} from './system-scene';
import { FOV_Y_RAD, cameraBasis, projectPoint } from './camera';
import {
  AU_M,
  describeSystem,
  displayOrbitRadius,
  displayPosition,
  generateSystem,
  type StarSystem,
} from '../universe/system';
import { SOL_SYSTEM } from '../universe/authored/sol';

const SYSTEM: StarSystem = generateSystem('ugb-0000', parseAddressOrThrow('v1/4.-2.7'));
const ASPECT = 16 / 9;

describe('scene assembly', () => {
  it('puts the star where the camera says it is, in display units', () => {
    const camera = defaultSystemCamera(SYSTEM);
    const scene = buildSceneFrame(SYSTEM, camera, 0, ASPECT);
    const scale = displayScaleM(SYSTEM);

    expect(scene.starCenter.x).toBeCloseTo(-camera.x / scale, 12);
    expect(scene.starCenter.y).toBeCloseTo(-camera.y / scale, 12);
    expect(scene.starCenter.z).toBeCloseTo(-camera.z / scale, 12);
  });

  it('places every planet on its 3D displayed Keplerian position', () => {
    const camera = defaultSystemCamera(SYSTEM);
    const scene = buildSceneFrame(SYSTEM, camera, 12_345, ASPECT);
    const scale = displayScaleM(SYSTEM);

    scene.planets.forEach((planet, index) => {
      const expectedPos = displayPosition(SYSTEM.planets[index]!, SYSTEM, 12_345);
      const worldX = planet.center.x * scale + camera.x;
      const worldY = planet.center.y * scale + camera.y;
      const worldZ = planet.center.z * scale + camera.z;
      expect(worldX).toBeCloseTo(expectedPos.x, 3);
      expect(worldY).toBeCloseTo(expectedPos.y, 3);
      expect(worldZ).toBeCloseTo(expectedPos.z, 3);
      expect(scene.orbitRadii[index]).toBeCloseTo(displayOrbitRadius(SYSTEM.planets[index]!, SYSTEM), 12);
    });
  });

  it('keeps every uploaded coordinate small, even for a camera at 10¹¹ m', () => {
    // The whole point of ADR-0008: nothing absolute reaches the GPU. Every float32 here must be
    // a fraction of a unit, not a fraction of an astronomical unit.
    const scale = displayScaleM(SYSTEM);
    const camera = {
      x: 1.49e11,
      y: 2.5 * scale,
      z: 3e11,
      yaw: 0.4,
      pitch: -0.6,
      target: { x: 0, y: 0, z: 0 },
    };
    const scene = buildSceneFrame(SYSTEM, camera, 1e6, ASPECT);

    const magnitudes = [
      ...scene.planets.flatMap((planet) => [
        Math.abs(planet.center.x),
        Math.abs(planet.center.y),
        Math.abs(planet.center.z),
        planet.radius,
      ]),
      Math.abs(scene.starCenter.x),
      Math.abs(scene.starCenter.y),
      Math.abs(scene.starCenter.z),
    ];

    for (const magnitude of magnitudes) {
      expect(Number.isFinite(magnitude)).toBe(true);
      // At 13 AU = 1 unit, a camera 2 AU away is ~0.15 units. Nothing should approach float32's
      // useful range at this scale.
      expect(magnitude).toBeLessThan(1e4);
    }
  });

  it('moves planets between two times, and returns to the same place after a full period', () => {
    const camera = defaultSystemCamera(SYSTEM);
    const planet = SYSTEM.planets[0]!;
    const a = buildSceneFrame(SYSTEM, camera, 0, ASPECT).planets[0]!;
    const b = buildSceneFrame(SYSTEM, camera, planet.orbitalPeriodS / 4, ASPECT).planets[0]!;
    expect(Math.hypot(a.center.x - b.center.x, a.center.z - b.center.z)).toBeGreaterThan(1e-6);

    const wrapped = buildSceneFrame(SYSTEM, camera, planet.orbitalPeriodS, ASPECT).planets[0]!;
    expect(wrapped.center.x).toBeCloseTo(a.center.x, 9);
    expect(wrapped.center.z).toBeCloseTo(a.center.z, 9);
  });

  it('spins each planet at its own rate', () => {
    const camera = defaultSystemCamera(SYSTEM);
    const oneHour = 3600;
    const scene = buildSceneFrame(SYSTEM, camera, oneHour, ASPECT);
    scene.planets.forEach((planet, index) => {
      const source = SYSTEM.planets[index]!;
      expect(planet.spinRad).toBeCloseTo((2 * Math.PI * oneHour) / source.spinPeriodS, 12);
    });
  });

  it('frames the whole system inside the viewport', () => {
    // A default framing that crops the outermost orbit is a bug you only see in a screenshot.
    const camera = defaultSystemCamera(SYSTEM);
    const scene = buildSceneFrame(SYSTEM, camera, 0, ASPECT);
    const basis = cameraBasis(camera.yaw, camera.pitch);

    for (const planet of scene.planets) {
      // Depth along the view direction: `dot(p, forward)` is positive in front of the camera.
      const depth =
        planet.center.x * basis.forward.x +
        planet.center.y * basis.forward.y +
        planet.center.z * basis.forward.z;
      expect(depth).toBeGreaterThan(0);
      expect(depth).toBeGreaterThan(10 * NEAR_UNITS);

      // The real check: the projection keeps it on screen, not merely in front.
      const projected = projectPoint(scene.viewProjection, planet.center);
      expect(Math.abs(projected.x)).toBeLessThan(1);
      expect(Math.abs(projected.y)).toBeLessThan(1);
    }
  });

  it('draws the outermost orbit across a useful share of the frame', () => {
    // An orrery that renders at a third of the viewport is a thumbprint, not a system; one whose
    // ring leaves the frame is a crop. Both ends are asserted, because both were bugs.
    const camera = defaultSystemCamera(SYSTEM);
    const scene = buildSceneFrame(SYSTEM, camera, 0, ASPECT);
    const outermost = scene.planets[scene.planets.length - 1]!;
    const scale = displayScaleM(SYSTEM);

    let minX = Infinity;
    let maxX = -Infinity;
    let maxAbsY = 0;
    for (let step = 0; step < 128; step += 1) {
      const angle = (step / 128) * Math.PI * 2;
      const projected = projectPoint(scene.viewProjection, {
        x: Math.cos(angle) - camera.x / scale,
        y: -camera.y / scale,
        z: Math.sin(angle) - camera.z / scale,
      });
      minX = Math.min(minX, projected.x);
      maxX = Math.max(maxX, projected.x);
      maxAbsY = Math.max(maxAbsY, Math.abs(projected.y));
    }

    expect(maxX - minX).toBeGreaterThan(0.6);
    expect(maxAbsY).toBeLessThan(0.95);
    expect(Math.abs(outermost.center.y + camera.y / scale)).toBeLessThan(0.15);
  });

  it('relaxes planet radius on focus and keeps moons strictly outside planets and rings', () => {
    const saturnOverview = buildSceneFrame(SOL_SYSTEM, defaultSystemCamera(SOL_SYSTEM), 0, ASPECT);
    const saturnBase = saturnOverview.bodies.find((b) => b.id === 'saturn')!;
    const saturnFocused = buildSceneFrame(SOL_SYSTEM, defaultSystemCamera(SOL_SYSTEM), 0, ASPECT, 1080, 0, {
      focusedBodyId: 'saturn',
      focusBlend: 1,
    });
    const saturnRelaxed = saturnFocused.bodies.find((b) => b.id === 'saturn')!;
    expect(saturnRelaxed.radius).toBeLessThan(saturnBase.radius * 0.5);

    const saturnRing = saturnFocused.rings.find((r) => r.parentId === 'saturn')!;
    const saturnMoons = saturnFocused.bodies.filter((b) => b.parentId === 'saturn');
    expect(saturnMoons.length).toBeGreaterThanOrEqual(7);
    for (const moon of saturnMoons) {
      const dist = Math.hypot(
        moon.center.x - saturnRelaxed.center.x,
        moon.center.y - saturnRelaxed.center.y,
        moon.center.z - saturnRelaxed.center.z,
      );
      expect(dist - moon.radius).toBeGreaterThan(saturnRing.outerRadius);
    }
    expect(saturnFocused.moonOrbits.length).toBe(saturnMoons.length);
  });

  it('adapts the near plane tighter when zoomed close to a focused body', () => {
    const scale = displayScaleM(SOL_SYSTEM);
    const saturnBase = buildSceneFrame(SOL_SYSTEM, defaultSystemCamera(SOL_SYSTEM), 0, ASPECT).bodies.find(
      (b) => b.id === 'saturn',
    )!;
    const cam = {
      x: saturnBase.worldPosM.x,
      y: saturnBase.worldPosM.y + 0.02 * scale,
      z: saturnBase.worldPosM.z + 0.04 * scale,
      yaw: 0,
      pitch: -0.45,
      target: { ...saturnBase.worldPosM },
    };
    const focused = buildSceneFrame(SOL_SYSTEM, cam, 0, ASPECT, 1080, 0, {
      focusedBodyId: 'saturn',
      focusBlend: 1,
    });
    expect(focused.nearUnits).toBeLessThan(NEAR_UNITS);
    expect(focused.nearUnits).toBeGreaterThanOrEqual(1e-6);
  });

  it('scales down the star core and inner planets in 1:1 true orbit mode so Mercury is not occluded', () => {
    const trueFrame = buildSceneFrame(
      SOL_SYSTEM,
      defaultSystemCamera(SOL_SYSTEM),
      0,
      ASPECT,
      1080,
      0,
      { orbitScaleMode: 'true' },
    );
    const mercury = trueFrame.planets[0]!;
    const scale = displayScaleM(SOL_SYSTEM);
    const mercuryDistUnits = Math.hypot(mercury.worldPosM.x, mercury.worldPosM.y, mercury.worldPosM.z) / scale;
    expect(trueFrame.starCoreRadius).toBeLessThan(mercuryDistUnits);
    expect(mercury.radius).toBeLessThan(mercuryDistUnits);
  });

  it('spawns a local 3D asteroid cluster with tight near plane only when a belt is focused', () => {
    const overview = buildSceneFrame(SOL_SYSTEM, defaultSystemCamera(SOL_SYSTEM), 0, ASPECT);
    expect(overview.bodies.some((b) => b.bodyKind === 'asteroid')).toBe(false);

    const scale = displayScaleM(SOL_SYSTEM);
    const cam = {
      x: 0.28 * scale,
      y: 0.01 * scale,
      z: 0.02 * scale,
      yaw: 0,
      pitch: -0.4,
      target: { x: 0.28 * scale, y: 0, z: 0 },
    };
    const beltFrame = buildSceneFrame(SOL_SYSTEM, cam, 0, ASPECT, 1080, 0, {
      focusedBodyId: 'main-asteroid-belt',
      focusBlend: 1,
      beltAzimuthRad: 0,
    });
    const asteroids = beltFrame.bodies.filter((b) => b.bodyKind === 'asteroid');
    expect(asteroids.length).toBe(16);
    expect(asteroids[0]?.name).toBe('4 Vesta');
    expect(beltFrame.nearUnits).toBeLessThan(NEAR_UNITS);
  });

  it('holds the framing at 16:9, 21:9 and 4:3', () => {
    // The near edge of the orbit is what clips, and it is driven by the vertical field of view,
    // so a wider or narrower window must not push the ring out of frame.
    for (const aspect of [16 / 9, 21 / 9, 4 / 3]) {
      const camera = defaultSystemCamera(SYSTEM);
      const scene = buildSceneFrame(SYSTEM, camera, 0, aspect);
      const scale = displayScaleM(SYSTEM);
      let maxAbs = 0;
      for (let step = 0; step < 128; step += 1) {
        const angle = (step / 128) * Math.PI * 2;
        const projected = projectPoint(scene.viewProjection, {
          x: Math.cos(angle) - camera.x / scale,
          y: -camera.y / scale,
          z: Math.sin(angle) - camera.z / scale,
        });
        maxAbs = Math.max(maxAbs, Math.abs(projected.x), Math.abs(projected.y));
      }
      expect(maxAbs, `aspect ${aspect.toFixed(2)}`).toBeLessThan(1);
    }
  });

  it('reports the orrery exaggeration for the HUD, per planet', () => {
    const scene = buildSceneFrame(SYSTEM, defaultSystemCamera(SYSTEM), 0, ASPECT);
    for (const planet of scene.planets) {
      expect(planet.exaggeration).toBeGreaterThan(100);
      expect(planet.realRadiusM).toBeGreaterThan(0);
      expect(planet.semiMajorAxisM / AU_M).toBeGreaterThan(0.1);
    }
  });
});

describe('presentation constants', () => {
  it('puts the near plane well in front of every body it frames', () => {
    // Near-vs-radius is the wrong comparison: what matters is the distance from the camera to
    // the nearest surface, because that is what must not fall inside the near plane.
    const camera = defaultSystemCamera(SYSTEM);
    const scale = displayScaleM(SYSTEM);
    const scene = buildSceneFrame(SYSTEM, camera, 0, ASPECT);
    const eye = { x: camera.x / scale, y: camera.y / scale, z: camera.z / scale };

    let nearestSurface = Infinity;
    for (const planet of scene.planets) {
      const centre = { x: eye.x + planet.center.x, y: eye.y + planet.center.y, z: eye.z + planet.center.z };
      const surface = Math.hypot(centre.x - eye.x, centre.y - eye.y, centre.z - eye.z) - planet.radius;
      nearestSurface = Math.min(nearestSurface, surface);
    }

    expect(nearestSurface).toBeGreaterThan(100 * NEAR_UNITS);
    expect(STAR_DISPLAY_RADIUS).toBeGreaterThan(NEAR_UNITS);
  });

  it('gives the star an occluding core strictly inside its glare', () => {
    // The core is the only part of the star that writes depth. If it ever grew to the glare's
    // radius the billboard's flat depth would start clipping bodies in front of the star; if it
    // vanished, planets behind the sun would paint over it again. The glare quad is wider than
    // the core (it was widened to 0.135 for the corona's tail) and the occluder did not move.
    expect(STAR_CORE_RADIUS).toBeGreaterThan(0);
    expect(STAR_CORE_RADIUS).toBeLessThan(STAR_DISPLAY_RADIUS);
    expect(STAR_CORE_RADIUS).toBeLessThan(0.5 * STAR_DISPLAY_RADIUS);

    const scene = buildSceneFrame(SYSTEM, defaultSystemCamera(SYSTEM), 0, ASPECT);
    expect(scene.starCoreRadius).toBe(STAR_CORE_RADIUS);
    expect(scene.starRadius).toBe(STAR_DISPLAY_RADIUS);
  });

  it('keeps the home star a findable point through the crossfade', () => {
    // At galaxy distance the glare quad is far below a pixel; the identity floor is what stops
    // "the one point the eye can find" from becoming no point at all (issue 04 D5).
    const distance = 6e21;
    const pitch = -0.639;
    const camera = {
      x: 0,
      y: -Math.sin(pitch) * distance,
      z: Math.cos(pitch) * distance,
      yaw: 0,
      pitch,
      target: { x: 0, y: 0, z: 0 },
    };
    const scene = buildSceneFrame(SYSTEM, camera, 0, ASPECT, 1080, 0.9);
    expect(scene.lod).toBe(0.9);
    expect(scene.starRadius).toBeGreaterThan(STAR_DISPLAY_RADIUS);

    const scale = displayScaleM(SYSTEM);
    const distanceUnits = Math.hypot(camera.x, camera.y, camera.z) / scale;
    const focalPx = 1080 / (2 * Math.tan(FOV_Y_RAD / 2));
    expect((scene.starRadius / distanceUnits) * focalPx).toBeCloseTo(STAR_MIN_PX, 6);
  });

  it('maps hues to bounded, unsaturated colours', () => {
    for (const hue of [0, 0.15, 0.5, 0.83, 1, 1.4, -0.3]) {
      const [r, g, b] = hueToRgb(hue);
      for (const channel of [r, g, b]) {
        expect(channel).toBeGreaterThanOrEqual(0);
        // Damped on purpose: nothing is fully saturated, so the star stays the brightest thing.
        expect(channel).toBeLessThanOrEqual(0.56);
      }
    }
  });

  it('gives each class its own colour band, so a gas giant is never lime green', () => {
    // Colour follows class, not the hue wheel. The eye rejects a green gas giant before it can
    // say why, and a generator free to pick any hue will produce one.
    const wide: StarSystem = generateSystem('ugb-0000', parseAddressOrThrow('v1/4.-2.7'));
    for (const planet of wide.planets) {
      const [r, g, b] = planetColor(planet);
      switch (planet.class) {
        case 'gas':
          // Amber to cream, or the occasional pale blue: red at least as strong as blue.
          expect(r, `gas ${planet.name}`).toBeGreaterThanOrEqual(b - 0.02);
          break;
        case 'ice':
          // Pale blue: blue at least as strong as red.
          expect(b, `ice ${planet.name}`).toBeGreaterThanOrEqual(r - 0.02);
          break;
        case 'ocean':
          // Blue-green: blue dominates.
          expect(b, `ocean ${planet.name}`).toBeGreaterThan(r);
          break;
        default:
          // Rock and super-earth run rust to grey.
          expect(b, `${planet.class} ${planet.name}`).toBeLessThanOrEqual(g + 0.06);
      }
    }
  });

  it('computes monotonic smooth approach LOD across the system reveal band', () => {
    const scaleM = 30.07 * AU_M;
    expect(APPROACH_SYSTEM_MAX_DIST_M).toBeGreaterThan(scaleM * 400);
    expect(computeApproachSystemLod(0, scaleM)).toBe(0);
    expect(computeApproachSystemLod(scaleM * 15, scaleM)).toBe(0);
    expect(computeApproachSystemLod(scaleM * 400, scaleM)).toBe(1);
    expect(computeApproachSystemLod(scaleM * 5000, scaleM)).toBe(1);

    const low = computeApproachSystemLod(scaleM * 25, scaleM);
    const mid = computeApproachSystemLod(scaleM * 80, scaleM);
    const high = computeApproachSystemLod(scaleM * 220, scaleM);
    expect(low).toBeGreaterThan(0);
    expect(mid).toBeGreaterThan(low);
    expect(high).toBeGreaterThan(mid);
    expect(high).toBeLessThan(1);
  });

  it('grows all Sol elements (planets, moons, dwarfs, rings, comets) smoothly across approach to arrival in both orbit modes', () => {
    const scaleM = displayScaleM(SOL_SYSTEM);
    const arrivalCam = defaultSystemCamera(SOL_SYSTEM);
    const endDistM = Math.hypot(arrivalCam.x, arrivalCam.y, arrivalCam.z);
    const dirY = arrivalCam.y / endDistM;
    const dirZ = arrivalCam.z / endDistM;
    const focalPx = 1080 / (2 * Math.tan(FOV_Y_RAD / 2));

    for (const mode of ['orrery', 'true'] as const) {
      const distancesM = [400 * scaleM, 150 * scaleM, 55 * scaleM, 15 * scaleM, endDistM];
      let prevJupiterPx = 0;
      let prevSaturnRingPx = 0;
      let prevHalleyTailPx = 0;

      for (const distM of distancesM) {
        const cam = {
          x: 0,
          y: dirY * distM,
          z: dirZ * distM,
          yaw: arrivalCam.yaw,
          pitch: arrivalCam.pitch,
          target: { x: 0, y: 0, z: 0 },
        };
        const lod = computeApproachSystemLod(distM, scaleM);
        const frame = buildSceneFrame(SOL_SYSTEM, cam, 86_400 * 30, ASPECT, 1080, lod, {
          orbitScaleMode: mode,
        });

        expect(frame.orbitScaleMode).toBe(mode);
        expect(frame.planets).toHaveLength(8);
        expect(frame.bodies.some((b) => b.bodyKind === 'dwarf')).toBe(true);
        expect(frame.bodies.some((b) => b.bodyKind === 'moon')).toBe(true);
        expect(frame.bodies.some((b) => b.bodyKind === 'comet')).toBe(true);
        expect(frame.rings.length).toBeGreaterThanOrEqual(4);
        expect(frame.comets.length).toBeGreaterThanOrEqual(3);

        const jupiter = frame.bodies.find((b) => b.id === 'jupiter')!;
        const jupDist = Math.hypot(jupiter.center.x, jupiter.center.y, jupiter.center.z);
        const jupPx = (jupiter.radius / jupDist) * focalPx;

        const saturnRing = frame.rings.find((r) => r.parentId === 'saturn')!;
        const ringDist = Math.hypot(saturnRing.center.x, saturnRing.center.y, saturnRing.center.z);
        const saturnRingPx = (saturnRing.outerRadius / ringDist) * focalPx;

        const halley = frame.comets.find((c) => c.id === 'halley')!;
        const halleyDist = Math.hypot(halley.center.x, halley.center.y, halley.center.z);
        const halleyTailPx = (halley.tailLength / halleyDist) * focalPx;

        expect(jupPx).toBeGreaterThan(prevJupiterPx);
        expect(saturnRingPx).toBeGreaterThan(prevSaturnRingPx);
        expect(halleyTailPx).toBeGreaterThan(prevHalleyTailPx);

        prevJupiterPx = jupPx;
        prevSaturnRingPx = saturnRingPx;
        prevHalleyTailPx = halleyTailPx;
      }
    }
  });

  it('keeps every planet, dwarf, moon, and comet smaller than the host star in both orbit modes', () => {
    const systems = [SOL_SYSTEM, generateSystem('star-scale-check', parseAddressOrThrow('v1/2.-3.9'))];
    for (const sys of systems) {
      const scale = displayScaleM(sys);
      for (const mode of ['orrery', 'true'] as const) {
        const frame = buildSceneFrame(sys, defaultSystemCamera(sys), 0, ASPECT, 1080, 0, {
          orbitScaleMode: mode,
        });
        for (const body of frame.bodies) {
          expect(body.radius, `${mode} ${body.id}`).toBeLessThan(frame.starCoreRadius * 0.5);
        }
        for (const orbitRadius of frame.orbitRadii) {
          expect(orbitRadius, `${mode} orbit`).toBeGreaterThan(frame.starCoreRadius);
        }
        const innermostDistUnits =
          Math.hypot(
            frame.planets[0]!.worldPosM.x,
            frame.planets[0]!.worldPosM.y,
            frame.planets[0]!.worldPosM.z,
          ) / scale;
        expect(innermostDistUnits).toBeGreaterThan(frame.starCoreRadius);
      }
    }
  });

  it('assigns distinct Sol and procedural visual profiles, 3D mesh kinds, and oblateness bounds', () => {
    const solFrame = buildSceneFrame(SOL_SYSTEM, defaultSystemCamera(SOL_SYSTEM), 3600, ASPECT);
    expect(solFrame.starTemperatureK).toBe(SOL_SYSTEM.star.temperatureK);

    const byId = new Map(solFrame.bodies.map((b) => [b.id, b]));
    expect(byId.get('venus')?.visualProfile).toBe(BODY_VISUAL_PROFILE.venusCloud);
    expect(byId.get('earth')?.visualProfile).toBe(BODY_VISUAL_PROFILE.earthOcean);
    expect(byId.get('mars')?.visualProfile).toBe(BODY_VISUAL_PROFILE.marsDesert);
    expect(byId.get('jupiter')?.visualProfile).toBe(BODY_VISUAL_PROFILE.jupiterStorm);
    expect(byId.get('saturn')?.visualProfile).toBe(BODY_VISUAL_PROFILE.saturnBand);
    expect(byId.get('uranus')?.visualProfile).toBe(BODY_VISUAL_PROFILE.uranusIceGiant);
    expect(byId.get('neptune')?.visualProfile).toBe(BODY_VISUAL_PROFILE.neptuneIceGiant);
    expect(byId.get('io')?.visualProfile).toBe(BODY_VISUAL_PROFILE.volcanicSulfur);
    expect(byId.get('europa')?.visualProfile).toBe(BODY_VISUAL_PROFILE.cryoLineae);
    expect(byId.get('ganymede')?.visualProfile).toBe(BODY_VISUAL_PROFILE.cryoLineae);
    expect(byId.get('titan')?.visualProfile).toBe(BODY_VISUAL_PROFILE.titanHaze);
    expect(byId.get('pluto')?.visualProfile).toBe(BODY_VISUAL_PROFILE.plutoTholin);
    expect(byId.get('haumea')?.meshKind).toBe(BODY_MESH_KIND.triaxial);
    expect(byId.get('phobos')?.meshKind).toBe(BODY_MESH_KIND.asteroidA);
    expect(byId.get('halley')?.meshKind).toBe(BODY_MESH_KIND.cometNucleus);
    expect(byId.get('halley')?.visualProfile).toBe(BODY_VISUAL_PROFILE.cometNucleus);
    expect(hasAtmosphereShell(byId.get('earth')!)).toBe(true);
    expect(hasAtmosphereShell(byId.get('halley')!)).toBe(false);
    expect(byId.get('saturn')?.oblateness).toBeLessThan(0.92);
    expect(byId.get('earth')?.oblateness).toBe(1);

    const beltFrame = buildSceneFrame(SOL_SYSTEM, defaultSystemCamera(SOL_SYSTEM), 0, ASPECT, 1080, 0, {
      focusedBodyId: 'main-asteroid-belt',
      focusBlend: 1,
    });
    const vesta = beltFrame.bodies.find((b) => b.id === 'main-asteroid-belt-rock-0')!;
    expect(vesta.visualProfile).toBe(BODY_VISUAL_PROFILE.craggyAsteroid);
    expect(vesta.meshKind).toBe(BODY_MESH_KIND.asteroidA);
    expect(hasAtmosphereShell(vesta)).toBe(false);

    // Procedural fallback classification covers thick-cloud, temperate super-earth, and ice giants.
    expect(
      resolveBodyVisualProfile({
        id: 'proc-super-earth-ocean',
        bodyKind: 'planet',
        surfaceClass: 1,
        atmosphere: 0.45,
        hue: 0.5,
        surfaceSeed: 0.3,
      }),
    ).toBe(BODY_VISUAL_PROFILE.earthOcean);
    expect(
      resolveBodyVisualProfile({
        id: 'proc-cloud',
        bodyKind: 'planet',
        surfaceClass: 1,
        atmosphere: 0.9,
        hue: 0.5,
        surfaceSeed: 0.3,
      }),
    ).toBe(BODY_VISUAL_PROFILE.venusCloud);
    expect(
      resolveBodyVisualProfile({
        id: 'proc-neptune',
        bodyKind: 'planet',
        surfaceClass: 2,
        atmosphere: 0.7,
        hue: 0.72,
        surfaceSeed: 0.4,
      }),
    ).toBe(BODY_VISUAL_PROFILE.neptuneIceGiant);
    expect(
      resolveBodyMeshKind({
        id: 'proc-ast',
        bodyKind: 'asteroid',
        surfaceClass: 7,
        surfaceSeed: 0.5,
      }),
    ).toBe(BODY_MESH_KIND.asteroidB);
    expect(
      resolveBodyOblateness({
        id: 'proc-gas',
        bodyKind: 'planet',
        surfaceClass: 3,
        surfaceSeed: 0.2,
      }),
    ).toBeLessThan(0.95);
  });

  it('keeps an empty 0-planet StarSystem at 5 AU scale with a finite description', () => {
    const empty: StarSystem = {
      version: 1,
      star: SYSTEM.star,
      planets: [],
    };
    expect(displayScaleM(empty)).toBe(5 * AU_M);
    expect(describeSystem(empty)).toBe(`${empty.star.class}-type · 0 planets`);
    const cam = defaultSystemCamera(empty);
    const frame = buildSceneFrame(empty, cam, 0, ASPECT);
    expect(Number.isFinite(frame.starRadius)).toBe(true);
    expect(frame.bodies.length).toBe(0);
  });
});