import { describe, expect, it } from 'vitest';
import type { Address } from '../frame/address';
import {
  V2_HOME_GALAXY_ADDRESS,
  V2_SOL_ADDRESS,
  classifyIntergalactic,
  classifyNode,
  v2NodeAddress,
  v2ObjectAddress,
  v2SmbhAddress,
  type IntergalacticKind,
  type NodeKind,
} from '../universe/v2';
import {
  PHENOMENON_FLOATS,
  approachDescriptorForStarSystem,
  defaultPhenomenonCamera,
  resolveV2Phenomenon,
  writePhenomenonUniform,
  type V2PhenomenonDescriptor,
} from './v2-phenomenon-scene';

function findNodeOfKind(kind: NodeKind) {
  for (let i = 1; i < 4000; i += 1) {
    const addr = v2NodeAddress(V2_HOME_GALAXY_ADDRESS, 0, i);
    if (classifyNode('ugb-0', addr) === kind) return addr;
  }
  throw new Error(`No node found for kind ${kind}`);
}

function findIntergalacticOfKind(kind: IntergalacticKind) {
  for (let i = 1; i < 1000; i += 1) {
    const addr = v2ObjectAddress(i, -i, 2, 0);
    if (classifyIntergalactic('ugb-0', addr) === kind) return addr;
  }
  throw new Error(`No intergalactic object found for kind ${kind}`);
}

describe('v2-phenomenon-scene', () => {
  it('returns null for galaxies and star systems', () => {
    expect(resolveV2Phenomenon('ugb-0', V2_HOME_GALAXY_ADDRESS)).toBeNull();
    expect(resolveV2Phenomenon('ugb-0', V2_SOL_ADDRESS)).toBeNull();
  });

  it('resolves descriptors and packs finite uniforms for all 5 phenomenon kinds', () => {
    const addresses = [
      findNodeOfKind('nebula'),
      findNodeOfKind('black-hole'),
      findNodeOfKind('supernova'),
      findNodeOfKind('rogue-star'),
      findNodeOfKind('rogue-planet'),
      findNodeOfKind('megastructure'),
      v2SmbhAddress(V2_HOME_GALAXY_ADDRESS),
      findIntergalacticOfKind('rogue-star'),
      findIntergalacticOfKind('black-hole'),
      findIntergalacticOfKind('megastructure'),
    ];

    const buf = new Float32Array(PHENOMENON_FLOATS);
    for (const addr of addresses) {
      const desc = resolveV2Phenomenon('ugb-0', addr);
      expect(desc).not.toBeNull();
      expect(desc!.name.length).toBeGreaterThan(0);
      expect(desc!.subtitle.length).toBeGreaterThan(0);
      expect(desc!.radiusM).toBeGreaterThan(0);

      const cam = defaultPhenomenonCamera(desc!);
      writePhenomenonUniform(buf, desc!, cam, 16 / 9, 123.4);
      for (let i = 0; i < PHENOMENON_FLOATS; i += 1) {
        expect(Number.isFinite(buf[i]!)).toBe(true);
      }
      expect(buf[19]).toBe(1);
    }
  });

  it('returns null for the v2 root, a cell and a sector', () => {
    const root: Address = { version: 2, levels: [] };
    const cell: Address = { version: 2, levels: [0, 0, 0] };
    const sector: Address = { version: 2, levels: [0, 0, 0, 0, 0] };

    expect(resolveV2Phenomenon('ugb-0', root)).toBeNull();
    expect(resolveV2Phenomenon('ugb-0', cell)).toBeNull();
    expect(resolveV2Phenomenon('ugb-0', sector)).toBeNull();
  });

  it('reaches all 5 megastructure kinds with distinct subkind codes and finite uniforms', () => {
    // Megastructures are ~1% of intergalactic objects and the kind is uniform over the five
    // variants, so a deterministic scan of object addresses collects every variant in a
    // few thousand megastructures. The cap keeps the scan bounded if the generator changes.
    const found = new Map<number, V2PhenomenonDescriptor>();
    for (let i = 1; i < 200_000 && found.size < 5; i += 1) {
      const desc = resolveV2Phenomenon('ugb-0', v2ObjectAddress(i, -i, i * 3, 0));
      if (desc?.kind === 'megastructure' && !found.has(desc.subkindCode)) {
        found.set(desc.subkindCode, desc);
      }
    }

    expect([...found.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);

    const buf = new Float32Array(PHENOMENON_FLOATS);
    for (const [code, desc] of found) {
      expect(desc.subkindCode).toBe(code);
      expect(desc.name.length).toBeGreaterThan(0);
      expect(desc.subtitle.length).toBeGreaterThan(0);
      expect(desc.radiusM).toBeGreaterThan(0);

      const cam = defaultPhenomenonCamera(desc);
      writePhenomenonUniform(buf, desc, cam, 16 / 9, 123.4);
      for (let i = 0; i < PHENOMENON_FLOATS; i += 1) {
        expect(Number.isFinite(buf[i]!)).toBe(true);
      }
      // KIND_CODE.megastructure === 4, camera_up_subkind carries the megastructure variant.
      expect(buf[23]).toBe(4);
      expect(buf[27]).toBe(code);
    }
  });

  it('offsets the phenomenon centre when packing approach uniforms', () => {
    const desc = resolveV2Phenomenon('ugb-0', findNodeOfKind('nebula'))!;
    const offset = { x: desc.radiusM * 50, y: -desc.radiusM * 12, z: desc.radiusM * 8 };
    const cam = {
      x: offset.x + desc.radiusM * 4,
      y: offset.y + desc.radiusM * 1.5,
      z: offset.z - desc.radiusM * 3,
      yaw: 0.2,
      pitch: -0.1,
      target: { x: 0, y: 0, z: 0 },
    };
    const buf = new Float32Array(PHENOMENON_FLOATS);
    writePhenomenonUniform(buf, desc, cam, 16 / 9, 42, 0.75, offset);

    expect(buf[16]).toBeCloseTo(4, 4);
    expect(buf[17]).toBeCloseTo(1.5, 4);
    expect(buf[18]).toBeCloseTo(-3, 4);
    expect(buf[19]).toBe(1);
    expect(buf[35]).toBeCloseTo(0.75, 5);
  });

  it('builds a star-system approach descriptor matching the orrery host star', () => {
    const desc = approachDescriptorForStarSystem('ugb-0', V2_SOL_ADDRESS);
    expect(desc).not.toBeNull();
    expect(desc!.kind).toBe('rogue-star');
    expect(desc!.name).toBe('Sol');
    expect(desc!.radiusM).toBeGreaterThan(0);
    expect(Number.isFinite(desc!.radiusM)).toBe(true);
  });
});
