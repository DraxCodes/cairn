/**
 * Pure closed-form 3D Keplerian orbital mechanics in double precision (ADR-0004).
 *
 * Cairn uses a Y-up ecliptic frame (`xz` is the reference plane, `+y` is ecliptic north).
 * Every orbital state is evaluated analytically at `tSeconds` with zero forward time integration.
 */

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface OrbitalElements {
  readonly semiMajorAxisM: number;
  readonly eccentricity: number;
  readonly inclinationRad: number;
  readonly ascendingNodeRad: number;
  readonly argPeriapsisRad: number;
  readonly meanAnomalyAtEpochRad: number;
  readonly orbitalPeriodS: number;
}

const TWO_PI = Math.PI * 2;

/** Normalize an angle in radians into `[-π, π]`. */
export function normalizeAngleSigned(rad: number): number {
  let m = rad % TWO_PI;
  if (m > Math.PI) m -= TWO_PI;
  else if (m < -Math.PI) m += TWO_PI;
  return m;
}

/**
 * Solve Kepler's equation `M = E - e sin E` for eccentric anomaly `E` in radians.
 * Uses Halley's method with a high-eccentricity starter so even `e = 0.995` converges
 * to `1e-13` rad within a handful of iterations.
 */
export function solveEccentricAnomaly(meanAnomalyRad: number, eccentricity: number): number {
  const m = normalizeAngleSigned(meanAnomalyRad);
  const e = Math.min(Math.max(eccentricity, 0), 0.999999);
  if (e === 0) return m;

  let E =
    e < 0.8
      ? m + e * Math.sin(m) + 0.5 * e * e * Math.sin(2 * m)
      : m + 0.85 * e * (Math.sin(m) >= 0 ? 1 : -1);

  for (let iter = 0; iter < 16; iter += 1) {
    const sinE = Math.sin(E);
    const cosE = Math.cos(E);
    const f = E - e * sinE - m;
    const fp = 1 - e * cosE;
    const fpp = e * sinE;
    const denom = 2 * fp * fp - f * fpp;
    const delta = Math.abs(denom) > 1e-15 ? (2 * f * fp) / denom : f / Math.max(fp, 1e-12);
    E -= delta;
    if (Math.abs(delta) < 1e-13) break;
  }

  return E;
}

/**
 * Evaluate a 3D orbital position in the Cairn Y-up frame for a given eccentric anomaly `E`.
 * Reduces identically to `(a cos E, 0, a sin E)` when `e = 0, i = 0, Ω = 0, ω = 0`.
 */
export function keplerPositionAtAnomaly(elements: OrbitalElements, eccentricAnomalyRad: number): Vec3 {
  const a = elements.semiMajorAxisM;
  const e = Math.min(Math.max(elements.eccentricity, 0), 0.999999);
  const cosE = Math.cos(eccentricAnomalyRad);
  const sinE = Math.sin(eccentricAnomalyRad);

  const xp = a * (cosE - e);
  const zp = a * Math.sqrt(1 - e * e) * sinE;

  const cO = Math.cos(elements.ascendingNodeRad);
  const sO = Math.sin(elements.ascendingNodeRad);
  const cw = Math.cos(elements.argPeriapsisRad);
  const sw = Math.sin(elements.argPeriapsisRad);
  const ci = Math.cos(elements.inclinationRad);
  const si = Math.sin(elements.inclinationRad);

  const px = cO * cw - sO * sw * ci;
  const py = sw * si;
  const pz = sO * cw + cO * sw * ci;

  const qx = -cO * sw - sO * cw * ci;
  const qy = cw * si;
  const qz = -sO * sw + cO * cw * ci;

  return {
    x: xp * px + zp * qx,
    y: xp * py + zp * qy,
    z: xp * pz + zp * qz,
  };
}

/** Closed-form 3D Keplerian position at `tSeconds` from epoch. */
export function keplerPosition(elements: OrbitalElements, tSeconds: number): Vec3 {
  const period = elements.orbitalPeriodS;
  const meanAnomaly =
    period > 0 ? elements.meanAnomalyAtEpochRad + (TWO_PI * tSeconds) / period : elements.meanAnomalyAtEpochRad;
  const E = solveEccentricAnomaly(meanAnomaly, elements.eccentricity);
  return keplerPositionAtAnomaly(elements, E);
}

/**
 * Rotate a vector about the `+X` axis by `tiltRad`.
 * Matches `scene.wgsl`'s planet axial tilt (`y' = cos t · y - sin t · z`, `z' = sin t · y + cos t · z`)
 * so planetary rings and equatorial moons share the exact tilted equatorial plane.
 */
export function rotateByAxialTiltX(v: Vec3, tiltRad: number): Vec3 {
  if (tiltRad === 0) return v;
  const ct = Math.cos(tiltRad);
  const st = Math.sin(tiltRad);
  return {
    x: v.x,
    y: ct * v.y - st * v.z,
    z: st * v.y + ct * v.z,
  };
}

/**
 * Sample `segments` points around a closed 3D Keplerian orbit (`E ∈ [0, 2π)`).
 * When `radiusMapper` is supplied, the radial distance from the focus is remapped
 * while preserving the exact 3D unit direction (used by compressed orrery display).
 */
export function sampleKeplerOrbit(
  elements: OrbitalElements,
  segments: number,
  radiusMapper?: (realDistanceM: number) => number,
): Vec3[] {
  const points: Vec3[] = [];
  for (let i = 0; i < segments; i += 1) {
    const E = (i / segments) * TWO_PI;
    const p = keplerPositionAtAnomaly(elements, E);
    if (!radiusMapper) {
      points.push(p);
      continue;
    }
    const r = Math.hypot(p.x, p.y, p.z);
    if (r <= 0) {
      points.push({ x: 0, y: 0, z: 0 });
      continue;
    }
    const mapped = radiusMapper(r);
    const scale = mapped / r;
    points.push({ x: p.x * scale, y: p.y * scale, z: p.z * scale });
  }
  return points;
}
