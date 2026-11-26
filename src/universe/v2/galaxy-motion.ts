/**
 * Grounded differential galactic rotation curve and deterministic kinematic helpers.
 *
 * Inner core stars and gas orbit measurably faster than outer spiral arms using a flat-rotation
 * curve (`v(r) ∝ tanh(r / rCore)`), keeping the GPU gas shader (`galaxy-body.wgsl`) and CPU/GPU
 * 60k node points (`galaxy.wgsl`, picking, travel) in lockstep without a sci-fi pinwheel look.
 */

import type { Vec3 } from '../disc';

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
