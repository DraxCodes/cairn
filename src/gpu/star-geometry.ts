/**
 * Pure star physics and 3D procedural geometry helpers for Phase B1:
 * - D65-normalized Planck blackbody chromaticity across 1,200 K – 50,000 K.
 * - Parametric 3D ribbon mesh for solar magnetic prominence arches & coronal streamers.
 * - Deterministic per-star prominence & helmet-streamer instance layout.
 */

import { fnv1a32 } from '../lib/hash';
import { createRng } from '../lib/random';

/** Three vec4f slots per prominence/streamer instance: `prom_a`, `prom_b`, `prom_c`. */
export const STAR_PROMINENCE_INSTANCE_FLOATS = 12;
export const MAX_STAR_PROMINENCES = 24;

const PROMINENCE_ARCH_COUNT = 12;
const CORONAL_STREAMER_COUNT = 8;

const PLANCK_C_R = 23395.0;
const PLANCK_C_G = 26644.0;
const PLANCK_C_B = 31621.0;

export interface ProminenceRibbonMesh {
  /** Interleaved `[u, v, 0, 0]` per vertex, `strideFloats = 4`. */
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly strideFloats: 4;
}

/**
 * D65-normalized Planck blackbody RGB in linear `[0, 1]` (exact `[1, 1, 1]` at `6500 K`).
 */
export function planckBlackbodyRgb(tempK: number): readonly [number, number, number] {
  const safeT = Number.isFinite(tempK) ? tempK : 5778;
  const T = Math.min(50000, Math.max(1200, safeT));
  const rawR = (Math.exp(PLANCK_C_R / 6500) - 1) / (Math.exp(PLANCK_C_R / T) - 1);
  const rawG = (Math.exp(PLANCK_C_G / 6500) - 1) / (Math.exp(PLANCK_C_G / T) - 1);
  const rawB = (Math.exp(PLANCK_C_B / 6500) - 1) / (Math.exp(PLANCK_C_B / T) - 1);
  const peak = Math.max(rawR, rawG, rawB, 1e-6);
  return [rawR / peak, rawG / peak, rawB / peak];
}

/**
 * Parametric ribbon strip in `(u ∈ [0, 1], v ∈ {-1, 1})` for GPU arch/streamer extrusion.
 */
export function createProminenceRibbonMesh(segments = 24): ProminenceRibbonMesh {
  const segCount = Math.max(4, Math.floor(segments));
  const vertexCount = (segCount + 1) * 2;
  const vertices = new Float32Array(vertexCount * 4);
  for (let i = 0; i <= segCount; i += 1) {
    const u = i / segCount;
    const base = i * 8;
    vertices[base + 0] = u;
    vertices[base + 1] = -1;
    vertices[base + 2] = 0;
    vertices[base + 3] = 0;
    vertices[base + 4] = u;
    vertices[base + 5] = 1;
    vertices[base + 6] = 0;
    vertices[base + 7] = 0;
  }

  const indices = new Uint16Array(segCount * 6);
  let idx = 0;
  for (let i = 0; i < segCount; i += 1) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices[idx++] = a;
    indices[idx++] = c;
    indices[idx++] = b;
    indices[idx++] = b;
    indices[idx++] = c;
    indices[idx++] = d;
  }

  return {
    vertices,
    indices,
    vertexCount,
    indexCount: indices.length,
    strideFloats: 4,
  };
}

function sphericalFrame(latRad: number, lonRad: number, azimuthRad: number): {
  readonly anchor: readonly [number, number, number];
  readonly tangent: readonly [number, number, number];
} {
  const cosLat = Math.cos(latRad);
  const ax = cosLat * Math.cos(lonRad);
  const ay = Math.sin(latRad);
  const az = cosLat * Math.sin(lonRad);

  const rx = Math.abs(ay) < 0.9 ? 0 : 1;
  const ry = Math.abs(ay) < 0.9 ? 1 : 0;
  const rz = 0;

  let e1x = ry * az - rz * ay;
  let e1y = rz * ax - rx * az;
  let e1z = rx * ay - ry * ax;
  const e1Len = Math.hypot(e1x, e1y, e1z) || 1;
  e1x /= e1Len;
  e1y /= e1Len;
  e1z /= e1Len;

  const e2x = ay * e1z - az * e1y;
  const e2y = az * e1x - ax * e1z;
  const e2z = ax * e1y - ay * e1x;

  const ca = Math.cos(azimuthRad);
  const sa = Math.sin(azimuthRad);
  let tx = e1x * ca + e2x * sa;
  let ty = e1y * ca + e2y * sa;
  let tz = e1z * ca + e2z * sa;

  // Gram-Schmidt polish to guarantee orthogonality within float precision.
  const proj = tx * ax + ty * ay + tz * az;
  tx -= ax * proj;
  ty -= ay * proj;
  tz -= az * proj;
  const tLen = Math.hypot(tx, ty, tz) || 1;
  return {
    anchor: [ax, ay, az],
    tangent: [tx / tLen, ty / tLen, tz / tLen],
  };
}

/**
 * Pack 12 active-belt magnetic prominence arches + 8 equatorial/mid-latitude coronal streamers.
 */
export function buildStarProminenceInstances(seed: number, tempK: number): Float32Array {
  const safeSeed = Number.isFinite(seed) ? seed : 0;
  const safeTemp = Number.isFinite(tempK) ? tempK : 5778;
  const key = `star-prom|${Math.round(safeSeed * 1e6)}|${Math.round(safeTemp)}`;
  const rng = createRng(fnv1a32(key));
  const activity = Math.max(0.72, Math.min(1.28, 1.18 - (safeTemp - 3600) / 14000));

  const total = PROMINENCE_ARCH_COUNT + CORONAL_STREAMER_COUNT;
  const out = new Float32Array(total * STAR_PROMINENCE_INSTANCE_FLOATS);
  let write = 0;

  for (let i = 0; i < PROMINENCE_ARCH_COUNT; i += 1) {
    const hemisphere = i % 2 === 0 ? 1 : -1;
    const latDeg = rng.range(8, 44) * hemisphere;
    const lonRad = ((i + rng.range(0.1, 0.9)) / PROMINENCE_ARCH_COUNT) * Math.PI * 2;
    const { anchor, tangent } = sphericalFrame(
      (latDeg * Math.PI) / 180,
      lonRad,
      rng.range(-0.65, 0.65),
    );

    const spanRad = rng.range(0.18, 0.46);
    const apexHeight = rng.range(0.06, 0.19) * activity;
    const halfWidth = rng.range(0.044, 0.088);
    const leanBias = rng.range(-0.18, 0.18);
    const phaseSeed = rng.next();
    const intensity = rng.range(0.70, 1.25) * (0.85 + 0.15 * activity);

    const base = write * STAR_PROMINENCE_INSTANCE_FLOATS;
    out[base + 0] = anchor[0];
    out[base + 1] = anchor[1];
    out[base + 2] = anchor[2];
    out[base + 3] = spanRad;
    out[base + 4] = tangent[0];
    out[base + 5] = tangent[1];
    out[base + 6] = tangent[2];
    out[base + 7] = apexHeight;
    out[base + 8] = halfWidth;
    out[base + 9] = leanBias;
    out[base + 10] = phaseSeed;
    out[base + 11] = intensity;
    write += 1;
  }

  for (let i = 0; i < CORONAL_STREAMER_COUNT; i += 1) {
    const latDeg = rng.range(-36, 36);
    const lonRad = ((i + rng.range(0.15, 0.85)) / CORONAL_STREAMER_COUNT) * Math.PI * 2;
    const { anchor, tangent } = sphericalFrame(
      (latDeg * Math.PI) / 180,
      lonRad,
      rng.range(0, Math.PI * 2),
    );

    const streamerLength = rng.range(0.75, 1.40);
    const halfWidth = rng.range(0.24, 0.44);
    const tiltSpread = rng.range(-0.18, 0.18);
    const phaseSeed = rng.next();
    const intensity = rng.range(0.20, 0.42);

    const base = write * STAR_PROMINENCE_INSTANCE_FLOATS;
    out[base + 0] = anchor[0];
    out[base + 1] = anchor[1];
    out[base + 2] = anchor[2];
    out[base + 3] = -1.0;
    out[base + 4] = tangent[0];
    out[base + 5] = tangent[1];
    out[base + 6] = tangent[2];
    out[base + 7] = streamerLength;
    out[base + 8] = halfWidth;
    out[base + 9] = tiltSpread;
    out[base + 10] = phaseSeed;
    out[base + 11] = intensity;
    write += 1;
  }

  return out;
}
