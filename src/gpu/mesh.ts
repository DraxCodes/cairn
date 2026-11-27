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

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (len <= 1e-12) return [0, 1, 0];
  return [x / len, y / len, z / len];
}

function buildMeshWithNormals(
  positions: Float32Array,
  indices: Uint16Array,
  explicitNormals?: Float32Array,
): SphereMesh {
  const vertexCount = positions.length / 3;
  const normals = explicitNormals ?? new Float32Array(positions.length);

  if (!explicitNormals) {
    for (let i = 0; i < indices.length; i += 3) {
      const i0 = indices[i]! * 3;
      const i1 = indices[i + 1]! * 3;
      const i2 = indices[i + 2]! * 3;

      const x0 = positions[i0]!, y0 = positions[i0 + 1]!, z0 = positions[i0 + 2]!;
      const x1 = positions[i1]!, y1 = positions[i1 + 1]!, z1 = positions[i1 + 2]!;
      const x2 = positions[i2]!, y2 = positions[i2 + 1]!, z2 = positions[i2 + 2]!;

      const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
      const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
      // Area-weighted face normal (2x triangle area).
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;

      normals[i0] = (normals[i0] ?? 0) + nx;
      normals[i0 + 1] = (normals[i0 + 1] ?? 0) + ny;
      normals[i0 + 2] = (normals[i0 + 2] ?? 0) + nz;
      normals[i1] = (normals[i1] ?? 0) + nx;
      normals[i1 + 1] = (normals[i1 + 1] ?? 0) + ny;
      normals[i1 + 2] = (normals[i1 + 2] ?? 0) + nz;
      normals[i2] = (normals[i2] ?? 0) + nx;
      normals[i2 + 1] = (normals[i2 + 1] ?? 0) + ny;
      normals[i2 + 2] = (normals[i2 + 2] ?? 0) + nz;
    }

    for (let v = 0; v < vertexCount; v += 1) {
      const base = v * 3;
      const len = Math.hypot(normals[base]!, normals[base + 1]!, normals[base + 2]!);
      if (len > 1e-12) {
        normals[base] = normals[base]! / len;
        normals[base + 1] = normals[base + 1]! / len;
        normals[base + 2] = normals[base + 2]! / len;
      } else {
        const [nx, ny, nz] = normalize3(positions[base]!, positions[base + 1]!, positions[base + 2]!);
        normals[base] = nx;
        normals[base + 1] = ny;
        normals[base + 2] = nz;
      }
    }
  }

  const vertices = new Float32Array(vertexCount * 6);
  for (let v = 0; v < vertexCount; v += 1) {
    const src = v * 3;
    const dst = v * 6;
    vertices[dst] = positions[src]!;
    vertices[dst + 1] = positions[src + 1]!;
    vertices[dst + 2] = positions[src + 2]!;
    vertices[dst + 3] = normals[src]!;
    vertices[dst + 4] = normals[src + 1]!;
    vertices[dst + 5] = normals[src + 2]!;
  }

  return { vertices, indices, indexCount: indices.length, strideFloats: 6, vertexCount };
}

function hash3f(x: number, y: number, z: number, seed: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7 + z * 74.7 + seed * 19.19) * 43758.5453123;
  return n - Math.floor(n);
}

function valueNoise3D(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const wx = fx * fx * (3 - 2 * fx);
  const wy = fy * fy * (3 - 2 * fy);
  const wz = fz * fz * (3 - 2 * fz);

  const c000 = hash3f(ix, iy, iz, seed);
  const c100 = hash3f(ix + 1, iy, iz, seed);
  const c010 = hash3f(ix, iy + 1, iz, seed);
  const c110 = hash3f(ix + 1, iy + 1, iz, seed);
  const c001 = hash3f(ix, iy, iz + 1, seed);
  const c101 = hash3f(ix + 1, iy, iz + 1, seed);
  const c011 = hash3f(ix, iy + 1, iz + 1, seed);
  const c111 = hash3f(ix + 1, iy + 1, iz + 1, seed);

  const x00 = c000 + (c100 - c000) * wx;
  const x10 = c010 + (c110 - c010) * wx;
  const x01 = c001 + (c101 - c001) * wx;
  const x11 = c011 + (c111 - c011) * wx;
  const y0 = x00 + (x10 - x00) * wy;
  const y1 = x01 + (x11 - x01) * wy;
  return y0 + (y1 - y0) * wz;
}

function ridgedFbm3D(x: number, y: number, z: number, seed: number, octaves = 3): number {
  let sum = 0;
  let amp = 0.55;
  let freq = 1;
  for (let o = 0; o < octaves; o += 1) {
    const n = valueNoise3D(x * freq, y * freq, z * freq, seed + o * 7.3);
    const ridge = 1 - Math.abs(2 * n - 1);
    sum += ridge * ridge * amp;
    freq *= 2.07;
    amp *= 0.5;
  }
  return sum;
}

interface CraterSpec {
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
  readonly radius: number;
  readonly depth: number;
}

function craterDisplacement(
  ux: number,
  uy: number,
  uz: number,
  craters: readonly CraterSpec[],
): number {
  let delta = 0;
  for (const c of craters) {
    const dist = Math.hypot(ux - c.dx, uy - c.dy, uz - c.dz);
    const r = dist / c.radius;
    if (r >= 1.45) continue;
    if (r < 1.0) {
      // Parabolic crater bowl with a subtle floor flattening.
      const bowl = (r * r - 1.0) * c.depth;
      const rimT = (r - 0.96) / 0.14;
      const rim = Math.exp(-(rimT * rimT)) * c.depth * 0.24;
      delta += bowl + rim;
    } else {
      const ejectaT = (r - 1.0) / 0.18;
      const ejecta = Math.exp(-(ejectaT * ejectaT)) * c.depth * 0.24;
      delta += ejecta;
    }
  }
  return delta;
}

/**
 * Deterministic unit icosphere with strict outward CCW winding and zero polar pinching.
 */
export function createIcosphere(subdivisions = 4): SphereMesh {
  if (subdivisions < 0 || subdivisions > 5) {
    throw new Error('icosphere subdivisions must be between 0 and 5');
  }

  const t = (1 + Math.sqrt(5)) / 2;
  const rawVerts: Array<[number, number, number]> = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map(([x, y, z]) => normalize3(x!, y!, z!));

  let faces: Array<[number, number, number]> = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];

  for (let s = 0; s < subdivisions; s += 1) {
    const midCache = new Map<number, number>();
    const nextFaces: Array<[number, number, number]> = [];
    const getMid = (a: number, b: number): number => {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const key = lo * 65536 + hi;
      const cached = midCache.get(key);
      if (cached !== undefined) return cached;
      const va = rawVerts[lo]!;
      const vb = rawVerts[hi]!;
      const idx = rawVerts.length;
      rawVerts.push(normalize3(va[0] + vb[0], va[1] + vb[1], va[2] + vb[2]));
      midCache.set(key, idx);
      return idx;
    };

    for (const [a, b, c] of faces) {
      const ab = getMid(a, b);
      const bc = getMid(b, c);
      const ca = getMid(c, a);
      nextFaces.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = nextFaces;
  }

  if (rawVerts.length > 65535) {
    throw new Error(`icosphere has ${rawVerts.length} vertices; keep under 65536`);
  }

  const positions = new Float32Array(rawVerts.length * 3);
  for (let i = 0; i < rawVerts.length; i += 1) {
    const v = rawVerts[i]!;
    positions[i * 3] = v[0];
    positions[i * 3 + 1] = v[1];
    positions[i * 3 + 2] = v[2];
  }

  const indices = new Uint16Array(faces.length * 3);
  for (let i = 0; i < faces.length; i += 1) {
    const [a, b, c] = faces[i]!;
    const va = rawVerts[a]!;
    const vb = rawVerts[b]!;
    const vc = rawVerts[c]!;
    const e1x = vb[0] - va[0], e1y = vb[1] - va[1], e1z = vb[2] - va[2];
    const e2x = vc[0] - va[0], e2y = vc[1] - va[1], e2z = vc[2] - va[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const cx = va[0] + vb[0] + vc[0];
    const cy = va[1] + vb[1] + vc[1];
    const cz = va[2] + vb[2] + vc[2];

    if (nx * cx + ny * cy + nz * cz < 0) {
      indices[i * 3] = a;
      indices[i * 3 + 1] = c;
      indices[i * 3 + 2] = b;
    } else {
      indices[i * 3] = a;
      indices[i * 3 + 1] = b;
      indices[i * 3 + 2] = c;
    }
  }

  // Unit sphere: exact geometric normal equals unit position.
  return buildMeshWithNormals(positions, indices, new Float32Array(positions));
}

function generateCraters(seedKey: string, count: number, minR: number, maxR: number, depthScale: number): CraterSpec[] {
  const rng = createRng(fnv1a32(seedKey));
  const list: CraterSpec[] = [];
  for (let i = 0; i < count; i += 1) {
    const z = rng.range(-1, 1);
    const phi = rng.range(0, Math.PI * 2);
    const s = Math.sqrt(Math.max(0, 1 - z * z));
    const radius = rng.range(minR, maxR);
    list.push({
      dx: s * Math.cos(phi),
      dy: z,
      dz: s * Math.sin(phi),
      radius,
      depth: radius * depthScale * rng.range(0.65, 1.25),
    });
  }
  return list;
}

/**
 * Normalize vertex radii so mean radius is ~1.0 while clamping peak radius to `maxRadiusCap`.
 */
function normalizeRadialBounds(
  positions: Float32Array,
  vertexCount: number,
  maxRadiusCap: number,
): void {
  let sumR = 0;
  let maxR = 0;
  for (let v = 0; v < vertexCount; v += 1) {
    const base = v * 3;
    const r = Math.hypot(positions[base]!, positions[base + 1]!, positions[base + 2]!);
    sumR += r;
    if (r > maxR) maxR = r;
  }
  const meanR = sumR / Math.max(1, vertexCount);
  const normScale = Math.min(1 / Math.max(meanR, 1e-6), maxRadiusCap / Math.max(maxR, 1e-6));
  for (let i = 0; i < positions.length; i += 1) {
    positions[i] = positions[i]! * normScale;
  }
}

/**
 * Faceted, cratered procedural 3D asteroid mesh (3 distinct morphological variants).
 */
export function createAsteroidMesh(variant: 0 | 1 | 2 = 0, subdivisions = 3): SphereMesh {
  const base = createIcosphere(subdivisions);
  const positions = new Float32Array(base.vertexCount * 3);

  const axes: readonly [number, number, number] =
    variant === 0
      ? [1.14, 0.88, 1.02]
      : variant === 1
        ? [1.36, 0.76, 0.88]
        : [1.18, 0.82, 0.94];

  const craters = generateCraters(`asteroid-v${variant}`, variant === 1 ? 8 : 9, 0.16, 0.38, 0.42);
  if (variant === 0) {
    // Giant Rheasilvia-like southern impact basin on Vesta/Phobos variant.
    craters.unshift({ dx: 0.18, dy: -0.92, dz: 0.34, radius: 0.62, depth: 0.14 });
  } else if (variant === 2) {
    // Stickney-scale crater on one flank.
    craters.unshift({ dx: 0.86, dy: 0.34, dz: -0.38, radius: 0.52, depth: 0.14 });
  }

  const facetDirs: Array<[number, number, number, number]> =
    variant === 2
      ? [
          [0.72, 0.56, 0.41, 0.73],
          [-0.64, 0.32, 0.70, 0.75],
          [0.18, -0.88, 0.44, 0.74],
          [-0.78, -0.45, -0.43, 0.76],
          [0.34, 0.28, -0.90, 0.75],
        ]
      : [];

  for (let v = 0; v < base.vertexCount; v += 1) {
    const src = v * 6;
    const ux = base.vertices[src]!;
    const uy = base.vertices[src + 1]!;
    const uz = base.vertices[src + 2]!;

    const ridge = ridgedFbm3D(ux * 1.9 + variant * 3.1, uy * 1.9, uz * 1.9 - variant * 1.7, 17 + variant * 29, 3);
    let radial = 0.90 + 0.20 * ridge + craterDisplacement(ux, uy, uz, craters);

    if (variant === 1) {
      // Peanut / bilobed waist pinch (624 Hektor / Kleopatra).
      const waistT = ux / 0.34;
      radial *= 1.0 - 0.18 * Math.exp(-(waistT * waistT));
    }

    let px = ux * axes[0] * radial;
    let py = uy * axes[1] * radial;
    let pz = uz * axes[2] * radial;

    if (facetDirs.length > 0) {
      for (const [fx, fy, fz, limit] of facetDirs) {
        const proj = px * fx + py * fy + pz * fz;
        if (proj > limit) {
          const excess = (proj - limit) * 0.58;
          px -= fx * excess;
          py -= fy * excess;
          pz -= fz * excess;
        }
      }
    }

    const dst = v * 3;
    positions[dst] = px;
    positions[dst + 1] = py;
    positions[dst + 2] = pz;
  }

  normalizeRadialBounds(positions, base.vertexCount, 1.38);
  return buildMeshWithNormals(positions, base.indices);
}

/**
 * Triaxial ellipsoid mesh (e.g. rapidly spinning Haumea) with subtle relief and area-weighted smooth normals.
 */
export function createTriaxialMesh(
  scale: readonly [number, number, number] = [1.34, 0.72, 1.02],
  subdivisions = 3,
): SphereMesh {
  const base = createIcosphere(subdivisions);
  const positions = new Float32Array(base.vertexCount * 3);
  const [sx, sy, sz] = scale;

  for (let v = 0; v < base.vertexCount; v += 1) {
    const src = v * 6;
    const ux = base.vertices[src]!;
    const uy = base.vertices[src + 1]!;
    const uz = base.vertices[src + 2]!;
    const micro = (ridgedFbm3D(ux * 3.1, uy * 3.1, uz * 3.1, 91, 2) - 0.5) * 0.025;
    const dst = v * 3;
    positions[dst] = ux * sx * (1 + micro);
    positions[dst + 1] = uy * sy * (1 + micro);
    positions[dst + 2] = uz * sz * (1 + micro);
  }

  return buildMeshWithNormals(positions, base.indices);
}

/**
 * Bilobed "rubber-duck" comet nucleus mesh (67P/C-G & 1P/Halley style) with pinched neck and pits.
 */
export function createCometNucleusMesh(subdivisions = 3): SphereMesh {
  const base = createIcosphere(subdivisions);
  const positions = new Float32Array(base.vertexCount * 3);
  const pits = generateCraters('comet-nucleus-67p', 6, 0.16, 0.30, 0.38);

  for (let v = 0; v < base.vertexCount; v += 1) {
    const src = v * 6;
    const ux = base.vertices[src]!;
    const uy = base.vertices[src + 1]!;
    const uz = base.vertices[src + 2]!;

    // Asymmetric head (x > 0) and smaller tilted tail lobe (x < 0) joined by a narrow neck.
    const neckT = ux / 0.24;
    const neck = 1.0 - 0.42 * Math.exp(-(neckT * neckT));
    const headShiftY = ux > 0 ? 0.10 * ux : -0.14 * ux;
    const headShiftZ = ux > 0 ? 0.06 * ux : -0.08 * ux;
    const lobeScale = ux > 0 ? 0.96 : 1.12;
    const crags = ridgedFbm3D(ux * 2.4, uy * 2.4, uz * 2.4, 43, 3);
    const terrace = Math.sin(ux * 9.5 + crags * 2.2) * 0.028;
    const radial = (0.86 + 0.22 * crags + terrace + craterDisplacement(ux, uy, uz, pits)) * neck;

    const px = ux * 1.38 * lobeScale * (0.94 + 0.14 * crags);
    const py = (uy * 0.78 * radial) + headShiftY;
    const pz = (uz * 0.86 * radial) + headShiftZ;

    const dst = v * 3;
    positions[dst] = px;
    positions[dst + 1] = py;
    positions[dst + 2] = pz;
  }

  normalizeRadialBounds(positions, base.vertexCount, 1.42);
  return buildMeshWithNormals(positions, base.indices);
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
