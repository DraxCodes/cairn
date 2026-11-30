import { describe, expect, it } from 'vitest';
import {
  CVOL_FLAG_GZIP_PAYLOAD,
  CVOL_FLAG_HERO_ATLAS,
  CVOL_FLAG_HERO_TINT,
  CVOL_FLAG_SPLATS,
  CVOL_FLAG_TINT_VOLUME,
  CVOL_HEADER_BYTES,
  CVOL_HEADER_BYTES_V3,
  CVOL_HEADER_BYTES_V4,
  CVOL_SPLAT_FLOATS,
  CVOL_VERSION_V3,
  CVOL_VERSION_V4,
  clampHeroTileUvw,
  decodeCvol,
  encodeCvolUncompressed,
  packCvolWithPayload,
  parseCvolHeader,
  type NebulaVolumeHeader,
} from './nebula-volume-format';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([toArrayBuffer(bytes)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function sampleHeader(withTint: boolean): NebulaVolumeHeader {
  return {
    volW: 4,
    volH: 3,
    volD: 2,
    tintW: withTint ? 4 : 0,
    tintH: withTint ? 3 : 0,
    tintD: withTint ? 2 : 0,
    flags: withTint ? CVOL_FLAG_TINT_VOLUME : 0,
    aspectX: 1.42,
    aspectY: 1.42,
    aspectZ: 1.32,
    emissionGain: 2.35,
  };
}

describe('nebula-volume-format (.cvol v2 and v3)', () => {
  it('round-trips uncompressed physical + tint 3D buffers cleanly', async () => {
    const hdr = sampleHeader(true);
    const vol = new Uint8Array(hdr.volW * hdr.volH * hdr.volD * 4);
    const tint = new Uint8Array(hdr.tintW * hdr.tintH * hdr.tintD * 4);
    for (let i = 0; i < vol.length; i += 1) vol[i] = (i * 17) & 255;
    for (let i = 0; i < tint.length; i += 1) tint[i] = (i * 31 + 5) & 255;

    const encoded = encodeCvolUncompressed(hdr, vol, tint);
    expect(encoded.byteLength).toBe(CVOL_HEADER_BYTES + vol.byteLength + tint.byteLength);

    const decoded = await decodeCvol(toArrayBuffer(encoded));
    expect(decoded.header.volW).toBe(4);
    expect(decoded.header.tintD).toBe(2);
    expect(decoded.header.aspectX).toBeCloseTo(1.42, 5);
    expect(decoded.header.aspectZ).toBeCloseTo(1.32, 5);
    expect(decoded.header.emissionGain).toBeCloseTo(2.35, 5);
    expect(decoded.volumeData).toEqual(vol);
    expect(decoded.tintData).toEqual(tint);
  });

  it('round-trips gzip-compressed payload with tintData=null', async () => {
    const hdr = sampleHeader(false);
    const vol = new Uint8Array(hdr.volW * hdr.volH * hdr.volD * 4);
    for (let i = 0; i < vol.length; i += 1) vol[i] = (i * 13 + 7) & 255;

    const gzipped = await gzipBytes(vol);
    const packed = packCvolWithPayload(hdr, gzipped, true);
    const parsed = parseCvolHeader(toArrayBuffer(packed));
    expect(parsed.flags & CVOL_FLAG_GZIP_PAYLOAD).toBe(CVOL_FLAG_GZIP_PAYLOAD);
    expect(parsed.flags & CVOL_FLAG_TINT_VOLUME).toBe(0);

    const decoded = await decodeCvol(toArrayBuffer(packed));
    expect(decoded.volumeData).toEqual(vol);
    expect(decoded.tintData).toBeNull();
  });

  it('round-trips uncompressed and gzip-compressed v3 containers with 1 and 2 heroes', async () => {
    for (const compressed of [false, true]) {
      for (const heroCount of [1, 2]) {
        const hdr: NebulaVolumeHeader = {
          version: CVOL_VERSION_V3,
          volW: 4,
          volH: 4,
          volD: 4,
          tintW: 0,
          tintH: 0,
          tintD: 0,
          flags: CVOL_FLAG_HERO_ATLAS,
          aspectX: 1,
          aspectY: 1,
          aspectZ: 1,
          emissionGain: 1,
          heroW: 8,
          heroH: 8,
          heroD: 8,
          heroes: [
            {
              centerX: 0.1,
              centerY: 0.2,
              centerZ: 0.3,
              halfExtentX: 0.5,
              halfExtentY: 0.5,
              halfExtentZ: 0.5,
              tileUMin: 0.0,
              tileUMax: 0.5,
              gain: 1.2,
            },
            ...(heroCount === 2
              ? [
                  {
                    centerX: -0.1,
                    centerY: -0.2,
                    centerZ: -0.3,
                    halfExtentX: 0.4,
                    halfExtentY: 0.4,
                    halfExtentZ: 0.4,
                    tileUMin: 0.5,
                    tileUMax: 1.0,
                    gain: 1.5,
                  },
                ]
              : []),
          ],
        };

        const vol = new Uint8Array(hdr.volW * hdr.volH * hdr.volD * 4);
        const heroData = new Uint8Array((hdr.heroW ?? 0) * (hdr.heroH ?? 0) * (hdr.heroD ?? 0) * 4);
        for (let i = 0; i < vol.length; i++) vol[i] = (i + 3) & 255;
        for (let i = 0; i < heroData.length; i++) heroData[i] = (i * 7) & 255;

        let packed: Uint8Array;
        if (compressed) {
          const payload = new Uint8Array(vol.length + heroData.length);
          payload.set(vol, 0);
          payload.set(heroData, vol.length);
          const gzipped = await gzipBytes(payload);
          packed = packCvolWithPayload(hdr, gzipped, true);
        } else {
          packed = encodeCvolUncompressed(hdr, vol, null, heroData);
        }

        expect(packed.byteLength).toBeGreaterThanOrEqual(CVOL_HEADER_BYTES_V3);
        const decoded = await decodeCvol(toArrayBuffer(packed));
        expect(decoded.header.version).toBe(3);
        expect(decoded.header.flags & CVOL_FLAG_HERO_ATLAS).toBe(CVOL_FLAG_HERO_ATLAS);
        expect(decoded.header.heroes?.length).toBe(heroCount);
        expect(decoded.header.heroes?.[0]?.centerX).toBeCloseTo(0.1, 5);
        expect(decoded.header.heroes?.[0]?.gain).toBeCloseTo(1.2, 5);
        if (heroCount === 2) {
          expect(decoded.header.heroes?.[1]?.tileUMin).toBeCloseTo(0.5, 5);
          expect(decoded.header.heroes?.[1]?.gain).toBeCloseTo(1.5, 5);
        }
        expect(decoded.volumeData).toEqual(vol);
        expect(decoded.heroData).toEqual(heroData);
      }
    }
  });

  it('validates v3 constraints and throws correctly', () => {
    // v2 with hero atlas flag set throws.
    const v2Hdr: NebulaVolumeHeader = sampleHeader(false);
    const v2Bytes = encodeCvolUncompressed(v2Hdr, new Uint8Array(4 * 3 * 2 * 4));
    const viewV2 = new DataView(v2Bytes.buffer);
    viewV2.setUint32(32, CVOL_FLAG_HERO_ATLAS, true);
    expect(() => parseCvolHeader(toArrayBuffer(v2Bytes))).toThrow();

    // Truncated v3 buffer (< CVOL_HEADER_BYTES_V3) throws.
    const trunc = new Uint8Array(CVOL_HEADER_BYTES_V3 - 10);
    expect(() => parseCvolHeader(trunc.buffer)).toThrow();

    // Invalid heroCount (0 or > 2 with hero flag set) throws.
    const v3BaseHdr: NebulaVolumeHeader = {
      version: CVOL_VERSION_V3,
      volW: 4,
      volH: 4,
      volD: 4,
      tintW: 0,
      tintH: 0,
      tintD: 0,
      flags: CVOL_FLAG_HERO_ATLAS,
      aspectX: 1,
      aspectY: 1,
      aspectZ: 1,
      emissionGain: 1,
      heroW: 8,
      heroH: 8,
      heroD: 8,
      heroes: [],
    };
    expect(() => encodeCvolUncompressed(v3BaseHdr, new Uint8Array(4 * 4 * 4 * 4), null, new Uint8Array(8 * 8 * 8 * 4))).toThrow();

    // Invalid hero bounds / gain / tile ranges throw.
    const badHeroHdr: NebulaVolumeHeader = {
      ...v3BaseHdr,
      heroes: [
        {
          centerX: 0,
          centerY: 0,
          centerZ: 0,
          halfExtentX: -0.1,
          halfExtentY: 0.5,
          halfExtentZ: 0.5,
          tileUMin: 0,
          tileUMax: 0.5,
          gain: 1.0,
        },
      ],
    };
    expect(() => encodeCvolUncompressed(badHeroHdr, new Uint8Array(4 * 4 * 4 * 4), null, new Uint8Array(8 * 8 * 8 * 4))).toThrow();

    const badTileHdr: NebulaVolumeHeader = {
      ...v3BaseHdr,
      heroes: [
        {
          centerX: 0,
          centerY: 0,
          centerZ: 0,
          halfExtentX: 0.5,
          halfExtentY: 0.5,
          halfExtentZ: 0.5,
          tileUMin: 0.6,
          tileUMax: 0.4,
          gain: 1.0,
        },
      ],
    };
    expect(() => encodeCvolUncompressed(badTileHdr, new Uint8Array(4 * 4 * 4 * 4), null, new Uint8Array(8 * 8 * 8 * 4))).toThrow();
  });

  it('clamps hero tile UVW to maintain boundary isolation on a 256x128x128 atlas', () => {
    const tileSize = 128;
    const tileUMin0 = 0.0;
    const tileUMax0 = 0.5;
    const tileUMin1 = 0.5;
    const tileUMax1 = 1.0;

    const [u0_min, v0_min, w0_min] = clampHeroTileUvw(0, 0, 0, tileUMin0, tileUMax0, tileSize);
    const [u0_max, v0_max, w0_max] = clampHeroTileUvw(1, 1, 1, tileUMin0, tileUMax0, tileSize);

    const [u1_min] = clampHeroTileUvw(0, 0, 0, tileUMin1, tileUMax1, tileSize);
    const [u1_max] = clampHeroTileUvw(1, 1, 1, tileUMin1, tileUMax1, tileSize);

    const expectedMin0 = 0.5 / 256;
    const expectedMax0 = 127.5 / 256;
    const expectedMin1 = 128.5 / 256;
    const expectedMax1 = 255.5 / 256;

    expect(u0_min).toBeCloseTo(expectedMin0, 5);
    expect(u0_max).toBeCloseTo(expectedMax0, 5);
    expect(u1_min).toBeCloseTo(expectedMin1, 5);
    expect(u1_max).toBeCloseTo(expectedMax1, 5);

    expect(v0_min).toBeCloseTo(0.5 / 128, 5);
    expect(v0_max).toBeCloseTo(127.5 / 128, 5);
    expect(w0_min).toBeCloseTo(0.5 / 128, 5);
    expect(w0_max).toBeCloseTo(127.5 / 128, 5);
  });

  it('enforces Hero AABB containment inside macro bounds and disjoint atlas tile slices for dual-hero volumes', async () => {
    const hdr: NebulaVolumeHeader = {
      version: CVOL_VERSION_V3,
      volW: 4,
      volH: 4,
      volD: 4,
      tintW: 0,
      tintH: 0,
      tintD: 0,
      flags: CVOL_FLAG_HERO_ATLAS,
      aspectX: 1.65,
      aspectY: 1.42,
      aspectZ: 1.18,
      emissionGain: 1.85,
      heroW: 8,
      heroH: 4,
      heroD: 4,
      heroes: [
        {
          centerX: 0.0,
          centerY: -0.02,
          centerZ: -0.05,
          halfExtentX: 0.16,
          halfExtentY: 0.17,
          halfExtentZ: 0.14,
          tileUMin: 0.0,
          tileUMax: 0.5,
          gain: 1.5,
        },
        {
          centerX: -0.74,
          centerY: -0.08,
          centerZ: 0.02,
          halfExtentX: 0.44,
          halfExtentY: 0.46,
          halfExtentZ: 0.36,
          tileUMin: 0.5,
          tileUMax: 1.0,
          gain: 1.48,
        },
      ],
    };
    const packed = encodeCvolUncompressed(
      hdr,
      new Uint8Array(4 * 4 * 4 * 4),
      null,
      new Uint8Array(8 * 4 * 4 * 4),
    );
    const decoded = await decodeCvol(toArrayBuffer(packed));
    const heroes = decoded.header.heroes ?? [];
    expect(heroes.length).toBe(2);

    const aspects = [decoded.header.aspectX, decoded.header.aspectY, decoded.header.aspectZ] as const;
    for (let i = 0; i < heroes.length; i += 1) {
      const h = heroes[i]!;
      expect(Math.abs(h.centerX) + h.halfExtentX).toBeLessThanOrEqual(aspects[0]);
      expect(Math.abs(h.centerY) + h.halfExtentY).toBeLessThanOrEqual(aspects[1]);
      expect(Math.abs(h.centerZ) + h.halfExtentZ).toBeLessThanOrEqual(aspects[2]);
      expect(h.tileUMin).toBeLessThan(h.tileUMax);
      const [uLo] = clampHeroTileUvw(0, 0.5, 0.5, h.tileUMin, h.tileUMax, 128);
      const [uHi] = clampHeroTileUvw(1, 0.5, 0.5, h.tileUMin, h.tileUMax, 128);
      expect(uLo).toBeGreaterThan(h.tileUMin);
      expect(uHi).toBeLessThan(h.tileUMax);
    }
    expect(heroes[0]!.tileUMax).toBeLessThanOrEqual(heroes[1]!.tileUMin);
  });

  it('rejects invalid magic, version, or tint dimensions', () => {
    const bad = new Uint8Array(CVOL_HEADER_BYTES);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol magic/);

    const view = new DataView(bad.buffer);
    view.setUint32(0, 0x4c4f5643, true);
    view.setUint32(4, 99, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Unsupported \.cvol version/);

    // Reject invalid volume dimensions (0 or > 512) and non-positive aspects.
    view.setUint32(4, 2, true);
    view.setUint32(8, 0, true);
    view.setUint32(12, 8, true);
    view.setUint32(16, 8, true);
    view.setFloat32(36, 1, true);
    view.setFloat32(40, 1, true);
    view.setFloat32(44, 1, true);
    view.setFloat32(48, 1, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol volume dimensions/);
    view.setUint32(8, 600, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol volume dimensions/);

    // Non-zero tint dimensions without tint flag should throw cleanly.
    view.setUint32(8, 8, true);
    view.setUint32(20, 4, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Unexpected non-zero \.cvol tint dimensions/);

    // Tint flag set with zero/oversized tint dimensions should throw cleanly.
    view.setUint32(20, 0, true);
    view.setUint32(32, CVOL_FLAG_TINT_VOLUME, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol tint dimensions/);
    view.setUint32(20, 512, true);
    view.setUint32(24, 64, true);
    view.setUint32(28, 64, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol tint dimensions/);

    // Reject non-positive emissionGain or aspect.
    view.setUint32(20, 64, true);
    view.setFloat32(48, 0, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol aspect or emissionGain/);
  });

  it('round-trips uncompressed and gzip-compressed v4 containers with hero tint and splats', async () => {
    const splatCount = 3;
    const hdr: NebulaVolumeHeader = {
      version: CVOL_VERSION_V4,
      volW: 4,
      volH: 4,
      volD: 4,
      tintW: 4,
      tintH: 4,
      tintD: 4,
      flags:
        CVOL_FLAG_TINT_VOLUME |
        CVOL_FLAG_HERO_ATLAS |
        CVOL_FLAG_HERO_TINT |
        CVOL_FLAG_SPLATS,
      aspectX: 1.85,
      aspectY: 1.62,
      aspectZ: 1.68,
      emissionGain: 1.94,
      heroW: 8,
      heroH: 4,
      heroD: 4,
      heroes: [
        {
          centerX: 0,
          centerY: -0.02,
          centerZ: -0.05,
          halfExtentX: 0.16,
          halfExtentY: 0.17,
          halfExtentZ: 0.14,
          tileUMin: 0,
          tileUMax: 0.5,
          gain: 1.56,
        },
        {
          centerX: -0.74,
          centerY: -0.08,
          centerZ: 0.02,
          halfExtentX: 0.44,
          halfExtentY: 0.46,
          halfExtentZ: 0.44,
          tileUMin: 0.5,
          tileUMax: 1.0,
          gain: 1.52,
        },
      ],
      splatCount,
    };

    const vol = new Uint8Array(hdr.volW * hdr.volH * hdr.volD * 4).fill(42);
    const tint = new Uint8Array(hdr.tintW * hdr.tintH * hdr.tintD * 4).fill(99);
    const heroData = new Uint8Array((hdr.heroW ?? 0) * (hdr.heroH ?? 0) * (hdr.heroD ?? 0) * 4).fill(17);
    const heroTintData = new Uint8Array(heroData.byteLength).fill(211);
    const splatData = new Float32Array(splatCount * CVOL_SPLAT_FLOATS);
    for (let i = 0; i < splatData.length; i += 1) {
      splatData[i] = (i - 10) * 0.125;
    }

    const uncompressed = encodeCvolUncompressed(hdr, vol, tint, heroData, heroTintData, splatData);
    expect(uncompressed.byteLength).toBeGreaterThanOrEqual(CVOL_HEADER_BYTES_V4);
    const decUncomp = await decodeCvol(toArrayBuffer(uncompressed));
    expect(decUncomp.header.version).toBe(CVOL_VERSION_V4);
    expect(decUncomp.header.splatCount).toBe(splatCount);
    expect(decUncomp.heroTintData).toEqual(heroTintData);
    expect(decUncomp.splatData).toEqual(splatData);

    const payloadBytes = new Uint8Array(
      vol.byteLength + tint.byteLength + heroData.byteLength + heroTintData.byteLength + splatData.byteLength,
    );
    let off = 0;
    payloadBytes.set(vol, off);
    off += vol.byteLength;
    payloadBytes.set(tint, off);
    off += tint.byteLength;
    payloadBytes.set(heroData, off);
    off += heroData.byteLength;
    payloadBytes.set(heroTintData, off);
    off += heroTintData.byteLength;
    payloadBytes.set(new Uint8Array(splatData.buffer), off);

    const packedGz = packCvolWithPayload(hdr, await gzipBytes(payloadBytes), true);
    const decGz = await decodeCvol(toArrayBuffer(packedGz));
    expect(decGz.header.version).toBe(CVOL_VERSION_V4);
    expect(decGz.heroTintData).toEqual(heroTintData);
    expect(decGz.splatData).toEqual(splatData);
  });
});
