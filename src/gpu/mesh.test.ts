import { describe, expect, it } from 'vitest';
import {
  createAsteroidMesh,
  createCometNucleusMesh,
  createIcosphere,
  createTriaxialMesh,
  type SphereMesh,
} from './mesh';

function assertMeshValid(mesh: SphereMesh, label: string, minOutwardFraction = 0.99): void {
  expect(mesh.strideFloats, label).toBe(6);
  expect(mesh.vertexCount, label).toBeGreaterThan(12);
  expect(mesh.vertexCount, label).toBeLessThanOrEqual(65535);
  expect(mesh.indexCount, label).toBe(mesh.indices.length);
  expect(mesh.indexCount % 3, label).toBe(0);

  for (let i = 0; i < mesh.vertices.length; i += 1) {
    expect(Number.isFinite(mesh.vertices[i]), `${label} vertex float ${i}`).toBe(true);
  }

  for (let v = 0; v < mesh.vertexCount; v += 1) {
    const base = v * 6;
    const nx = mesh.vertices[base + 3]!;
    const ny = mesh.vertices[base + 4]!;
    const nz = mesh.vertices[base + 5]!;
    const len = Math.hypot(nx, ny, nz);
    expect(Math.abs(len - 1), `${label} normal ${v}`).toBeLessThan(1e-4);
  }

  let outwardCount = 0;
  const faceCount = mesh.indexCount / 3;
  for (let f = 0; f < faceCount; f += 1) {
    const i0 = mesh.indices[f * 3]! * 6;
    const i1 = mesh.indices[f * 3 + 1]! * 6;
    const i2 = mesh.indices[f * 3 + 2]! * 6;

    const x0 = mesh.vertices[i0]!, y0 = mesh.vertices[i0 + 1]!, z0 = mesh.vertices[i0 + 2]!;
    const x1 = mesh.vertices[i1]!, y1 = mesh.vertices[i1 + 1]!, z1 = mesh.vertices[i1 + 2]!;
    const x2 = mesh.vertices[i2]!, y2 = mesh.vertices[i2 + 1]!, z2 = mesh.vertices[i2 + 2]!;

    const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
    const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    const cx = x0 + x1 + x2;
    const cy = y0 + y1 + y2;
    const cz = z0 + z1 + z2;
    if (nx * cx + ny * cy + nz * cz > 0) outwardCount += 1;
  }

  expect(outwardCount / faceCount, `${label} outward CCW ratio`).toBeGreaterThanOrEqual(minOutwardFraction);
}

function radialStdev(mesh: SphereMesh): number {
  const radii: number[] = [];
  let sum = 0;
  for (let v = 0; v < mesh.vertexCount; v += 1) {
    const base = v * 6;
    const r = Math.hypot(mesh.vertices[base]!, mesh.vertices[base + 1]!, mesh.vertices[base + 2]!);
    radii.push(r);
    sum += r;
  }
  const mean = sum / radii.length;
  const variance = radii.reduce((acc, r) => acc + (r - mean) ** 2, 0) / radii.length;
  return Math.sqrt(variance);
}

describe('procedural 3D meshes', () => {
  it('builds outward-CCW unit icospheres with zero polar pinching', () => {
    const ico3 = createIcosphere(3);
    const ico4 = createIcosphere(4);
    assertMeshValid(ico3, 'icosphere-3', 1);
    assertMeshValid(ico4, 'icosphere-4', 1);
    expect(ico3.vertexCount).toBe(642);
    expect(ico4.vertexCount).toBe(2562);
    expect(radialStdev(ico4)).toBeLessThan(1e-5);
  });

  it('builds deterministic faceted asteroid meshes with meaningful relief across 3 variants', () => {
    for (const variant of [0, 1, 2] as const) {
      const a = createAsteroidMesh(variant, 3);
      const b = createAsteroidMesh(variant, 3);
      assertMeshValid(a, `asteroid-${variant}`);
      expect(a.vertices).toEqual(b.vertices);
      expect(a.indices).toEqual(b.indices);
      expect(radialStdev(a), `asteroid-${variant} stdev`).toBeGreaterThan(0.08);
    }
  });

  it('builds deterministic triaxial dwarf and bilobed comet nucleus meshes', () => {
    const triaxial = createTriaxialMesh([1.34, 0.72, 1.02], 3);
    assertMeshValid(triaxial, 'triaxial', 1);
    expect(radialStdev(triaxial)).toBeGreaterThan(0.08);

    const cometA = createCometNucleusMesh(3);
    const cometB = createCometNucleusMesh(3);
    assertMeshValid(cometA, 'comet-nucleus');
    expect(cometA.vertices).toEqual(cometB.vertices);
    expect(radialStdev(cometA)).toBeGreaterThan(0.08);
  });
});
