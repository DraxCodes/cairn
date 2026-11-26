import { describe, expect, it } from 'vitest';
import {
  V2_HOME_GALAXY_ADDRESS,
  V2_SOL_ADDRESS,
  classifyIntergalactic,
  classifyNode,
  v2NodeAddress,
  v2ObjectAddress,
  type IntergalacticKind,
  type NodeKind,
} from '../universe/v2';
import {
  PHENOMENON_FLOATS,
  defaultPhenomenonCamera,
  resolveV2Phenomenon,
  writePhenomenonUniform,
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
      findNodeOfKind('megastructure'),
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
});
