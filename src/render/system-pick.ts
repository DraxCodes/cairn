/**
 * Screen-space picking for bodies inside a star system (planets, dwarf planets, moons,
 * comets, local asteroids, the host star, and minor-body belts). Pure math over `SceneFrame`.
 */

import type { Camera } from '../state/url-state';
import { normalizeAngleSigned } from '../universe/kepler';
import { AU_M, mapOrbitRadiusUnits, type StarSystem } from '../universe/system';
import { cameraBasis, FOV_Y_RAD, projectPoint } from './camera';
import type { SceneBodyKind, SceneFrame } from './system-scene';

export interface SystemBodyHit {
  readonly id: string;
  readonly name: string;
  readonly bodyKind: SceneBodyKind | 'star' | 'belt';
  readonly parentId: string | null;
  readonly subtitle: string;
  readonly screenX: number;
  readonly screenY: number;
  readonly radiusPx: number;
  readonly depthUnits: number;
  /** Ecliptic azimuth (radians) where a belt hit occurred, for click-to-visit placement. */
  readonly azimuthRad?: number;
}

export interface BeltPickContext {
  readonly system: StarSystem;
  readonly camera: Camera;
  readonly timeSeconds: number;
}

const KIND_SUBTITLE: Readonly<Record<SceneBodyKind | 'star' | 'belt', string>> = Object.freeze({
  star: 'Host star',
  planet: 'Planet',
  dwarf: 'Dwarf planet',
  moon: 'Moon',
  comet: 'Comet',
  asteroid: 'Asteroid',
  belt: 'Debris belt',
});

/**
 * Pick the system body or minor-body belt under device-pixel coordinates `(xPx, yPx)`.
 * Returns `null` when the pointer hits nothing or the system is faded out.
 */
export function pickSystemBody(
  frame: SceneFrame,
  widthPx: number,
  heightPx: number,
  xPx: number,
  yPx: number,
  minHitRadiusPx = 12,
  beltContext?: BeltPickContext,
): SystemBodyHit | null {
  if (widthPx <= 0 || heightPx <= 0 || frame.lod >= 0.65) return null;

  const focalPx = heightPx / (2 * Math.tan(FOV_Y_RAD / 2));
  const candidates: Array<{ hit: SystemBodyHit; score: number }> = [];

  for (const body of frame.bodies) {
    const projected = projectPoint(frame.viewProjection, body.center);
    if (!Number.isFinite(projected.w) || projected.w <= 0) continue;

    const screenX = (projected.x * 0.5 + 0.5) * widthPx;
    const screenY = (0.5 - projected.y * 0.5) * heightPx;
    const distUnits = Math.hypot(body.center.x, body.center.y, body.center.z);
    const rawRadiusPx = (body.radius / Math.max(distUnits, 1e-9)) * focalPx;
    const radiusPx = Math.max(2, rawRadiusPx);
    const hitRadius = Math.max(radiusPx + 5, minHitRadiusPx);

    const dx = screenX - xPx;
    const dy = screenY - yPx;
    const cursorDist = Math.hypot(dx, dy);
    if (cursorDist > hitRadius) continue;

    // Prioritize resolved/focused moons under the cursor, while letting parent planets win in
    // overview where unresolved moons sit just pixels away.
    const moonResolved =
      body.bodyKind === 'moon' &&
      (rawRadiusPx >= 3 ||
        (frame.focusedBodyId !== null &&
          (frame.focusedBodyId === body.parentId || frame.focusedBodyId === body.id)));
    const moonTieBreak =
      body.bodyKind === 'moon'
        ? moonResolved && cursorDist <= radiusPx + 6
          ? -0.15
          : 0.05
        : 0;
    const score = distUnits * (1 + moonTieBreak) + (cursorDist / hitRadius) * 0.02;
    candidates.push({
      hit: {
        id: body.id,
        name: body.name,
        bodyKind: body.bodyKind,
        parentId: body.parentId,
        subtitle: KIND_SUBTITLE[body.bodyKind],
        screenX,
        screenY,
        radiusPx,
        depthUnits: distUnits,
      },
      score,
    });
  }

  // Allow picking the star itself when hovering its core.
  const starProj = projectPoint(frame.viewProjection, frame.starCenter);
  if (Number.isFinite(starProj.w) && starProj.w > 0) {
    const screenX = (starProj.x * 0.5 + 0.5) * widthPx;
    const screenY = (0.5 - starProj.y * 0.5) * heightPx;
    const distUnits = Math.hypot(frame.starCenter.x, frame.starCenter.y, frame.starCenter.z);
    const radiusPx = Math.max(6, (frame.starCoreRadius / Math.max(distUnits, 1e-9)) * focalPx);
    const hitRadius = Math.max(radiusPx + 4, minHitRadiusPx);
    const cursorDist = Math.hypot(screenX - xPx, screenY - yPx);
    if (cursorDist <= hitRadius) {
      candidates.push({
        hit: {
          id: 'sun',
          name: 'Host Star',
          bodyKind: 'star',
          parentId: null,
          subtitle: KIND_SUBTITLE.star,
          screenX,
          screenY,
          radiusPx,
          depthUnits: distUnits,
        },
        score: distUnits + 0.02,
      });
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.score - b.score);
    return candidates[0]!.hit;
  }

  if (!beltContext) return null;
  const belts = beltContext.system.belts ?? [];
  const outermost = beltContext.system.planets[beltContext.system.planets.length - 1];
  if (belts.length === 0 || !outermost) return null;

  const ndcX = (xPx / widthPx) * 2 - 1;
  const ndcY = 1 - (yPx / heightPx) * 2;
  const aspect = widthPx / heightPx;
  const tanHalfFov = Math.tan(FOV_Y_RAD / 2);
  const basis = cameraBasis(beltContext.camera.yaw, beltContext.camera.pitch);
  const rx =
    basis.forward.x + basis.right.x * (ndcX * aspect * tanHalfFov) + basis.up.x * (ndcY * tanHalfFov);
  const ry =
    basis.forward.y + basis.right.y * (ndcX * aspect * tanHalfFov) + basis.up.y * (ndcY * tanHalfFov);
  const rz =
    basis.forward.z + basis.right.z * (ndcX * aspect * tanHalfFov) + basis.up.z * (ndcY * tanHalfFov);
  const rLen = Math.hypot(rx, ry, rz);
  if (!(rLen > 0) || Math.abs(ry / rLen) < 1e-4) return null;

  const dirX = rx / rLen;
  const dirY = ry / rLen;
  const dirZ = rz / rLen;

  const camFromStarY = -frame.starCenter.y;
  const t = -camFromStarY / dirY;
  if (!(t > 0.02)) return null;

  const hitX = -frame.starCenter.x + dirX * t;
  const hitZ = -frame.starCenter.z + dirZ * t;
  const rUnits = Math.hypot(hitX, hitZ);
  const azim = Math.atan2(hitZ, hitX);
  const scaleM = outermost.semiMajorAxisM;

  for (const belt of belts) {
    const innerUnits = mapOrbitRadiusUnits(belt.innerAu * AU_M, scaleM, frame.orbitScaleMode);
    const outerUnits = mapOrbitRadiusUnits(belt.outerAu * AU_M, scaleM, frame.orbitScaleMode);
    const margin = Math.max(0.012, (outerUnits - innerUnits) * 0.14);
    if (rUnits < innerUnits - margin || rUnits > outerUnits + margin) continue;

    if (belt.kind === 'trojan' && belt.hostPlanetIndex !== undefined) {
      const host = beltContext.system.planets[belt.hostPlanetIndex];
      if (!host) continue;
      const jupLon = host.phaseRad + ((Math.PI * 2) / host.orbitalPeriodS) * beltContext.timeSeconds;
      const dL4 = Math.abs(normalizeAngleSigned(azim - (jupLon + Math.PI / 3)));
      const dL5 = Math.abs(normalizeAngleSigned(azim - (jupLon - Math.PI / 3)));
      if (Math.min(dL4, dL5) > 0.48) continue;
    }

    return {
      id: belt.id,
      name: belt.name,
      bodyKind: 'belt',
      parentId: null,
      subtitle: belt.kind === 'trojan' ? 'Trojan swarm' : KIND_SUBTITLE.belt,
      screenX: xPx,
      screenY: yPx,
      radiusPx: 14,
      depthUnits: t,
      azimuthRad: azim,
    };
  }

  return null;
}
