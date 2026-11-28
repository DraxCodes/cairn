import { describe, expect, it } from 'vitest';
import {
  CVOL_FLAG_DETAIL_SHEET,
  CVOL_FLAG_GZIP_PAYLOAD,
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

function sampleHeader(withDetail: boolean): NebulaVolumeHeader {
  return {
    volW: 4,
    volH: 3,
    volD: 2,
    detailW: withDetail ? 6 : 0,
    detailH: withDetail ? 5 : 0,
    flags: withDetail ? CVOL_FLAG_DETAIL_SHEET : 0,
    aspectX: 1.85,
    aspectY: 1.15,
    aspectZ: 0.78,
    emissionGain: 2.35,
  };
}

describe('nebula-volume-format (.cvol v1)', () => {
  it('round-trips uncompressed volume + detail buffers cleanly', async () => {
    const hdr = sampleHeader(true);
    const vol = new Uint8Array(hdr.volW * hdr.volH * hdr.volD * 4);
    const det = new Uint8Array(hdr.detailW * hdr.detailH * 4);
    for (let i = 0; i < vol.length; i += 1) vol[i] = (i * 17) & 255;
    for (let i = 0; i < det.length; i += 1) det[i] = (i * 31 + 5) & 255;

    const encoded = encodeCvolUncompressed(hdr, vol, det);
    expect(encoded.byteLength).toBe(CVOL_HEADER_BYTES + vol.byteLength + det.byteLength);

    const decoded = await decodeCvol(toArrayBuffer(encoded));
    expect(decoded.header.volW).toBe(4);
    expect(decoded.header.detailW).toBe(6);
    expect(decoded.header.aspectX).toBeCloseTo(1.85, 5);
    expect(decoded.header.emissionGain).toBeCloseTo(2.35, 5);
    expect(decoded.volumeData).toEqual(vol);
    expect(decoded.detailData).toEqual(det);
  });

  it('round-trips gzip-compressed payload with detail=null', async () => {
    const hdr = sampleHeader(false);
    const vol = new Uint8Array(hdr.volW * hdr.volH * hdr.volD * 4);
    for (let i = 0; i < vol.length; i += 1) vol[i] = (i * 13 + 7) & 255;

    const gzipped = await gzipBytes(vol);
    const packed = packCvolWithPayload(hdr, gzipped, true);
    const parsed = parseCvolHeader(toArrayBuffer(packed));
    expect(parsed.flags & CVOL_FLAG_GZIP_PAYLOAD).toBe(CVOL_FLAG_GZIP_PAYLOAD);
    expect(parsed.flags & CVOL_FLAG_DETAIL_SHEET).toBe(0);

    const decoded = await decodeCvol(toArrayBuffer(packed));
    expect(decoded.volumeData).toEqual(vol);
    expect(decoded.detailData).toBeNull();
  });

  it('rejects invalid magic or version headers', () => {
    const bad = new Uint8Array(CVOL_HEADER_BYTES);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol magic/);

    const view = new DataView(bad.buffer);
    view.setUint32(0, 0x4c4f5643, true);
    view.setUint32(4, 99, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Unsupported \.cvol version/);

    // Detail flag set with zero/oversized detail dimensions should throw cleanly.
    view.setUint32(4, 1, true);
    view.setUint32(8, 8, true);
    view.setUint32(12, 8, true);
    view.setUint32(16, 8, true);
    view.setUint32(28, CVOL_FLAG_DETAIL_SHEET, true);
    view.setFloat32(32, 1, true);
    view.setFloat32(36, 1, true);
    view.setFloat32(40, 1, true);
    view.setFloat32(44, 1, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol detail dimensions/);
    view.setUint32(20, 8192, true);
    view.setUint32(24, 64, true);
    expect(() => parseCvolHeader(bad.buffer)).toThrow(/Invalid \.cvol detail dimensions/);
  });
});
