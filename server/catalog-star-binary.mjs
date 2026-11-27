/**
 * Compact little-endian `'CSTR'` v1 binary codec for streaming bulk `catalog_stars` rows
 * between SQLite / PostgreSQL, HTTP endpoints, and Float64/Float32 WebGPU host buffers.
 *
 * Record layout (48 bytes per star, 8-byte aligned for direct TypedArray access):
 *   0..23  Float64 x_m, y_m, z_m   (metres, Milky-Way home-relative)
 *  24..27  Int32   sector
 *  28..31  Int32   nodeIndex
 *  32..35  Float32 brightness
 *  36..39  Float32 size
 *  40..43  Uint8   r, g, b, flags  (bit 0: isLandmark, bits 1..3: spectralCode 0..6)
 *  44..47  Uint32  reserved (0)
 */

export const CATALOG_STAR_MAGIC = 0x52545343; // 'CSTR' LE
export const CATALOG_STAR_VERSION = 1;
export const CATALOG_STAR_HEADER_BYTES = 16;
export const CATALOG_STAR_STRIDE_BYTES = 48;

export const SPECTRAL_CLASSES = ['M', 'K', 'G', 'F', 'A', 'B', 'O'];

const FLAG_LANDMARK = 1;
const SPECTRAL_SHIFT = 1;
const SPECTRAL_MASK = 0x07 << SPECTRAL_SHIFT;

export function spectralClassToCode(cls) {
  const idx = SPECTRAL_CLASSES.indexOf(String(cls ?? 'G').toUpperCase());
  return idx >= 0 ? idx : 2; // default 'G'
}

export function codeToSpectralClass(code) {
  const idx = Number(code) & 0x07;
  return SPECTRAL_CLASSES[idx] ?? 'G';
}

export function packStarFlags(isLandmark, spectralClass) {
  const lm = isLandmark ? FLAG_LANDMARK : 0;
  const spec = (spectralClassToCode(spectralClass) & 0x07) << SPECTRAL_SHIFT;
  return lm | spec;
}

export function unpackStarIsLandmark(flags) {
  return (flags & FLAG_LANDMARK) !== 0;
}

export function unpackStarSpectralClass(flags) {
  return codeToSpectralClass((flags & SPECTRAL_MASK) >> SPECTRAL_SHIFT);
}

function clampByte(v) {
  const scaled = Math.round((Number.isFinite(v) ? v : 1) * 255);
  return scaled < 0 ? 0 : scaled > 255 ? 255 : scaled;
}

/**
 * Encode an array/iterable of `catalog_stars` rows into a aligned `'CSTR'` v1 `Uint8Array`.
 */
export function encodeCatalogStarsBinary(rows) {
  const list = Array.isArray(rows) ? rows : [...rows];
  const count = list.length;
  const buf = new ArrayBuffer(CATALOG_STAR_HEADER_BYTES + count * CATALOG_STAR_STRIDE_BYTES);
  const view = new DataView(buf);

  view.setUint32(0, CATALOG_STAR_MAGIC, true);
  view.setUint32(4, CATALOG_STAR_VERSION, true);
  view.setUint32(8, count, true);
  view.setUint32(12, CATALOG_STAR_STRIDE_BYTES, true);

  for (let i = 0; i < count; i += 1) {
    const row = list[i];
    const off = CATALOG_STAR_HEADER_BYTES + i * CATALOG_STAR_STRIDE_BYTES;

    const xm = row.xM ?? row.x_m ?? 0;
    const ym = row.yM ?? row.y_m ?? 0;
    const zm = row.zM ?? row.z_m ?? 0;
    view.setFloat64(off + 0, xm, true);
    view.setFloat64(off + 8, ym, true);
    view.setFloat64(off + 16, zm, true);

    view.setInt32(off + 24, (row.sector ?? 0) | 0, true);
    view.setInt32(off + 28, (row.nodeIndex ?? row.node_index ?? 0) | 0, true);
    view.setFloat32(off + 32, Number.isFinite(row.brightness) ? row.brightness : 0.5, true);
    view.setFloat32(off + 36, Number.isFinite(row.size) ? row.size : 1.0, true);

    view.setUint8(off + 40, clampByte(row.r));
    view.setUint8(off + 41, clampByte(row.g));
    view.setUint8(off + 42, clampByte(row.b));
    const isLm = Boolean(row.isLandmark ?? row.is_landmark);
    const spec = row.spectralClass ?? row.spectral_class ?? 'G';
    view.setUint8(off + 43, packStarFlags(isLm, spec));
    view.setUint32(off + 44, 0, true);
  }

  return new Uint8Array(buf);
}

/**
 * Decode a `'CSTR'` v1 `ArrayBuffer` or `Uint8Array` into column-friendly TypedArrays.
 */
export function decodeCatalogStarsBinary(input) {
  let bytes;
  if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw new Error('decodeCatalogStarsBinary expects ArrayBuffer or TypedArray');
  }

  if (bytes.byteLength < CATALOG_STAR_HEADER_BYTES) {
    throw new Error(`Invalid CSTR buffer length: ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const count = view.getUint32(8, true);
  const stride = view.getUint32(12, true);
  if (magic !== CATALOG_STAR_MAGIC) {
    throw new Error(`Invalid CSTR magic: 0x${magic.toString(16)}`);
  }
  if (version !== CATALOG_STAR_VERSION) {
    throw new Error(`Unsupported CSTR version: ${version}`);
  }
  if (stride !== CATALOG_STAR_STRIDE_BYTES) {
    throw new Error(`Unsupported CSTR stride: ${stride}`);
  }
  const expectedBytes = CATALOG_STAR_HEADER_BYTES + count * stride;
  if (bytes.byteLength < expectedBytes) {
    throw new Error(`Truncated CSTR buffer: got ${bytes.byteLength}, expected ${expectedBytes}`);
  }

  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const z = new Float64Array(count);
  const sector = new Int32Array(count);
  const nodeIndex = new Int32Array(count);
  const brightness = new Float32Array(count);
  const size = new Float32Array(count);
  const colorRgb = new Uint8Array(count * 3);
  const flags = new Uint8Array(count);

  for (let i = 0; i < count; i += 1) {
    const off = CATALOG_STAR_HEADER_BYTES + i * stride;
    x[i] = view.getFloat64(off + 0, true);
    y[i] = view.getFloat64(off + 8, true);
    z[i] = view.getFloat64(off + 16, true);
    sector[i] = view.getInt32(off + 24, true);
    nodeIndex[i] = view.getInt32(off + 28, true);
    brightness[i] = view.getFloat32(off + 32, true);
    size[i] = view.getFloat32(off + 36, true);
    const cBase = i * 3;
    colorRgb[cBase + 0] = view.getUint8(off + 40);
    colorRgb[cBase + 1] = view.getUint8(off + 41);
    colorRgb[cBase + 2] = view.getUint8(off + 42);
    flags[i] = view.getUint8(off + 43);
  }

  return {
    count,
    x,
    y,
    z,
    sector,
    nodeIndex,
    brightness,
    size,
    colorRgb,
    flags,
  };
}
