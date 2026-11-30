import { describe, expect, it } from 'vitest';
import { CVOL_SPLAT_FLOATS } from './nebula-volume-format';
import { sortSplatIndicesBackToFront } from './nebula-splats';

describe('sortSplatIndicesBackToFront', () => {
  it('orders splat indices strictly from farthest to nearest along view forward', () => {
    const data = new Float32Array(3 * CVOL_SPLAT_FLOATS);
    // Splat 0: z = -1.0 (near when looking toward +z, far when looking toward -z)
    data[0 * CVOL_SPLAT_FLOATS + 2] = -1.0;
    // Splat 1: z = 2.5
    data[1 * CVOL_SPLAT_FLOATS + 2] = 2.5;
    // Splat 2: z = 0.25
    data[2 * CVOL_SPLAT_FLOATS + 2] = 0.25;

    const fwdPlusZ = sortSplatIndicesBackToFront(data, 3, { x: 0, y: 0, z: 1 });
    expect(Array.from(fwdPlusZ)).toEqual([1, 2, 0]);

    const fwdMinusZ = sortSplatIndicesBackToFront(data, 3, { x: 0, y: 0, z: -1 });
    expect(Array.from(fwdMinusZ)).toEqual([0, 2, 1]);
  });

  it('clamps to valid splat records and handles empty buffers gracefully', () => {
    const tiny = new Float32Array(CVOL_SPLAT_FLOATS - 1);
    expect(Array.from(sortSplatIndicesBackToFront(tiny, 5, { x: 0, y: 0, z: 1 }))).toEqual([]);
  });
});
