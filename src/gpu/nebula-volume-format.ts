/**
 * Binary `.cvol` v2 / v3 physical dual-3D + nested hero atlas volumetric nebula container format.
 *
 * v2 Layout (52-byte little-endian header + optional gzip-compressed payload):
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
 * v3 Extension (140-byte little-endian header):
 *  52..55  u32  heroW (0 or 1..512)
 *  56..59  u32  heroH (0 or 1..512)
 *  60..63  u32  heroD (0 or 1..512)
 *  64..67  u32  heroCount (0..2)
 *  68..103      Hero 0 descriptor (9 × f32: centerXYZ, halfExtentXYZ, tileUMin, tileUMax, gain)
 * 104..139      Hero 1 descriptor (9 × f32: centerXYZ, halfExtentXYZ, tileUMin, tileUMax, gain)
 *  flags bit 1 (`CVOL_FLAG_HERO_ATLAS`): has nested Hero 3D Atlas payload after tint volume.
 *
 * v4 Extension (152-byte little-endian header):
 * 140..143 u32  splatCount (0..16384)
 * 144..147 u32  reserved0 (0)
 * 148..151 u32  reserved1 (0)
 *  flags bit 3 (`CVOL_FLAG_HERO_TINT`): has Hero 3D RGB+bounce tint atlas after heroData.
 *  flags bit 4 (`CVOL_FLAG_SPLATS`): has splatCount × 12 f32 volumetric filament splats after heroTintData.
 *
 * Payload:
 *   volW * volH * volD * 4 bytes (RGBA8: [dust, gas, light, rim])
 *   + (if tint flag & dims > 0) tintW * tintH * tintD * 4 bytes (RGBA8: [tintR, tintG, tintB, bounce])
 *   + (if v3/v4 & hero flag & dims > 0) heroW * heroH * heroD * 4 bytes (RGBA8: [dust, gas, light, rim])
 *   + (if v4 & hero tint flag & dims > 0) heroW * heroH * heroD * 4 bytes (RGBA8: [tintR, tintG, tintB, bounce])
 *   + (if v4 & splats flag & splatCount > 0) splatCount * 12 * 4 bytes (Float32)
 */

export const CVOL_MAGIC = 0x4c4f5643;
export const CVOL_VERSION_V2 = 2;
export const CVOL_VERSION_V3 = 3;
export const CVOL_VERSION_V4 = 4;
export const CVOL_VERSION = CVOL_VERSION_V2;
export const CVOL_HEADER_BYTES = 52;
export const CVOL_HEADER_BYTES_V3 = 140;
export const CVOL_HEADER_BYTES_V4 = 152;
export const CVOL_MAX_HEROES = 2;
export const CVOL_MAX_SPLATS = 16384;
export const CVOL_SPLAT_FLOATS = 12;
const CVOL_HERO_STRIDE_BYTES = 36;

export const CVOL_FLAG_TINT_VOLUME = 1;
export const CVOL_FLAG_HERO_ATLAS = 2;
export const CVOL_FLAG_GZIP_PAYLOAD = 4;
export const CVOL_FLAG_HERO_TINT = 8;
export const CVOL_FLAG_SPLATS = 16;

export interface NebulaHeroDescriptor {
  readonly centerX: number;
  readonly centerY: number;
  readonly centerZ: number;
  readonly halfExtentX: number;
  readonly halfExtentY: number;
  readonly halfExtentZ: number;
  readonly tileUMin: number;
  readonly tileUMax: number;
  readonly gain: number;
}

export interface NebulaVolumeHeader {
  readonly version?: 2 | 3 | 4;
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
  readonly heroW?: number;
  readonly heroH?: number;
  readonly heroD?: number;
  readonly heroes?: readonly NebulaHeroDescriptor[];
  readonly splatCount?: number;
}

export interface DecodedNebulaVolume {
  readonly header: NebulaVolumeHeader;
  readonly volumeData: Uint8Array;
  readonly tintData: Uint8Array | null;
  readonly heroData: Uint8Array | null;
  readonly heroTintData: Uint8Array | null;
  readonly splatData: Float32Array | null;
}

function clamp01(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Clamp local normalized hero coordinates `(u, v, w)` strictly inside `[0.5 / tileSize, 1 - 0.5 / tileSize]`
 * before mapping `u` into `[tileUMin, tileUMax]` so hardware trilinear filtering never bleeds across tiles.
 */
export function clampHeroTileUvw(
  u: number,
  v: number,
  w: number,
  tileUMin: number,
  tileUMax: number,
  tileSize: number,
): readonly [number, number, number] {
  const halfTexel = 0.5 / Math.max(1, tileSize);
  const lo = Math.min(halfTexel, 0.5);
  const hi = 1 - lo;
  const lu = clamp01(u, lo, hi);
  const lv = clamp01(v, lo, hi);
  const lw = clamp01(w, lo, hi);
  return [tileUMin + (tileUMax - tileUMin) * lu, lv, lw];
}

function validateHeroDescriptor(hero: NebulaHeroDescriptor, idx: number): void {
  const vals = [
    hero.centerX,
    hero.centerY,
    hero.centerZ,
    hero.halfExtentX,
    hero.halfExtentY,
    hero.halfExtentZ,
    hero.tileUMin,
    hero.tileUMax,
    hero.gain,
  ];
  if (!vals.every(Number.isFinite)) {
    throw new Error(`Invalid .cvol hero[${idx}]: non-finite field.`);
  }
  if (hero.halfExtentX <= 0 || hero.halfExtentY <= 0 || hero.halfExtentZ <= 0 || hero.gain <= 0) {
    throw new Error(`Invalid .cvol hero[${idx}] bounds or gain.`);
  }
  if (hero.tileUMin < 0 || hero.tileUMax > 1 || hero.tileUMin >= hero.tileUMax) {
    throw new Error(
      `Invalid .cvol hero[${idx}] tile U range: [${hero.tileUMin}, ${hero.tileUMax}]`,
    );
  }
}

function writeCvolHeader(
  view: DataView,
  header: NebulaVolumeHeader,
  flags: number,
  version: 2 | 3 | 4,
): void {
  view.setUint32(0, CVOL_MAGIC, true);
  view.setUint32(4, version, true);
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

  if (version === CVOL_VERSION_V3 || version === CVOL_VERSION_V4) {
    const heroes = header.heroes ?? [];
    const hasHeroAtlas = (flags & CVOL_FLAG_HERO_ATLAS) !== 0;
    view.setUint32(52, (hasHeroAtlas ? (header.heroW ?? 0) : 0) >>> 0, true);
    view.setUint32(56, (hasHeroAtlas ? (header.heroH ?? 0) : 0) >>> 0, true);
    view.setUint32(60, (hasHeroAtlas ? (header.heroD ?? 0) : 0) >>> 0, true);
    view.setUint32(64, (hasHeroAtlas ? heroes.length : 0) >>> 0, true);
    for (let i = 0; i < CVOL_MAX_HEROES; i += 1) {
      const base = 68 + i * CVOL_HERO_STRIDE_BYTES;
      const h = hasHeroAtlas ? heroes[i] : undefined;
      if (h) {
        view.setFloat32(base, h.centerX, true);
        view.setFloat32(base + 4, h.centerY, true);
        view.setFloat32(base + 8, h.centerZ, true);
        view.setFloat32(base + 12, h.halfExtentX, true);
        view.setFloat32(base + 16, h.halfExtentY, true);
        view.setFloat32(base + 20, h.halfExtentZ, true);
        view.setFloat32(base + 24, h.tileUMin, true);
        view.setFloat32(base + 28, h.tileUMax, true);
        view.setFloat32(base + 32, h.gain, true);
      } else {
        for (let b = 0; b < CVOL_HERO_STRIDE_BYTES; b += 4) {
          view.setFloat32(base + b, 0, true);
        }
      }
    }
    if (version === CVOL_VERSION_V4) {
      const hasSplats = (flags & CVOL_FLAG_SPLATS) !== 0;
      view.setUint32(140, (hasSplats ? (header.splatCount ?? 0) : 0) >>> 0, true);
      view.setUint32(144, 0, true);
      view.setUint32(148, 0, true);
    }
  }
}

/**
 * Validate and parse the 52-byte `.cvol` v2, 140-byte `.cvol` v3, or 152-byte `.cvol` v4 header.
 */
export function parseCvolHeader(buffer: ArrayBuffer): NebulaVolumeHeader {
  if (buffer.byteLength < CVOL_HEADER_BYTES) {
    throw new Error(`Invalid .cvol buffer: ${buffer.byteLength} bytes < ${CVOL_HEADER_BYTES}`);
  }
  const view = new DataView(buffer, 0, Math.min(buffer.byteLength, CVOL_HEADER_BYTES_V4));
  const magic = view.getUint32(0, true);
  if (magic !== CVOL_MAGIC) {
    throw new Error(`Invalid .cvol magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint32(4, true);
  if (version !== CVOL_VERSION_V2 && version !== CVOL_VERSION_V3 && version !== CVOL_VERSION_V4) {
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

  const hasHeroFlag = (flags & CVOL_FLAG_HERO_ATLAS) !== 0;
  const hasHeroTintFlag = (flags & CVOL_FLAG_HERO_TINT) !== 0;
  const hasSplatsFlag = (flags & CVOL_FLAG_SPLATS) !== 0;
  if (version === CVOL_VERSION_V2) {
    if (hasHeroFlag || hasHeroTintFlag || hasSplatsFlag) {
      throw new Error('Invalid .cvol v2 flags: v3/v4 flags are invalid in v2.');
    }
    return {
      version: CVOL_VERSION_V2,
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
      heroW: 0,
      heroH: 0,
      heroD: 0,
      heroes: [],
      splatCount: 0,
    };
  }

  const minHeaderBytes = version === CVOL_VERSION_V4 ? CVOL_HEADER_BYTES_V4 : CVOL_HEADER_BYTES_V3;
  if (buffer.byteLength < minHeaderBytes) {
    throw new Error(
      `Invalid .cvol v${version} buffer: ${buffer.byteLength} bytes < ${minHeaderBytes}`,
    );
  }
  if (version === CVOL_VERSION_V3 && (hasHeroTintFlag || hasSplatsFlag)) {
    throw new Error('Invalid .cvol v3 flags: hero tint / splat flags require v4.');
  }

  const heroW = view.getUint32(52, true);
  const heroH = view.getUint32(56, true);
  const heroD = view.getUint32(60, true);
  const heroCount = view.getUint32(64, true);
  const heroes: NebulaHeroDescriptor[] = [];

  if (hasHeroFlag) {
    if (heroCount === 0 || heroCount > CVOL_MAX_HEROES) {
      throw new Error(`Invalid .cvol v${version} hero count: ${heroCount}`);
    }
    if (heroW === 0 || heroH === 0 || heroD === 0 || heroW > 512 || heroH > 512 || heroD > 512) {
      throw new Error(`Invalid .cvol v${version} hero atlas dimensions: ${heroW}x${heroH}x${heroD}`);
    }
    for (let i = 0; i < heroCount; i += 1) {
      const base = 68 + i * CVOL_HERO_STRIDE_BYTES;
      const hero: NebulaHeroDescriptor = {
        centerX: view.getFloat32(base, true),
        centerY: view.getFloat32(base + 4, true),
        centerZ: view.getFloat32(base + 8, true),
        halfExtentX: view.getFloat32(base + 12, true),
        halfExtentY: view.getFloat32(base + 16, true),
        halfExtentZ: view.getFloat32(base + 20, true),
        tileUMin: view.getFloat32(base + 24, true),
        tileUMax: view.getFloat32(base + 28, true),
        gain: view.getFloat32(base + 32, true),
      };
      validateHeroDescriptor(hero, i);
      heroes.push(hero);
    }
  } else if (heroW !== 0 || heroH !== 0 || heroD !== 0 || heroCount !== 0) {
    throw new Error(
      `Unexpected non-zero .cvol v${version} hero metadata without hero flag: ${heroW}x${heroH}x${heroD} (${heroCount})`,
    );
  }
  if (hasHeroTintFlag && !hasHeroFlag) {
    throw new Error('Invalid .cvol v4 flags: hero tint requires hero atlas.');
  }

  let splatCount = 0;
  if (version === CVOL_VERSION_V4) {
    splatCount = view.getUint32(140, true);
    if (hasSplatsFlag && (splatCount === 0 || splatCount > CVOL_MAX_SPLATS)) {
      throw new Error(`Invalid .cvol v4 splat count: ${splatCount}`);
    }
    if (!hasSplatsFlag && splatCount !== 0) {
      throw new Error(`Unexpected non-zero .cvol v4 splat count without splat flag: ${splatCount}`);
    }
  }

  return {
    version: version as 3 | 4,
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
    heroW,
    heroH,
    heroD,
    heroes,
    splatCount,
  };
}

function resolveVersionAndFlags(
  header: NebulaVolumeHeader,
  gzipCompressed: boolean,
): { readonly version: 2 | 3 | 4; readonly flags: number; readonly headerBytes: number } {
  const heroes = header.heroes ?? [];
  const hasHeroDims = (header.heroW ?? 0) > 0 && (header.heroH ?? 0) > 0 && (header.heroD ?? 0) > 0;
  const hasSplats = (header.splatCount ?? 0) > 0;
  const hasHeroTint = Boolean(header.flags & CVOL_FLAG_HERO_TINT);
  const isV4 = header.version === CVOL_VERSION_V4 || hasSplats || hasHeroTint;
  const isV3 = !isV4 && (header.version === CVOL_VERSION_V3 || heroes.length > 0 || hasHeroDims);
  const hasTint = header.tintW > 0 && header.tintH > 0 && header.tintD > 0;
  const hasHero = (isV3 || isV4) && hasHeroDims && heroes.length > 0;

  if (hasHero) {
    if (heroes.length > CVOL_MAX_HEROES) {
      throw new Error(`Too many .cvol heroes: ${heroes.length} > ${CVOL_MAX_HEROES}`);
    }
    for (let i = 0; i < heroes.length; i += 1) {
      validateHeroDescriptor(heroes[i]!, i);
    }
  }
  if (hasSplats && (header.splatCount ?? 0) > CVOL_MAX_SPLATS) {
    throw new Error(`Too many .cvol splats: ${header.splatCount} > ${CVOL_MAX_SPLATS}`);
  }

  let flags =
    header.flags &
    ~(
      CVOL_FLAG_GZIP_PAYLOAD |
      CVOL_FLAG_TINT_VOLUME |
      CVOL_FLAG_HERO_ATLAS |
      CVOL_FLAG_HERO_TINT |
      CVOL_FLAG_SPLATS
    );
  if (hasTint) flags |= CVOL_FLAG_TINT_VOLUME;
  if (hasHero) flags |= CVOL_FLAG_HERO_ATLAS;
  if (isV4 && hasHero && hasHeroTint) flags |= CVOL_FLAG_HERO_TINT;
  if (isV4 && hasSplats) flags |= CVOL_FLAG_SPLATS;
  if (gzipCompressed) flags |= CVOL_FLAG_GZIP_PAYLOAD;

  const version: 2 | 3 | 4 = isV4 ? CVOL_VERSION_V4 : isV3 ? CVOL_VERSION_V3 : CVOL_VERSION_V2;
  const headerBytes =
    version === CVOL_VERSION_V4
      ? CVOL_HEADER_BYTES_V4
      : version === CVOL_VERSION_V3
        ? CVOL_HEADER_BYTES_V3
        : CVOL_HEADER_BYTES;
  return { version, flags, headerBytes };
}

/**
 * Wrap raw or compressed payload bytes with a 52-byte `.cvol` v2 or 140-byte `.cvol` v3 header.
 */
export function packCvolWithPayload(
  header: NebulaVolumeHeader,
  payloadBytes: Uint8Array,
  gzipCompressed: boolean,
): Uint8Array {
  const { version, flags, headerBytes } = resolveVersionAndFlags(header, gzipCompressed);
  const out = new Uint8Array(headerBytes + payloadBytes.byteLength);
  writeCvolHeader(
    new DataView(out.buffer, out.byteOffset, headerBytes),
    header,
    flags,
    version,
  );
  out.set(payloadBytes, headerBytes);
  return out;
}

/**
 * Encode an uncompressed `.cvol` v2 or v3 container from primary 3D volume, optional 3D tint RGBA8
 * data, and optional nested Hero 3D Atlas RGBA8 data.
 */
export function encodeCvolUncompressed(
  header: NebulaVolumeHeader,
  volumeData: Uint8Array,
  tintData: Uint8Array | null = null,
  heroData: Uint8Array | null = null,
  heroTintData: Uint8Array | null = null,
  splatData: Float32Array | null = null,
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

  const heroes = header.heroes ?? [];
  const hasHero = heroData !== null;
  if (hasHero) {
    if (
      (header.heroW ?? 0) <= 0 ||
      (header.heroH ?? 0) <= 0 ||
      (header.heroD ?? 0) <= 0 ||
      heroes.length === 0 ||
      heroes.length > CVOL_MAX_HEROES
    ) {
      throw new Error(
        `Invalid .cvol hero atlas metadata for non-null heroData: ${header.heroW ?? 0}x${header.heroH ?? 0}x${header.heroD ?? 0} (${heroes.length} heroes)`,
      );
    }
  }
  const expectedHeroBytes = hasHero
    ? (header.heroW ?? 0) * (header.heroH ?? 0) * (header.heroD ?? 0) * 4
    : 0;
  if (hasHero && heroData!.byteLength !== expectedHeroBytes) {
    throw new Error(
      `Hero atlas byte length mismatch: expected ${expectedHeroBytes}, got ${heroData!.byteLength}`,
    );
  }
  const hasHeroTint = Boolean(hasHero && heroTintData);
  if (hasHeroTint && heroTintData!.byteLength !== expectedHeroBytes) {
    throw new Error(
      `Hero tint atlas byte length mismatch: expected ${expectedHeroBytes}, got ${heroTintData!.byteLength}`,
    );
  }

  const splatCount = splatData ? Math.floor(splatData.length / CVOL_SPLAT_FLOATS) : 0;
  const hasSplats = Boolean(splatData && splatCount > 0);
  if (splatData && splatData.length % CVOL_SPLAT_FLOATS !== 0) {
    throw new Error(`Splat float length must be a multiple of ${CVOL_SPLAT_FLOATS}`);
  }
  const splatBytes = hasSplats ? splatCount * CVOL_SPLAT_FLOATS * 4 : 0;

  const payload = new Uint8Array(
    expectedVolBytes + expectedTintBytes + expectedHeroBytes + (hasHeroTint ? expectedHeroBytes : 0) + splatBytes,
  );
  let cursor = 0;
  payload.set(volumeData, cursor);
  cursor += expectedVolBytes;
  if (hasTint && tintData) {
    payload.set(tintData, cursor);
    cursor += expectedTintBytes;
  }
  if (hasHero && heroData) {
    payload.set(heroData, cursor);
    cursor += expectedHeroBytes;
  }
  if (hasHeroTint && heroTintData) {
    payload.set(heroTintData, cursor);
    cursor += expectedHeroBytes;
  }
  if (hasSplats && splatData) {
    const splatBytesView = new Uint8Array(splatData.buffer, splatData.byteOffset, splatBytes);
    payload.set(splatBytesView, cursor);
  }

  let nextFlags = header.flags;
  if (hasHeroTint) nextFlags |= CVOL_FLAG_HERO_TINT;
  if (hasSplats) nextFlags |= CVOL_FLAG_SPLATS;
  const isV4 = header.version === CVOL_VERSION_V4 || hasHeroTint || hasSplats;

  return packCvolWithPayload(
    {
      ...header,
      flags: nextFlags,
      version: isV4
        ? CVOL_VERSION_V4
        : header.version === CVOL_VERSION_V3 || hasHero
          ? CVOL_VERSION_V3
          : CVOL_VERSION_V2,
      tintW: hasTint ? header.tintW : 0,
      tintH: hasTint ? header.tintH : 0,
      tintD: hasTint ? header.tintD : 0,
      heroW: hasHero ? header.heroW : 0,
      heroH: hasHero ? header.heroH : 0,
      heroD: hasHero ? header.heroD : 0,
      heroes: hasHero ? heroes : [],
      splatCount: hasSplats ? splatCount : 0,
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
 * Parse and decode a `.cvol` v2, v3, or v4 buffer (uncompressed or gzip payload).
 */
export async function decodeCvol(buffer: ArrayBuffer): Promise<DecodedNebulaVolume> {
  const header = parseCvolHeader(buffer);
  const headerBytes =
    header.version === CVOL_VERSION_V4
      ? CVOL_HEADER_BYTES_V4
      : header.version === CVOL_VERSION_V3
        ? CVOL_HEADER_BYTES_V3
        : CVOL_HEADER_BYTES;
  const compressedSlice = new Uint8Array(buffer, headerBytes);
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
  const hasHero =
    (header.version === CVOL_VERSION_V3 || header.version === CVOL_VERSION_V4) &&
    (header.flags & CVOL_FLAG_HERO_ATLAS) !== 0 &&
    (header.heroW ?? 0) > 0 &&
    (header.heroH ?? 0) > 0 &&
    (header.heroD ?? 0) > 0 &&
    (header.heroes?.length ?? 0) > 0;
  const heroBytes = hasHero
    ? (header.heroW ?? 0) * (header.heroH ?? 0) * (header.heroD ?? 0) * 4
    : 0;
  const hasHeroTint =
    header.version === CVOL_VERSION_V4 &&
    hasHero &&
    (header.flags & CVOL_FLAG_HERO_TINT) !== 0;
  const heroTintBytes = hasHeroTint ? heroBytes : 0;
  const hasSplats =
    header.version === CVOL_VERSION_V4 &&
    (header.flags & CVOL_FLAG_SPLATS) !== 0 &&
    (header.splatCount ?? 0) > 0;
  const splatBytes = hasSplats ? (header.splatCount ?? 0) * CVOL_SPLAT_FLOATS * 4 : 0;
  const expectedTotal = volBytes + tintBytes + heroBytes + heroTintBytes + splatBytes;

  if (rawPayload.byteLength !== expectedTotal) {
    throw new Error(
      `Corrupt .cvol payload size: expected ${expectedTotal} bytes, got ${rawPayload.byteLength}`,
    );
  }

  let cursor = 0;
  const volumeData = rawPayload.subarray(cursor, cursor + volBytes);
  cursor += volBytes;
  const tintData = hasTint ? rawPayload.subarray(cursor, cursor + tintBytes) : null;
  cursor += tintBytes;
  const heroData = hasHero ? rawPayload.subarray(cursor, cursor + heroBytes) : null;
  cursor += heroBytes;
  const heroTintData = hasHeroTint ? rawPayload.subarray(cursor, cursor + heroTintBytes) : null;
  cursor += heroTintBytes;

  let splatData: Float32Array | null = null;
  if (hasSplats) {
    const floatCount = (header.splatCount ?? 0) * CVOL_SPLAT_FLOATS;
    if ((rawPayload.byteOffset + cursor) % 4 === 0) {
      splatData = new Float32Array(rawPayload.buffer, rawPayload.byteOffset + cursor, floatCount);
    } else {
      const aligned = rawPayload.slice(cursor, cursor + splatBytes);
      splatData = new Float32Array(aligned.buffer);
    }
  }

  return {
    header,
    volumeData,
    tintData,
    heroData,
    heroTintData,
    splatData,
  };
}
