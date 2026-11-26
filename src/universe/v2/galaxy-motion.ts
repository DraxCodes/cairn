/**
 * Grounded differential galactic rotation curve and deterministic kinematic helpers.
 *
 * Inner core stars and gas orbit measurably faster than outer spiral arms using a flat-rotation
 * curve (`v(r) ∝ tanh(r / rCore)`), keeping the GPU gas shader (`galaxy-body.wgsl`) and CPU/GPU
 * 60k node points (`galaxy.wgsl`, picking, travel) in lockstep without a sci-fi pinwheel look.
 */

import type { Vec3 } from '../disc';

export interface GalaxyOrientationAngles {
  readonly tiltRad: number;
  readonly yawRad: number;
  readonly rollRad: number;
}

export interface GalaxyDiscBasis {
  readonly u: Vec3;
  readonly v: Vec3;
  readonly normal: Vec3;
}

/**
 * Transform a disc-local vector `(x, y, z)` (with `x, z` in the galactic plane and `y` normal
 * to it) into root/world orientation using `yaw` (around Y), `roll` (around Z), then `tilt` (around X).
 */
export function rotateGalaxyPoint(p: Vec3, orientation: GalaxyOrientationAngles): Vec3 {
  const cy = Math.cos(orientation.yawRad);
  const sy = Math.sin(orientation.yawRad);
  const x1 = p.x * cy + p.z * sy;
  const y1 = p.y;
  const z1 = -p.x * sy + p.z * cy;

  const cz = Math.cos(orientation.rollRad);
  const sz = Math.sin(orientation.rollRad);
  const x2 = x1 * cz - y1 * sz;
  const y2 = x1 * sz + y1 * cz;
  const z2 = z1;

  const cx = Math.cos(orientation.tiltRad);
  const sx = Math.sin(orientation.tiltRad);
  return {
    x: x2,
    y: y2 * cx - z2 * sx,
    z: y2 * sx + z2 * cx,
  };
}

/**
 * Orthonormal basis `(u, v, normal)` for a galaxy's disc plane in world space.
 * `u` maps to `uv.x` (`theta = 0`) and `v` maps to `uv.y` (`theta = pi/2`) in `galaxy-body.wgsl`.
 */
export function galaxyDiscBasis(orientation: GalaxyOrientationAngles): GalaxyDiscBasis {
  return {
    u: rotateGalaxyPoint({ x: 1, y: 0, z: 0 }, orientation),
    v: rotateGalaxyPoint({ x: 0, y: 0, z: 1 }, orientation),
    normal: rotateGalaxyPoint({ x: 0, y: 1, z: 0 }, orientation),
  };
}

export const GALAXY_MOTION_CONFIG = {
  /** Tunable base angular drift at core radius (radians per rendered second). */
  angularSpeedRadPerS: 0.0022,
  /** Core transition radius as a fraction of the galaxy radius `R`. */
  coreRadiusFraction: 0.14,
  /** Peculiar/hypervelocity drift multiplier reserved for rogue stars/planets. */
  rogueDriftMultiplier: 2.2,
  /** Periodic wrap period (seconds) to keep float32 trig angles high-precision. */
  timeWrapS: 65_536,
};

/** Wrap animation time cleanly into `[0, timeWrapS)` for float32 shader precision. */
export function wrapSpinTimeS(timeS: number): number {
  const period = GALAXY_MOTION_CONFIG.timeWrapS;
  if (!Number.isFinite(timeS)) return 0;
  return timeS - Math.floor(timeS / period) * period;
}

/**
 * Angular velocity `omega(rNorm)` in rad/s. Decreases smoothly with normalised radius `rNorm` so
 * core stars orbit faster than outer arms while avoiding any central singularity.
 */
export function galacticAngularVelocity(
  rNorm: number,
  baseSpeed: number = GALAXY_MOTION_CONFIG.angularSpeedRadPerS,
): number {
  const rCore = GALAXY_MOTION_CONFIG.coreRadiusFraction;
  const r = Math.max(rNorm, 0.015);
  return (baseSpeed * (rCore * Math.tanh(r / rCore))) / r;
}

/**
 * Apply the exact Rodrigues rotation around `normal` about `centre` matching `galaxy.wgsl`.
 */
export function rotateGalacticPosition(
  pos: Vec3,
  centre: Vec3,
  normal: Vec3,
  radiusM: number,
  timeS: number,
  baseSpeed: number = GALAXY_MOTION_CONFIG.angularSpeedRadPerS,
): Vec3 {
  if (baseSpeed === 0 || radiusM <= 0) return pos;
  const rx = pos.x - centre.x;
  const ry = pos.y - centre.y;
  const rz = pos.z - centre.z;
  const axial = rx * normal.x + ry * normal.y + rz * normal.z;
  const px = rx - normal.x * axial;
  const py = ry - normal.y * axial;
  const pz = rz - normal.z * axial;
  const rNorm = Math.hypot(px, py, pz) / radiusM;
  if (rNorm < 1e-5) return pos;

  const angle = galacticAngularVelocity(rNorm, baseSpeed) * wrapSpinTimeS(timeS);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  // cross(normal, rel_perp)
  const cx = normal.y * pz - normal.z * py;
  const cy = normal.z * px - normal.x * pz;
  const cz = normal.x * py - normal.y * px;

  return {
    x: centre.x + normal.x * axial + px * c + cx * s,
    y: centre.y + normal.y * axial + py * c + cy * s,
    z: centre.z + normal.z * axial + pz * c + cz * s,
  };
}
