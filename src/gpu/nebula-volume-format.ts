/**
 * Binary `.cvol` v2 physical dual-3D volumetric nebula container format.
 *
 * Layout (52-byte little-endian header + optional gzip-compressed payload):
 *   0..3   u32  magic ('CVOL' = 0x4c4f5643)
 *   4..7   u32  version (2)
 *   8..11  u32  volW (1..512)
 *  12..15  u32  volH (1..512)
 *  16..19  u32  volD (1..512)
 *  20..23  u32  tintW (0 or 1..256)
 *  24..27  u32  tintH (0 or 1..256)
 *  28..31  u32  tintD (0 or 1..256)
 *  32..35  u32  flags (bit 0: has tint 3D volume, bit 2: gzip payload)
 *  36..39  f32  aspectX (half-extent multiplier in nebula R)
 *  40..43  f32  aspectY
 *  44..47  f32  aspectZ
 *  48..51  f32  emissionGain
 *
 * Payload:
 *   volW * volH * volD * 4 bytes (RGBA8: [dust, gas, light, rim])
 *   + (if tint flag & dims > 0) tintW * tintH * tintD * 4 bytes (RGBA8: [tintR, tintG, tintB, bounce])
 */

export const CVOL_MAGIC = 0x4c4f5643;
export const CVOL_VERSION = 2;
export const CVOL_HEADER_BYTES = 52;

export const CVOL_FLAG_TINT_VOLUME = 1;
export const CVOL_FLAG_GZIP_PAYLOAD = 4;

export interface NebulaVolumeHeader {
  readonly volW: number;
  readonly volH: number;
  readonly volD: number;
  readonly tintW: number;
  readonly tintH: number;
  readonly tintD: number;
  readonly flags: number;
  readonly aspectX: number;
  readonly aspectY: number;
  readonly aspectZ: number;
  readonly emissionGain: number;
}

export interface DecodedNebulaVolume {
  readonly header: NebulaVolumeHeader;
  readonly volumeData: Uint8Array;
  readonly tintData: Uint8Array | null;
}

function writeCvolHeader(view: DataView, header: NebulaVolumeHeader, flags: number): void {
  view.setUint32(0, CVOL_MAGIC, true);
  view.setUint32(4, CVOL_VERSION, true);
  view.setUint32(8, header.volW >>> 0, true);
  view.setUint32(12, header.volH >>> 0, true);
  view.setUint32(16, header.volD >>> 0, true);
  view.setUint32(20, header.tintW >>> 0, true);
  view.setUint32(24, header.tintH >>> 0, true);
  view.setUint32(28, header.tintD >>> 0, true);
  view.setUint32(32, flags >>> 0, true);
  view.setFloat32(36, header.aspectX, true);
  view.setFloat32(40, header.aspectY, true);
  view.setFloat32(44, header.aspectZ, true);
  view.setFloat32(48, header.emissionGain, true);
}

/**
 * Validate and parse the 52-byte `.cvol` v2 header.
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
  const tintW = view.getUint32(20, true);
  const tintH = view.getUint32(24, true);
  const tintD = view.getUint32(28, true);
  const flags = view.getUint32(32, true);
  const aspectX = view.getFloat32(36, true);
  const aspectY = view.getFloat32(40, true);
  const aspectZ = view.getFloat32(44, true);
  const emissionGain = view.getFloat32(48, true);

  if (volW === 0 || volH === 0 || volD === 0 || volW > 512 || volH > 512 || volD > 512) {
    throw new Error(`Invalid .cvol volume dimensions: ${volW}x${volH}x${volD}`);
  }
  const hasTintFlag = (flags & CVOL_FLAG_TINT_VOLUME) !== 0;
  if (hasTintFlag) {
    if (tintW === 0 || tintH === 0 || tintD === 0 || tintW > 256 || tintH > 256 || tintD > 256) {
      throw new Error(`Invalid .cvol tint dimensions: ${tintW}x${tintH}x${tintD}`);
    }
  } else if (tintW !== 0 || tintH !== 0 || tintD !== 0) {
    throw new Error(`Unexpected non-zero .cvol tint dimensions without tint flag: ${tintW}x${tintH}x${tintD}`);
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
    tintW,
    tintH,
    tintD,
    flags,
    aspectX,
    aspectY,
    aspectZ,
    emissionGain,
  };
}

/**
 * Wrap raw or compressed payload bytes with a 52-byte `.cvol` v2 header.
 */
export function packCvolWithPayload(
  header: NebulaVolumeHeader,
  payloadBytes: Uint8Array,
  gzipCompressed: boolean,
): Uint8Array {
  const hasTint = header.tintW > 0 && header.tintH > 0 && header.tintD > 0;
  let flags = header.flags & ~(CVOL_FLAG_GZIP_PAYLOAD | CVOL_FLAG_TINT_VOLUME);
  if (hasTint) flags |= CVOL_FLAG_TINT_VOLUME;
  if (gzipCompressed) flags |= CVOL_FLAG_GZIP_PAYLOAD;

  const out = new Uint8Array(CVOL_HEADER_BYTES + payloadBytes.byteLength);
  writeCvolHeader(new DataView(out.buffer, out.byteOffset, CVOL_HEADER_BYTES), header, flags);
  out.set(payloadBytes, CVOL_HEADER_BYTES);
  return out;
}

/**
 * Encode an uncompressed `.cvol` v2 container from primary 3D volume and optional 3D tint RGBA8 data.
 */
export function encodeCvolUncompressed(
  header: NebulaVolumeHeader,
  volumeData: Uint8Array,
  tintData: Uint8Array | null = null,
): Uint8Array {
  const expectedVolBytes = header.volW * header.volH * header.volD * 4;
  if (volumeData.byteLength !== expectedVolBytes) {
    throw new Error(
      `Volume byte length mismatch: expected ${expectedVolBytes}, got ${volumeData.byteLength}`,
    );
  }
  const hasTint = Boolean(tintData && header.tintW > 0 && header.tintH > 0 && header.tintD > 0);
  const expectedTintBytes = hasTint ? header.tintW * header.tintH * header.tintD * 4 : 0;
  if (hasTint && tintData!.byteLength !== expectedTintBytes) {
    throw new Error(
      `Tint volume byte length mismatch: expected ${expectedTintBytes}, got ${tintData!.byteLength}`,
    );
  }

  const payload = new Uint8Array(expectedVolBytes + expectedTintBytes);
  payload.set(volumeData, 0);
  if (hasTint && tintData) {
    payload.set(tintData, expectedVolBytes);
  }
  return packCvolWithPayload(
    {
      ...header,
      tintW: hasTint ? header.tintW : 0,
      tintH: hasTint ? header.tintH : 0,
      tintD: hasTint ? header.tintD : 0,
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
 * Parse and decode a `.cvol` v2 buffer (uncompressed or gzip payload) into typed RGBA8 views.
 */
export async function decodeCvol(buffer: ArrayBuffer): Promise<DecodedNebulaVolume> {
  const header = parseCvolHeader(buffer);
  const compressedSlice = new Uint8Array(buffer, CVOL_HEADER_BYTES);
  const rawPayload =
    (header.flags & CVOL_FLAG_GZIP_PAYLOAD) !== 0
      ? await gunzipBytes(compressedSlice)
      : compressedSlice;

  const volBytes = header.volW * header.volH * header.volD * 4;
  const hasTint =
    (header.flags & CVOL_FLAG_TINT_VOLUME) !== 0 &&
    header.tintW > 0 &&
    header.tintH > 0 &&
    header.tintD > 0;
  const tintBytes = hasTint ? header.tintW * header.tintH * header.tintD * 4 : 0;
  const expectedTotal = volBytes + tintBytes;

  if (rawPayload.byteLength !== expectedTotal) {
    throw new Error(
      `Corrupt .cvol payload size: expected ${expectedTotal} bytes, got ${rawPayload.byteLength}`,
    );
  }

  const volumeData = rawPayload.subarray(0, volBytes);
  const tintData = hasTint ? rawPayload.subarray(volBytes, volBytes + tintBytes) : null;

  return {
    header,
    volumeData,
    tintData,
  };
}
