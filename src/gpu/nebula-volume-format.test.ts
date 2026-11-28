import { describe, expect, it } from 'vitest';
import {
  CVOL_FLAG_GZIP_PAYLOAD,
  CVOL_FLAG_TINT_VOLUME,
  CVOL_HEADER_BYTES,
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

describe('nebula-volume-format (.cvol v2)', () => {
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
});
