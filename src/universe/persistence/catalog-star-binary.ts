/**
 * Typed client/shared codec mirroring `server/catalog-star-binary.mjs` (`'CSTR'` v1).
 */

import type { CatalogSpectralClass, CatalogStarPackedView } from './types';

export const CATALOG_STAR_MAGIC = 0x52545343;
export const CATALOG_STAR_VERSION = 1;
export const CATALOG_STAR_HEADER_BYTES = 16;
export const CATALOG_STAR_STRIDE_BYTES = 48;

export const SPECTRAL_CLASSES: readonly CatalogSpectralClass[] = ['M', 'K', 'G', 'F', 'A', 'B', 'O'];

const FLAG_LANDMARK = 1;
const SPECTRAL_SHIFT = 1;
const SPECTRAL_MASK = 0x07 << SPECTRAL_SHIFT;

export interface CatalogStarBinaryInput {
  readonly xM: number;
  readonly yM: number;
  readonly zM: number;
  readonly sector: number;
  readonly nodeIndex: number;
  readonly brightness: number;
  readonly size: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly isLandmark?: boolean;
  readonly spectralClass?: CatalogSpectralClass;
}

export function packCatalogNodeKey(sector: number, nodeIndex: number): number {
  return sector * 10_000_000 + nodeIndex;
}

export function spectralClassToCode(cls: CatalogSpectralClass | string = 'G'): number {
  const idx = SPECTRAL_CLASSES.indexOf(String(cls ?? 'G').toUpperCase() as CatalogSpectralClass);
  return idx >= 0 ? idx : 2;
}

export function codeToSpectralClass(code: number): CatalogSpectralClass {
  return SPECTRAL_CLASSES[code & 0x07] ?? 'G';
}

export function packStarFlags(isLandmark: boolean, spectralClass: CatalogSpectralClass | string): number {
  return (isLandmark ? FLAG_LANDMARK : 0) | ((spectralClassToCode(spectralClass) & 0x07) << SPECTRAL_SHIFT);
}

export function unpackStarIsLandmark(flags: number): boolean {
  return (flags & FLAG_LANDMARK) !== 0;
}

export function unpackStarSpectralClass(flags: number): CatalogSpectralClass {
  return codeToSpectralClass((flags & SPECTRAL_MASK) >> SPECTRAL_SHIFT);
}

function clampByte(v: number): number {
  const scaled = Math.round((Number.isFinite(v) ? v : 1) * 255);
  return scaled < 0 ? 0 : scaled > 255 ? 255 : scaled;
}

export function encodeCatalogStarsBinary(rows: readonly CatalogStarBinaryInput[]): Uint8Array {
  const count = rows.length;
  const buf = new ArrayBuffer(CATALOG_STAR_HEADER_BYTES + count * CATALOG_STAR_STRIDE_BYTES);
  const view = new DataView(buf);

  view.setUint32(0, CATALOG_STAR_MAGIC, true);
  view.setUint32(4, CATALOG_STAR_VERSION, true);
  view.setUint32(8, count, true);
  view.setUint32(12, CATALOG_STAR_STRIDE_BYTES, true);

  for (let i = 0; i < count; i += 1) {
    const row = rows[i]!;
    const off = CATALOG_STAR_HEADER_BYTES + i * CATALOG_STAR_STRIDE_BYTES;
    view.setFloat64(off + 0, row.xM, true);
    view.setFloat64(off + 8, row.yM, true);
    view.setFloat64(off + 16, row.zM, true);
    view.setInt32(off + 24, row.sector | 0, true);
    view.setInt32(off + 28, row.nodeIndex | 0, true);
    view.setFloat32(off + 32, Number.isFinite(row.brightness) ? row.brightness : 0.5, true);
    view.setFloat32(off + 36, Number.isFinite(row.size) ? row.size : 1.0, true);
    view.setUint8(off + 40, clampByte(row.r));
    view.setUint8(off + 41, clampByte(row.g));
    view.setUint8(off + 42, clampByte(row.b));
    view.setUint8(off + 43, packStarFlags(Boolean(row.isLandmark), row.spectralClass ?? 'G'));
    view.setUint32(off + 44, 0, true);
  }

  return new Uint8Array(buf);
}

export function decodeCatalogStarsBinary(
  galaxyAddress: string,
  input: ArrayBuffer | ArrayBufferView,
): CatalogStarPackedView {
  const bytes =
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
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
    galaxyAddress,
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
