/**
 * Geometry and static GPU instance builders for star systems:
 * - unit sphere mesh for planets, dwarf planets, moons, and comet nuclei;
 * - 3D Keplerian orbit line-list vertex builders;
 * - deterministic GPU-instanced minor-body belts & Trojan swarms.
 */

import { fnv1a32 } from '../lib/hash';
import { createRng } from '../lib/random';
import type { Vec3 } from '../universe/kepler';
import {
  AU_M,
  mapOrbitRadiusUnits,
  orbitalPeriodSeconds,
  type OrbitScaleMode,
  type StarSystem,
} from '../universe/system';

export interface SphereMesh {
  /** Interleaved position + normal, `strideFloats` per vertex. */
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
  readonly indexCount: number;
  readonly strideFloats: number;
  readonly vertexCount: number;
}

export function createSphere(segments = 48, rings = 24): SphereMesh {
  if (segments < 3 || rings < 2) throw new Error('a sphere needs at least 3 segments and 2 rings');

  const vertexCount = (rings + 1) * (segments + 1);
  if (vertexCount > 65535) {
    throw new Error(`sphere has ${vertexCount} vertices; keep it under 65536 for uint16 indices`);
  }

  const vertices = new Float32Array(vertexCount * 6);
  let offset = 0;

  for (let ring = 0; ring <= rings; ring += 1) {
    const phi = (ring / rings) * Math.PI; // 0 at the north pole
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);

    for (let segment = 0; segment <= segments; segment += 1) {
      const theta = (segment / segments) * Math.PI * 2;
      const x = sinPhi * Math.cos(theta);
      const y = cosPhi;
      const z = sinPhi * Math.sin(theta);

      vertices[offset++] = x;
      vertices[offset++] = y;
      vertices[offset++] = z;
      // Normal = position on the unit sphere.
      vertices[offset++] = x;
      vertices[offset++] = y;
      vertices[offset++] = z;
    }
  }

  const indices = new Uint16Array(rings * segments * 6);
  let index = 0;
  for (let ring = 0; ring < rings; ring += 1) {
    for (let segment = 0; segment < segments; segment += 1) {
      const a = ring * (segments + 1) + segment;
      const b = a + segments + 1;

      indices[index++] = a;
      indices[index++] = b;
      indices[index++] = a + 1;

      indices[index++] = a + 1;
      indices[index++] = b;
      indices[index++] = b + 1;
    }
  }

  return { vertices, indices, indexCount: indices.length, strideFloats: 6, vertexCount };
}

/**
 * Legacy helper: a flat XZ circle in display units (4 floats per vertex).
 */
export function createOrbitRing(radius: number, segments = 160): Float32Array {
  const vertices = new Float32Array(segments * 2 * 4);
  let offset = 0;
  for (let segment = 0; segment < segments; segment += 1) {
    const a = (segment / segments) * Math.PI * 2;
    const b = ((segment + 1) / segments) * Math.PI * 2;
    vertices[offset++] = Math.cos(a) * radius;
    vertices[offset++] = 0;
    vertices[offset++] = Math.sin(a) * radius;
    vertices[offset++] = radius;
    vertices[offset++] = Math.cos(b) * radius;
    vertices[offset++] = 0;
    vertices[offset++] = Math.sin(b) * radius;
    vertices[offset++] = radius;
  }
  return vertices;
}

/**
 * Closed 3D orbit line list: 8 floats per vertex (`xyz`, `radiusOrMode`, `rgba`).
 * `radiusOrMode > 0` indicates a heliocentric orbit relative to `star_center`;
 * `radiusOrMode < 0` indicates a camera-relative moon orbit whose magnitude is the moon's orbit radius.
 */
export function createKeplerOrbitLine(
  points: readonly Vec3[],
  radiusOrMode: number,
  color: readonly [number, number, number, number],
): Float32Array {
  if (points.length < 3) return new Float32Array(0);
  const vertices = new Float32Array(points.length * 2 * 8);
  let offset = 0;
  const [r, g, b, a] = color;
  for (let i = 0; i < points.length; i += 1) {
    const p0 = points[i]!;
    const p1 = points[(i + 1) % points.length]!;
    vertices[offset++] = p0.x;
    vertices[offset++] = p0.y;
    vertices[offset++] = p0.z;
    vertices[offset++] = radiusOrMode;
    vertices[offset++] = r;
    vertices[offset++] = g;
    vertices[offset++] = b;
    vertices[offset++] = a;

    vertices[offset++] = p1.x;
    vertices[offset++] = p1.y;
    vertices[offset++] = p1.z;
    vertices[offset++] = radiusOrMode;
    vertices[offset++] = r;
    vertices[offset++] = g;
    vertices[offset++] = b;
    vertices[offset++] = a;
  }
  return vertices;
}

export const BELT_INSTANCE_FLOATS = 12;

/**
 * Deterministic minor-body instances for Asteroid Belt, Kuiper Belt, and Jupiter Trojans.
 * 12 floats per instance:
 *   0..3: radiusDisp, inclinationRad, ascendingNodeRad, meanAnomaly0
 *   4..7: angularRateRadPerS, eccentricity, sizeDisp, brightness
 *   8..11: r, g, b, alpha
 */
export function buildBeltInstances(system: StarSystem, mode: OrbitScaleMode = 'orrery'): Float32Array {
  const belts = system.belts ?? [];
  const outermost = system.planets[system.planets.length - 1];
  if (belts.length === 0 || !outermost) return new Float32Array(0);

  const scaleM = outermost.semiMajorAxisM;
  const totalCount = belts.reduce((sum, belt) => sum + belt.count, 0);
  if (totalCount === 0) return new Float32Array(0);

  const out = new Float32Array(totalCount * BELT_INSTANCE_FLOATS);
  let offset = 0;

  for (const belt of belts) {
    const rng = createRng(fnv1a32(`${belt.id}:${belt.seed}`));
    const host =
      belt.kind === 'trojan' && belt.hostPlanetIndex !== undefined
        ? system.planets[belt.hostPlanetIndex]
        : undefined;

    for (let i = 0; i < belt.count; i += 1) {
      let rM: number;
      let incRad: number;
      let ascRad: number;
      let m0: number;
      let angularRate: number;
      let ecc: number;
      let sizeDisp: number;
      let alpha: number;

      if (belt.kind === 'trojan' && host) {
        const lSign = i % 2 === 0 ? 1 : -1;
        const libration = (rng.next() + rng.next() - 1) * 0.36;
        const baseLon = host.phaseRad + lSign * (Math.PI / 3) + libration;
        const radialOffset = (rng.next() + rng.next() - 1) * 0.085;
        rM = host.semiMajorAxisM * (1 + radialOffset);
        incRad = (rng.next() * 0.85 + 0.15) * belt.maxInclinationRad * (rng.chance(0.5) ? 1 : -1);
        ascRad = rng.range(0, Math.PI * 2);
        m0 = baseLon - ascRad;
        angularRate = (Math.PI * 2) / host.orbitalPeriodS;
        ecc = rng.range(0.015, 0.085);
        sizeDisp = rng.range(0.0007, 0.0014);
        alpha = 0.62;
      } else {
        // Triangular concentration toward the belt's mid-band so edges feel natural.
        const u = 0.5 * (rng.next() + rng.next());
        const au = belt.innerAu + (belt.outerAu - belt.innerAu) * u;
        rM = au * AU_M;
        incRad = rng.range(0.02, 1.0) * belt.maxInclinationRad;
        ascRad = rng.range(0, Math.PI * 2);
        m0 = rng.range(0, Math.PI * 2);
        angularRate = (Math.PI * 2) / orbitalPeriodSeconds(rM);
        ecc = belt.kind === 'kuiper' ? rng.range(0.01, 0.18) : rng.range(0.01, 0.15);
        sizeDisp =
          belt.kind === 'kuiper' ? rng.range(0.0008, 0.0016) : rng.range(0.00055, 0.00125);
        alpha = belt.kind === 'kuiper' ? 0.44 : 0.56;
      }

      const radiusDisp = mapOrbitRadiusUnits(rM, scaleM, mode);
      const brightness = rng.range(0.45, 1.0);
      const tint = rng.range(0.84, 1.14);

      out[offset++] = radiusDisp;
      out[offset++] = incRad;
      out[offset++] = ascRad;
      out[offset++] = m0;
      out[offset++] = angularRate;
      out[offset++] = ecc;
      out[offset++] = sizeDisp;
      out[offset++] = brightness;
      out[offset++] = Math.min(1, belt.color[0] * tint);
      out[offset++] = Math.min(1, belt.color[1] * tint);
      out[offset++] = Math.min(1, belt.color[2] * tint);
      out[offset++] = alpha;
    }
  }

  return out;
}
