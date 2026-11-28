/**
 * Binary `.cvol` v1 volumetric nebula container format.
 *
 * Layout (48-byte little-endian header + optional gzip-compressed payload):
 *   0..3   u32  magic ('CVOL' = 0x4c4f5643)
 *   4..7   u32  version (1)
 *   8..11  u32  volW
 *  12..15  u32  volH
 *  16..19  u32  volD
 *  20..23  u32  detailW
 *  24..27  u32  detailH
 *  28..31  u32  flags (bit 0: has detail sheet, bit 2: gzip payload)
 *  32..35  f32  aspectX (half-extent multiplier in nebula R)
 *  36..39  f32  aspectY
 *  40..43  f32  aspectZ
 *  44..47  f32  emissionGain
 *
 * Payload:
 *   volW * volH * volD * 4 bytes (RGBA8: linear/calibrated emission RGB + dust extinction A)
 *   + (if detail flag & dims > 0) detailW * detailH * 4 bytes (RGBA8: crisp detail RGB + dust A)
 */

export const CVOL_MAGIC = 0x4c4f5643;
export const CVOL_VERSION = 1;
export const CVOL_HEADER_BYTES = 48;

export const CVOL_FLAG_DETAIL_SHEET = 1;
export const CVOL_FLAG_GZIP_PAYLOAD = 4;

export interface NebulaVolumeHeader {
  readonly volW: number;
  readonly volH: number;
  readonly volD: number;
  readonly detailW: number;
  readonly detailH: number;
  readonly flags: number;
  readonly aspectX: number;
  readonly aspectY: number;
  readonly aspectZ: number;
  readonly emissionGain: number;
}

export interface DecodedNebulaVolume {
  readonly header: NebulaVolumeHeader;
  readonly volumeData: Uint8Array;
  readonly detailData: Uint8Array | null;
}

function writeCvolHeader(view: DataView, header: NebulaVolumeHeader, flags: number): void {
  view.setUint32(0, CVOL_MAGIC, true);
  view.setUint32(4, CVOL_VERSION, true);
  view.setUint32(8, header.volW >>> 0, true);
  view.setUint32(12, header.volH >>> 0, true);
  view.setUint32(16, header.volD >>> 0, true);
  view.setUint32(20, header.detailW >>> 0, true);
  view.setUint32(24, header.detailH >>> 0, true);
  view.setUint32(28, flags >>> 0, true);
  view.setFloat32(32, header.aspectX, true);
  view.setFloat32(36, header.aspectY, true);
  view.setFloat32(40, header.aspectZ, true);
  view.setFloat32(44, header.emissionGain, true);
}

/**
 * Validate and parse the 48-byte `.cvol` header.
 */
export function parseCvolHeader(buffer: ArrayBuffer): NebulaVolumeHeader {
  if (buffer.byteLength < CVOL_HEADER_BYTES) {
    throw new Error(`Invalid .cvol buffer: ${buffer.byteLength} bytes < ${CVOL_HEADER_BYTES}`);
  }
  const view = new DataView(buffer, 0, CVOL_HEADER_BYTES);
  const magic = view.getUint32(0, true);
  if (magic !== CVOL_MAGIC) {
    throw new Error(`Invalid .cvol magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint32(4, true);
  if (version !== CVOL_VERSION) {
    throw new Error(`Unsupported .cvol version: ${version}`);
  }
  const volW = view.getUint32(8, true);
  const volH = view.getUint32(12, true);
  const volD = view.getUint32(16, true);
  const detailW = view.getUint32(20, true);
  const detailH = view.getUint32(24, true);
  const flags = view.getUint32(28, true);
  const aspectX = view.getFloat32(32, true);
  const aspectY = view.getFloat32(36, true);
  const aspectZ = view.getFloat32(40, true);
  const emissionGain = view.getFloat32(44, true);

  if (volW === 0 || volH === 0 || volD === 0 || volW > 512 || volH > 512 || volD > 512) {
    throw new Error(`Invalid .cvol volume dimensions: ${volW}x${volH}x${volD}`);
  }
  const hasDetailFlag = (flags & CVOL_FLAG_DETAIL_SHEET) !== 0;
  if (hasDetailFlag) {
    if (detailW === 0 || detailH === 0 || detailW > 4096 || detailH > 4096) {
      throw new Error(`Invalid .cvol detail dimensions: ${detailW}x${detailH}`);
    }
  } else if (detailW > 4096 || detailH > 4096) {
    throw new Error(`Invalid .cvol detail dimensions: ${detailW}x${detailH}`);
  }
  if (
    !Number.isFinite(aspectX) ||
    !Number.isFinite(aspectY) ||
    !Number.isFinite(aspectZ) ||
    !Number.isFinite(emissionGain) ||
    aspectX <= 0 ||
    aspectY <= 0 ||
    aspectZ <= 0 ||
    emissionGain <= 0
  ) {
    throw new Error('Invalid .cvol aspect or emissionGain in header.');
  }

  return {
    volW,
    volH,
    volD,
    detailW,
    detailH,
    flags,
    aspectX,
    aspectY,
    aspectZ,
    emissionGain,
  };
}

/**
 * Wrap raw or compressed payload bytes with a 48-byte `.cvol` header.
 */
export function packCvolWithPayload(
  header: NebulaVolumeHeader,
  payloadBytes: Uint8Array,
  gzipCompressed: boolean,
): Uint8Array {
  const hasDetail = header.detailW > 0 && header.detailH > 0;
  let flags = header.flags & ~(CVOL_FLAG_GZIP_PAYLOAD | CVOL_FLAG_DETAIL_SHEET);
  if (hasDetail) flags |= CVOL_FLAG_DETAIL_SHEET;
  if (gzipCompressed) flags |= CVOL_FLAG_GZIP_PAYLOAD;

  const out = new Uint8Array(CVOL_HEADER_BYTES + payloadBytes.byteLength);
  writeCvolHeader(new DataView(out.buffer, out.byteOffset, CVOL_HEADER_BYTES), header, flags);
  out.set(payloadBytes, CVOL_HEADER_BYTES);
  return out;
}

/**
 * Encode an uncompressed `.cvol` v1 container from volume and optional detail RGBA8 data.
 */
export function encodeCvolUncompressed(
  header: NebulaVolumeHeader,
  volumeData: Uint8Array,
  detailData: Uint8Array | null = null,
): Uint8Array {
  const expectedVolBytes = header.volW * header.volH * header.volD * 4;
  if (volumeData.byteLength !== expectedVolBytes) {
    throw new Error(
      `Volume byte length mismatch: expected ${expectedVolBytes}, got ${volumeData.byteLength}`,
    );
  }
  const hasDetail = Boolean(detailData && header.detailW > 0 && header.detailH > 0);
  const expectedDetailBytes = hasDetail ? header.detailW * header.detailH * 4 : 0;
  if (hasDetail && detailData!.byteLength !== expectedDetailBytes) {
    throw new Error(
      `Detail byte length mismatch: expected ${expectedDetailBytes}, got ${detailData!.byteLength}`,
    );
  }

  const payload = new Uint8Array(expectedVolBytes + expectedDetailBytes);
  payload.set(volumeData, 0);
  if (hasDetail && detailData) {
    payload.set(detailData, expectedVolBytes);
  }
  return packCvolWithPayload(
    {
      ...header,
      detailW: hasDetail ? header.detailW : 0,
      detailH: hasDetail ? header.detailH : 0,
    },
    payload,
    false,
  );
}

async function gunzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream("gzip") is unavailable in this runtime.');
  }
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy]).stream().pipeThrough(
    new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>,
  );
  const rawBuffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(rawBuffer);
}

/**
 * Parse and decode a `.cvol` v1 buffer (uncompressed or gzip payload) into typed RGBA8 views.
 */
export async function decodeCvol(buffer: ArrayBuffer): Promise<DecodedNebulaVolume> {
  const header = parseCvolHeader(buffer);
  const compressedSlice = new Uint8Array(buffer, CVOL_HEADER_BYTES);
  const rawPayload =
    (header.flags & CVOL_FLAG_GZIP_PAYLOAD) !== 0
      ? await gunzipBytes(compressedSlice)
      : compressedSlice;

  const volBytes = header.volW * header.volH * header.volD * 4;
  const hasDetail =
    (header.flags & CVOL_FLAG_DETAIL_SHEET) !== 0 && header.detailW > 0 && header.detailH > 0;
  const detailBytes = hasDetail ? header.detailW * header.detailH * 4 : 0;
  const expectedTotal = volBytes + detailBytes;

  if (rawPayload.byteLength !== expectedTotal) {
    throw new Error(
      `Corrupt .cvol payload size: expected ${expectedTotal} bytes, got ${rawPayload.byteLength}`,
    );
  }

  const volumeData = rawPayload.subarray(0, volBytes);
  const detailData = hasDetail ? rawPayload.subarray(volBytes, volBytes + detailBytes) : null;

  return {
    header,
    volumeData,
    detailData,
  };
}
