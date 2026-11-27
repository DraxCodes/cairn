/**
 * Pure astronomical coordinate transforms, physical photometry conversions, CSV parsers
 * (HYG v3/v4, Gaia DR3, OpenNGC), spatial/ID deduplication, and local catalog converters
 * for one-time DB ingestion.
 *
 * Zero network calls, zero DB mutations, and exact parity with `src/universe/catalog/coords.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;
export const AU_M = 1.495978707e11;
export const LY_M = 9.4607304725808e15;
export const PC_M = 3.085677581491367e16;
export const MPC_M = 1e6 * PC_M;
export const PARSEC_LY = PC_M / LY_M; // ~3.261563777 ly

export const GALAXY_RADIUS_MAX_M = 9e20;
export const DEFAULT_MILKY_WAY_RADIUS_M = 5.0e20;
export const DEFAULT_MILKY_WAY_ORIENTATION = Object.freeze({
  tiltRad: (-30 * Math.PI) / 180,
  yawRad: 0.35,
  rollRad: 0,
});
export const CATALOG_LOCAL_CELL_SIZE_M = 4 * MPC_M;
export const CATALOG_NODE_INDEX_MIN = 100_000;
export const CATALOG_NODE_INDEX_MAX = 499_999;
export const CATALOG_INTERGALACTIC_SLOT_MIN = 1_000;
export const CATALOG_INTERGALACTIC_SLOT_MAX = 99_999;

// IAU 1958 / J2000 North Galactic Pole & North Celestial Pole galactic longitude.
const ALPHA_NGP_RAD = 192.85948 * DEG_TO_RAD;
const DELTA_NGP_RAD = 27.12825 * DEG_TO_RAD;
const L_NCP_RAD = 122.93192 * DEG_TO_RAD;

export function equatorialToGalactic(raDeg, decDeg) {
  const ra = raDeg * DEG_TO_RAD;
  const dec = decDeg * DEG_TO_RAD;
  const dRa = ra - ALPHA_NGP_RAD;

  const sinB =
    Math.sin(dec) * Math.sin(DELTA_NGP_RAD) +
    Math.cos(dec) * Math.cos(DELTA_NGP_RAD) * Math.cos(dRa);
  const bRad = Math.asin(Math.max(-1, Math.min(1, sinB)));

  const y = Math.cos(dec) * Math.sin(dRa);
  const x =
    Math.sin(dec) * Math.cos(DELTA_NGP_RAD) -
    Math.cos(dec) * Math.sin(DELTA_NGP_RAD) * Math.cos(dRa);
  const lRad = L_NCP_RAD - Math.atan2(y, x);
  const lDeg = (((lRad * RAD_TO_DEG) % 360) + 360) % 360;
  return { lDeg, bDeg: bRad * RAD_TO_DEG };
}

export function rotateGalaxyPoint(p, orientation = DEFAULT_MILKY_WAY_ORIENTATION) {
  const cy = Math.cos(orientation.yawRad);
  const sy = Math.sin(orientation.yawRad);
  const x1 = p.x * cy + p.z * sy;
  const y1 = p.y;
  const z1 = -p.x * sy + p.z * cy;

  const cz = Math.cos(orientation.rollRad);
  const sz = Math.sin(orientation.rollRad);
  const x2 = x1 * cz - y1 * sz;
  const y2 = x1 * sz + y1 * cz;
  const z2 = z1;

  const cx = Math.cos(orientation.tiltRad);
  const sx = Math.sin(orientation.tiltRad);
  return {
    x: x2,
    y: y2 * cx - z2 * sx,
    z: y2 * sx + z2 * cx,
  };
}

export function rotateWorldToDiscLocal(p, orientation = DEFAULT_MILKY_WAY_ORIENTATION) {
  const cx = Math.cos(-orientation.tiltRad);
  const sx = Math.sin(-orientation.tiltRad);
  const x1 = p.x;
  const y1 = p.y * cx - p.z * sx;
  const z1 = p.y * sx + p.z * cx;

  const cz = Math.cos(-orientation.rollRad);
  const sz = Math.sin(-orientation.rollRad);
  const x2 = x1 * cz - y1 * sz;
  const y2 = x1 * sz + y1 * cz;
  const z2 = z1;

  const cy = Math.cos(-orientation.yawRad);
  const sy = Math.sin(-orientation.yawRad);
  return {
    x: x2 * cy + z2 * sy,
    y: y2,
    z: -x2 * sy + z2 * cy,
  };
}

export function galacticToDiscLocalM(lDeg, bDeg, distanceM) {
  const l = lDeg * DEG_TO_RAD;
  const b = bDeg * DEG_TO_RAD;
  const cosB = Math.cos(b);
  return {
    x: -distanceM * cosB * Math.cos(l),
    y: distanceM * Math.sin(b),
    z: distanceM * cosB * Math.sin(l),
  };
}

export function astroCoordDistanceM(coord) {
  if ('offsetM' in coord) {
    return Math.hypot(coord.offsetM.x, coord.offsetM.y, coord.offsetM.z);
  }
  const src = 'galactic' in coord ? coord.galactic : coord.equatorial;
  if (typeof src.distanceMpc === 'number' && Number.isFinite(src.distanceMpc)) {
    return src.distanceMpc * MPC_M;
  }
  if (typeof src.distanceLy === 'number' && Number.isFinite(src.distanceLy)) {
    return src.distanceLy * LY_M;
  }
  return 0;
}

export function astroCoordToMilkyWayOffsetM(
  coord,
  orientation = DEFAULT_MILKY_WAY_ORIENTATION,
) {
  if ('offsetM' in coord) return coord.offsetM;
  const distanceM = astroCoordDistanceM(coord);
  const gal =
    'galactic' in coord
      ? coord.galactic
      : equatorialToGalactic(coord.equatorial.raDeg, coord.equatorial.decDeg);
  const local = galacticToDiscLocalM(gal.lDeg, gal.bDeg, distanceM);
  return rotateGalaxyPoint(local, orientation);
}

export function sectorCountForSize(sizeFraction) {
  if (!Number.isFinite(sizeFraction)) return 1;
  const s = Math.min(1, Math.max(0, sizeFraction));
  if (s < 0.15) return 1;
  if (s < 0.35) return 2;
  if (s < 0.6) return 3;
  if (s < 0.85) return 4;
  if (s < 0.95) return 5;
  return 6;
}

export function sectorIndexForAngle(angleRad, count, phaseRad = 0) {
  if (!Number.isFinite(angleRad) || !Number.isFinite(phaseRad)) return 0;
  const n = Math.floor(count);
  if (!Number.isFinite(n) || n <= 1) return 0;
  const TAU = Math.PI * 2;
  const offset = (((angleRad - phaseRad) % TAU) + TAU) % TAU;
  const index = Math.floor((offset / TAU) * n);
  return index >= n ? n - 1 : index;
}

export function computeMilkyWaySector(
  offsetM,
  radiusM = DEFAULT_MILKY_WAY_RADIUS_M,
  orientation = DEFAULT_MILKY_WAY_ORIENTATION,
) {
  const sectorCount = sectorCountForSize(Math.min(1, radiusM / GALAXY_RADIUS_MAX_M));
  const discLocal = rotateWorldToDiscLocal(offsetM, orientation);
  const azimuth = Math.atan2(discLocal.z, discLocal.x + 0.55 * radiusM);
  return sectorIndexForAngle(azimuth, sectorCount, 0);
}

/** Empirical Gaia DR3 BP-RP colour to effective temperature (K) + Planck-like RGB tint. */
export function bpRpToTempK(bpRp) {
  if (!Number.isFinite(bpRp)) return 5778;
  const c = Math.max(-0.5, Math.min(4.2, bpRp));
  // Piecewise polynomial fit calibrated to Pecaut & Mamajek main-sequence Teff vs BP-RP.
  const theta = 0.44 + 0.38 * c + 0.03 * c * c;
  return Math.max(2400, Math.min(38000, Math.round(5040 / Math.max(0.13, theta))));
}

export function tempKToSpectralAndRgb(tempK) {
  const t = Number.isFinite(tempK) ? tempK : 5778;
  if (t >= 30_000) return { spectralClass: 'O', color: [0.68, 0.84, 1.0] };
  if (t >= 10_000) return { spectralClass: 'B', color: [0.76, 0.88, 1.0] };
  if (t >= 7_500) return { spectralClass: 'A', color: [0.90, 0.94, 1.0] };
  if (t >= 6_000) return { spectralClass: 'F', color: [0.98, 0.96, 0.92] };
  if (t >= 5_200) return { spectralClass: 'G', color: [1.0, 0.92, 0.78] };
  if (t >= 3_700) return { spectralClass: 'K', color: [1.0, 0.78, 0.56] };
  return { spectralClass: 'M', color: [1.0, 0.62, 0.42] };
}

const SPECTRAL_DEFAULT_TEMP_K = Object.freeze({
  O: 32000,
  B: 14000,
  A: 8500,
  F: 6500,
  G: 5778,
  K: 4400,
  M: 3200,
});

/** Convert B-V color index (HYG `ci`) to effective temperature (K) via Ballesteros formula. */
export function bvToTempK(bv, spectralType = '') {
  if (Number.isFinite(bv)) {
    const c = Math.max(-0.4, Math.min(2.5, bv));
    const temp = 4600 * (1 / (0.92 * c + 1.7) + 1 / (0.92 * c + 0.62));
    return Math.max(2400, Math.min(38000, Math.round(temp)));
  }
  const lead = String(spectralType ?? '').trim().toUpperCase().charAt(0);
  return SPECTRAL_DEFAULT_TEMP_K[lead] ?? 5778;
}

/** Normalize catalog identifiers so `NGC 0224`, `ngc224`, `M 042`, `M42` match reliably. */
export function normalizeCatalogId(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return '';
  const compact = s.replace(/[\s_]+/g, '');
  return compact.replace(/^([A-Z-]+?)0+(\d)/, '$1$2');
}

function extractRecordIdentifiers(rec) {
  const out = [];
  if (rec?.sourceId) out.push(rec.sourceId);
  if (rec?.name) {
    out.push(rec.name);
    for (const m of String(rec.name).matchAll(/\(([^)]+)\)/g)) {
      for (const part of String(m[1] ?? '').split(/[/,;]/)) {
        out.push(part.trim());
      }
    }
  }
  if (Array.isArray(rec?.meta?.catalogIds)) {
    for (const cid of rec.meta.catalogIds) out.push(cid);
  }
  return out.map(normalizeCatalogId).filter(Boolean);
}

/** Collect normalized identifiers across existing DB/seed entities and stars for O(1) deduplication. */
export function collectNormalizedCatalogIds(records) {
  const set = new Set();
  const list = Array.isArray(records)
    ? records
    : [...(records?.entities ?? []), ...(records?.catalogStars ?? [])];
  for (const rec of list) {
    for (const id of extractRecordIdentifiers(rec)) {
      set.add(id);
    }
  }
  return set;
}

const SPATIAL_GRID_RES = 256;

function spatialBucketKey(ix, iy, iz) {
  return ((ix + 512) * 1_048_576) + ((iy + 512) * 1024) + (iz + 512);
}

/**
 * Spatial unit-sphere grid index over 3D `offsetM` vectors so HYG, Gaia, and `local-seed`
 * can be deduplicated identically regardless of equatorial vs galactic input frame.
 */
export function buildStarSpatialIndex(stars = []) {
  const buckets = new Map();
  const index = {
    buckets,
    add(star) {
      const o = star?.offsetM;
      if (!o) return;
      const distM = Math.hypot(o.x, o.y, o.z);
      if (!Number.isFinite(distM) || distM <= 0) return;
      const ux = o.x / distM;
      const uy = o.y / distM;
      const uz = o.z / distM;
      const distLy = Number.isFinite(star.distLy) ? star.distLy : distM / LY_M;
      const ix = Math.floor(ux * SPATIAL_GRID_RES);
      const iy = Math.floor(uy * SPATIAL_GRID_RES);
      const iz = Math.floor(uz * SPATIAL_GRID_RES);
      const key = spatialBucketKey(ix, iy, iz);
      let arr = buckets.get(key);
      if (!arr) {
        arr = [];
        buckets.set(key, arr);
      }
      arr.push({ ux, uy, uz, xM: o.x, yM: o.y, zM: o.z, distLy });
    },
  };
  for (const star of stars) index.add(star);
  return index;
}

export function isDuplicateStar(index, offsetM, distLy, options = {}) {
  if (!index?.buckets || index.buckets.size === 0 || !offsetM) return false;
  const distM = Math.hypot(offsetM.x, offsetM.y, offsetM.z);
  if (!Number.isFinite(distM) || distM <= 0) return false;

  const maxAngleDeg = options.maxAngleDeg ?? 0.08;
  const maxDistRel = options.maxDistRel ?? 0.35;
  const minNearLy = options.minNearLy ?? 0.35;
  const cosMin = Math.cos(maxAngleDeg * DEG_TO_RAD);

  const ux = offsetM.x / distM;
  const uy = offsetM.y / distM;
  const uz = offsetM.z / distM;
  const ix = Math.floor(ux * SPATIAL_GRID_RES);
  const iy = Math.floor(uy * SPATIAL_GRID_RES);
  const iz = Math.floor(uz * SPATIAL_GRID_RES);

  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const arr = index.buckets.get(spatialBucketKey(ix + dx, iy + dy, iz + dz));
        if (!arr) continue;
        for (let k = 0; k < arr.length; k += 1) {
          const e = arr[k];
          if (distLy < 50 && e.distLy < 50) {
            const sepLy = Math.hypot(offsetM.x - e.xM, offsetM.y - e.yM, offsetM.z - e.zM) / LY_M;
            if (sepLy <= minNearLy) return true;
          }
          const dot = ux * e.ux + uy * e.uy + uz * e.uz;
          if (dot < cosMin) continue;
          const maxD = Math.max(distLy, e.distLy, 1e-6);
          const relDiff = Math.abs(distLy - e.distLy) / maxD;
          if (relDiff <= maxDistRel || Math.abs(distLy - e.distLy) <= minNearLy) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export function absMagToBrightnessAndSize(absMag, distLy) {
  const m = Number.isFinite(absMag) ? absMag : 4.8;
  // Bright giants / O/B stars (absMag ~ -5..0) approach 0.95..1.0; faint red dwarfs (~11+) stay ~0.22..0.4
  const bright = Math.max(0.18, Math.min(1.0, (9.5 - m) / 11.5));
  const nearBoost = Number.isFinite(distLy) && distLy < 120 ? 0.12 * (1 - distLy / 120) : 0;
  const brightness = Math.min(1.0, bright + nearBoost);
  const size = Math.max(0.65, Math.min(1.65, 0.68 + brightness * 0.85));
  return { brightness, size };
}

export function parseCsvRecords(csvText, preferredDelimiter = null) {
  const lines = String(csvText ?? '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length === 0) return [];
  const headerLine = lines[0];
  const delimiter =
    preferredDelimiter ??
    ((headerLine.match(/;/g)?.length ?? 0) > (headerLine.match(/,/g)?.length ?? 0) ? ';' : ',');

  const splitLine = (line) => {
    const fields = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        fields.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    fields.push(cur.trim());
    return fields;
  };

  const headers = splitLine(headerLine).map((h) => h.replace(/^\uFEFF/, '').trim());
  const rows = [];
  for (let r = 1; r < lines.length; r += 1) {
    const vals = splitLine(lines[r]);
    if (vals.length === 0) continue;
    const obj = {};
    for (let c = 0; c < headers.length; c += 1) {
      obj[headers[c]] = vals[c] ?? '';
    }
    rows.push(obj);
  }
  return rows;
}

function resolveHeaderColumnMap(sampleRow, aliasSpec) {
  const keys = sampleRow ? Object.keys(sampleRow) : [];
  const lowerToActual = new Map(keys.map((k) => [k.toLowerCase(), k]));
  const resolved = {};
  for (const [slot, aliases] of Object.entries(aliasSpec)) {
    resolved[slot] = null;
    for (const alias of aliases) {
      const hit = lowerToActual.get(alias.toLowerCase());
      if (hit !== undefined) {
        resolved[slot] = hit;
        break;
      }
    }
  }
  return resolved;
}

function numCol(row, colName) {
  if (!colName) return NaN;
  const raw = row[colName];
  if (raw === undefined || raw === null || raw === '') return NaN;
  return Number(raw);
}

function strCol(row, colName) {
  if (!colName) return '';
  const raw = row[colName];
  return raw === undefined || raw === null ? '' : String(raw).trim();
}

function buildCatalogStarRecord({
  raDeg,
  decDeg,
  distLy,
  distPc,
  appMag,
  absMagRaw,
  tempK,
  nodeIndex,
  galaxyAddress,
  regionId,
  packId,
  source,
  sourceId,
  name,
  cellSizeLy,
  landmarkMagCut,
  meta,
}) {
  const absMag = Number.isFinite(absMagRaw)
    ? absMagRaw
    : appMag !== null
      ? appMag - 5 * (Math.log10(Math.max(1e-3, distPc)) - 1)
      : 4.8;
  const { spectralClass, color } = tempKToSpectralAndRgb(tempK);
  const { brightness, size } = absMagToBrightnessAndSize(absMag, distLy);
  const { lDeg, bDeg } = equatorialToGalactic(raDeg, decDeg);
  const offsetM = astroCoordToMilkyWayOffsetM({
    galactic: { lDeg, bDeg, distanceLy: distLy },
  });
  const sector = computeMilkyWaySector(offsetM, DEFAULT_MILKY_WAY_RADIUS_M);
  const address = `${galaxyAddress}.${sector}.${nodeIndex}`;
  const isLandmark = Boolean(name) || (appMag !== null && appMag <= landmarkMagCut);

  return {
    address,
    galaxyAddress,
    regionId,
    packId,
    source,
    sourceId,
    sector,
    nodeIndex,
    name: name || null,
    spectralClass,
    offsetM,
    color,
    brightness,
    size,
    absMag,
    appMag,
    distLy,
    raDeg,
    decDeg,
    lDeg,
    bDeg,
    tempK,
    cell: {
      x: Math.floor(offsetM.x / (cellSizeLy * LY_M)),
      y: Math.floor(offsetM.y / (cellSizeLy * LY_M)),
      z: Math.floor(offsetM.z / (cellSizeLy * LY_M)),
    },
    isLandmark,
    meta,
  };
}

function parseSexagesimalRaDeg(str) {
  const raw = String(str ?? '').trim();
  if (!raw) return NaN;
  if (/^[+-]?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  const parts = raw.split(/[:\s]+/).map(Number);
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return NaN;
  const h = parts[0] ?? 0;
  const m = parts[1] ?? 0;
  const s = parts[2] ?? 0;
  return (h + m / 60 + s / 3600) * 15;
}

function parseSexagesimalDecDeg(str) {
  const raw = String(str ?? '').trim();
  if (!raw) return NaN;
  if (/^[+-]?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  const sign = raw.startsWith('-') ? -1 : 1;
  const clean = raw.replace(/^[+-]/, '');
  const parts = clean.split(/[:\s]+/).map(Number);
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return NaN;
  const d = parts[0] ?? 0;
  const m = parts[1] ?? 0;
  const s = parts[2] ?? 0;
  return sign * (d + m / 60 + s / 3600);
}

/**
 * Parse HYG v3/v4 CSV export into ready-to-insert `catalog_stars` rows.
 * Note: HYG `ra` is in hours (`0..24`), `dist` is in parsecs (`>= 100000` is unknown sentinel).
 */
export function parseHygCsvRows(csvText, options = {}) {
  const rawRows = parseCsvRecords(csvText, ',');
  if (rawRows.length === 0) return { stars: [], skipped: 0, duplicates: 0 };

  const startIndex = options.startIndex ?? 110_000;
  const maxIndex = options.maxIndex ?? 239_999;
  const maxRows = options.limit ?? Math.max(0, maxIndex - startIndex + 1);
  const galaxyAddress = options.galaxyAddress ?? 'v2/0.0.0.0';
  const regionId = options.regionId ?? 'local-group';
  const packId = options.packId ?? 'hyg-v3';
  const cellSizeLy = options.cellSizeLy ?? 100;
  const landmarkMagCut = options.landmarkMagCut ?? 4.5;
  const minDistPc = options.minDistPc ?? 0.1;
  const maxDistPc = options.maxDistPc ?? 50_000;
  const maxMag = options.maxMag ?? 9.5;
  const keepAllNamed = options.keepAllNamed ?? true;
  const keepNearPc = options.keepNearPc ?? 50;
  const existingIds = options.existingIds ?? null;
  const existingStarIndex = options.existingStarIndex ?? null;

  const cols = resolveHeaderColumnMap(rawRows[0], {
    id: ['id'],
    hip: ['hip'],
    hd: ['hd'],
    hr: ['hr'],
    gl: ['gl'],
    bf: ['bf'],
    proper: ['proper'],
    ra: ['ra'],
    dec: ['dec'],
    rarad: ['rarad'],
    decrad: ['decrad'],
    dist: ['dist'],
    mag: ['mag', 'vmag'],
    absmag: ['absmag'],
    spect: ['spect'],
    ci: ['ci', 'b_v'],
    con: ['con'],
  });

  const stars = [];
  let skipped = 0;
  let duplicates = 0;

  for (const row of rawRows) {
    if (stars.length >= maxRows) break;
    const nodeIndex = startIndex + stars.length;
    if (nodeIndex > maxIndex || nodeIndex > CATALOG_NODE_INDEX_MAX) break;

    const distPc = numCol(row, cols.dist);
    if (!Number.isFinite(distPc) || distPc < minDistPc || distPc >= maxDistPc) {
      skipped += 1;
      continue;
    }

    const raRad = numCol(row, cols.rarad);
    const decRad = numCol(row, cols.decrad);
    const raHr = numCol(row, cols.ra);
    const decRaw = numCol(row, cols.dec);
    const raDeg = Number.isFinite(raRad) ? raRad * RAD_TO_DEG : Number.isFinite(raHr) ? raHr * 15 : NaN;
    const decDeg = Number.isFinite(decRad) ? decRad * RAD_TO_DEG : decRaw;
    if (!Number.isFinite(raDeg) || !Number.isFinite(decDeg)) {
      skipped += 1;
      continue;
    }

    const proper = strCol(row, cols.proper);
    if (proper.toLowerCase() === 'sol' || proper.toLowerCase() === 'sun') {
      skipped += 1;
      continue;
    }

    const appMagRaw = numCol(row, cols.mag);
    const appMag = Number.isFinite(appMagRaw) ? appMagRaw : null;
    const isNamed = Boolean(proper);
    if (
      appMag !== null &&
      appMag > maxMag &&
      !(keepAllNamed && isNamed) &&
      !(distPc <= keepNearPc)
    ) {
      skipped += 1;
      continue;
    }

    const bf = strCol(row, cols.bf).replace(/\s+/g, ' ');
    const hip = strCol(row, cols.hip);
    const hd = strCol(row, cols.hd);
    const hr = strCol(row, cols.hr);
    const gl = strCol(row, cols.gl);
    const spect = strCol(row, cols.spect);
    const con = strCol(row, cols.con);
    const sourceId = strCol(row, cols.id) || (hip ? `HIP-${hip}` : String(nodeIndex));

    const catalogIds = [
      proper || null,
      bf || null,
      hip ? `HIP ${hip}` : null,
      hd ? `HD ${hd}` : null,
      hr ? `HR ${hr}` : null,
      gl || null,
    ].filter(Boolean);

    if (existingIds && catalogIds.some((cid) => existingIds.has(normalizeCatalogId(cid)))) {
      duplicates += 1;
      continue;
    }

    const distLy = distPc * PARSEC_LY;
    const bv = numCol(row, cols.ci);
    const tempK = bvToTempK(bv, spect);
    const absMagRaw = numCol(row, cols.absmag);
    const displayName = proper || bf || (hip && appMag !== null && appMag <= 6.5 ? `HIP ${hip}` : null);

    const star = buildCatalogStarRecord({
      raDeg,
      decDeg,
      distLy,
      distPc,
      appMag,
      absMagRaw,
      tempK,
      nodeIndex,
      galaxyAddress,
      regionId,
      packId,
      source: 'hyg-v3',
      sourceId,
      name: displayName,
      cellSizeLy,
      landmarkMagCut,
      meta: {
        source: 'HYG Star Database',
        catalogIds,
        ...(con ? { constellation: con } : {}),
        ...(spect ? { spectralType: spect } : {}),
      },
    });

    if (existingStarIndex && isDuplicateStar(existingStarIndex, star.offsetM, distLy)) {
      duplicates += 1;
      continue;
    }

    if (existingIds) {
      for (const cid of catalogIds) existingIds.add(normalizeCatalogId(cid));
    }
    if (existingStarIndex) {
      existingStarIndex.add(star);
    }
    stars.push(star);
  }

  return { stars, skipped, duplicates };
}

/**
 * Parse Gaia DR3 CSV export into ready-to-insert `catalog_stars` rows.
 */
export function parseGaiaCsvRows(csvText, options = {}) {
  const rawRows = parseCsvRecords(csvText);
  if (rawRows.length === 0) return { stars: [], skipped: 0, duplicates: 0 };

  const startIndex = options.startIndex ?? 110_000;
  const maxIndex = options.maxIndex ?? CATALOG_NODE_INDEX_MAX;
  const maxRows = options.limit ?? Math.max(0, maxIndex - startIndex + 1);
  const galaxyAddress = options.galaxyAddress ?? 'v2/0.0.0.0';
  const regionId = options.regionId ?? 'local-group';
  const packId = options.packId ?? 'gaia-dr3';
  const cellSizeLy = options.cellSizeLy ?? 100;
  const landmarkMagCut = options.landmarkMagCut ?? 4.5;
  const minSnr = options.minSnr ?? 0;
  const existingIds = options.existingIds ?? null;
  const existingStarIndex = options.existingStarIndex ?? null;

  const cols = resolveHeaderColumnMap(rawRows[0], {
    ra: ['ra', 'raDeg', 'ra_deg'],
    dec: ['dec', 'decDeg', 'dec_deg'],
    parallax: ['parallax', 'plx', 'parallax_mas'],
    snr: ['parallax_over_error', 'plx_snr'],
    mag: ['phot_g_mean_mag', 'g_mag', 'mag', 'vmag'],
    teff: ['teff_gspphot', 'teff_val', 'teff', 'tempK'],
    bpRp: ['bp_rp', 'b_v'],
    sourceId: ['source_id', 'designation', 'id'],
    name: ['name', 'proper_name', 'common_name'],
  });

  const stars = [];
  let skipped = 0;
  let duplicates = 0;

  for (const row of rawRows) {
    if (stars.length >= maxRows) break;
    const nodeIndex = startIndex + stars.length;
    if (nodeIndex > maxIndex || nodeIndex > CATALOG_NODE_INDEX_MAX) break;

    const raDeg = numCol(row, cols.ra);
    const decDeg = numCol(row, cols.dec);
    const parallaxMas = numCol(row, cols.parallax);
    if (!Number.isFinite(raDeg) || !Number.isFinite(decDeg) || !Number.isFinite(parallaxMas) || parallaxMas <= 0.01) {
      skipped += 1;
      continue;
    }

    if (minSnr > 0 && cols.snr) {
      const snr = numCol(row, cols.snr);
      if (!Number.isFinite(snr) || snr <= minSnr) {
        skipped += 1;
        continue;
      }
    }

    const distPc = 1000 / parallaxMas;
    const distLy = distPc * PARSEC_LY;
    if (!Number.isFinite(distLy) || distLy <= 0 || distLy > 250_000) {
      skipped += 1;
      continue;
    }

    const appMagRaw = numCol(row, cols.mag);
    const appMag = Number.isFinite(appMagRaw) ? appMagRaw : null;
    const teffRaw = numCol(row, cols.teff);
    const bpRpRaw = numCol(row, cols.bpRp);
    const tempK = Number.isFinite(teffRaw) && teffRaw > 1000 ? Math.round(teffRaw) : bpRpToTempK(bpRpRaw);
    const sourceId = strCol(row, cols.sourceId) || String(nodeIndex);
    const name = strCol(row, cols.name) || null;
    const gaiaCatId = `Gaia DR3 ${sourceId}`;

    if (
      existingIds &&
      (existingIds.has(normalizeCatalogId(gaiaCatId)) || (name && existingIds.has(normalizeCatalogId(name))))
    ) {
      duplicates += 1;
      continue;
    }

    const star = buildCatalogStarRecord({
      raDeg,
      decDeg,
      distLy,
      distPc,
      appMag,
      absMagRaw: NaN,
      tempK,
      nodeIndex,
      galaxyAddress,
      regionId,
      packId,
      source: 'gaia-dr3',
      sourceId,
      name,
      cellSizeLy,
      landmarkMagCut,
      meta: {
        source: 'ESA Gaia DR3',
        catalogIds: [gaiaCatId],
      },
    });

    if (existingStarIndex && isDuplicateStar(existingStarIndex, star.offsetM, distLy)) {
      duplicates += 1;
      continue;
    }

    if (existingIds) {
      existingIds.add(normalizeCatalogId(gaiaCatId));
      if (name) existingIds.add(normalizeCatalogId(name));
    }
    if (existingStarIndex) {
      existingStarIndex.add(star);
    }
    stars.push(star);
  }

  return { stars, skipped, duplicates };
}

function mapOpenNgcHubbleMorphology(hubbleRaw) {
  const h = String(hubbleRaw ?? '').trim().toUpperCase();
  if (!h) return 'spiral';
  if (/^E/.test(h)) return 'elliptical';
  if (/^(S0|SAB0|SB0|L)/.test(h)) return 'lenticular';
  if (/^SB/.test(h)) return 'barred-spiral';
  if (/^(I|SM|IM|DI)/.test(h)) return 'irregular';
  return 'spiral';
}

function buildOpenNgcRowIdentifiers(row, cols) {
  const rawIds = [];
  const name = strCol(row, cols.name);
  const messier = strCol(row, cols.messier);
  const ngc = strCol(row, cols.ngc);
  const ic = strCol(row, cols.ic);
  const idents = strCol(row, cols.identifiers);
  if (name) rawIds.push(name);
  if (messier) {
    const clean = messier.replace(/^M\s*/i, '');
    if (clean) rawIds.push(`M ${clean}`);
  }
  if (ngc) {
    const clean = ngc.replace(/^NGC\s*/i, '');
    if (clean) rawIds.push(`NGC ${clean}`);
  }
  if (ic) {
    const clean = ic.replace(/^IC\s*/i, '');
    if (clean) rawIds.push(`IC ${clean}`);
  }
  if (idents) {
    for (const part of idents.split(',')) {
      const trimmed = part.trim();
      if (trimmed) rawIds.push(trimmed);
    }
  }
  const normalized = [...new Set(rawIds.map(normalizeCatalogId).filter(Boolean))];
  return { rawIds, normalized };
}

/**
 * Parse OpenNGC CSV export into Layer 2 `WorldEntity` rows (galaxies, nebulae, SNRs, clusters).
 * Supports `requireDistance: true` (Option O1) + external `distanceLookup` so distance-less
 * objects are cleanly skipped rather than placed on artificial distance shells.
 */
export function parseOpenNgcCsvRows(csvText, options = {}) {
  const rawRows = parseCsvRecords(csvText);
  if (rawRows.length === 0) {
    return { entities: [], skipped: 0, duplicates: 0, skippedNoDistance: 0 };
  }

  const startNodeIndex = options.startNodeIndex ?? 400_000;
  const startIgSlot = options.startIgSlot ?? 20_000;
  const galaxyAddress = options.galaxyAddress ?? 'v2/0.0.0.0';
  const regionId = options.regionId ?? 'local-group';
  const packId = options.packId ?? 'openngc';
  const requireDistance = options.requireDistance ?? false;
  const maxGalaxyMpc = options.maxGalaxyMpc ?? 100;
  const includeClusters = options.includeClusters ?? true;
  const distanceLookup = options.distanceLookup ?? null;
  const existingIds = options.existingIds ?? null;
  const seenIds = options.seenIds ?? new Set();

  const cols = resolveHeaderColumnMap(rawRows[0], {
    name: ['Name', 'name', 'id'],
    type: ['Type', 'type'],
    ra: ['RA', 'ra', 'raDeg'],
    dec: ['Dec', 'dec', 'decDeg'],
    commonNames: ['Common names', 'common_name', 'commonName'],
    dist: ['Dist', 'distMpc', 'distanceMpc'],
    mod0: ['Mod0', 'mod0'],
    distLy: ['distanceLy', 'distLy'],
    majAx: ['MajAx', 'majAx', 'sizeArcmin'],
    hubble: ['Hubble', 'hubble'],
    pax: ['Pax', 'pax'],
    constellation: ['Const', 'const'],
    messier: ['M'],
    ngc: ['NGC'],
    ic: ['IC'],
    identifiers: ['Identifiers'],
  });

  const entities = [];
  let skipped = 0;
  let duplicates = 0;
  let skippedNoDistance = 0;
  let nextNode = startNodeIndex;
  let nextSlot = startIgSlot;
  const ts = new Date().toISOString();

  for (const row of rawRows) {
    const idRaw = strCol(row, cols.name);
    const typeRaw = strCol(row, cols.type);
    const raDeg = parseSexagesimalRaDeg(strCol(row, cols.ra));
    const decDeg = parseSexagesimalDecDeg(strCol(row, cols.dec));
    if (!idRaw || !Number.isFinite(raDeg) || !Number.isFinite(decDeg)) {
      skipped += 1;
      continue;
    }

    const { normalized: normIds } = buildOpenNgcRowIdentifiers(row, cols);
    if (
      normIds.some((nid) => seenIds.has(nid) || (existingIds && existingIds.has(nid)))
    ) {
      duplicates += 1;
      continue;
    }

    const commonName = strCol(row, cols.commonNames);
    const displayName = commonName ? `${commonName.split(',')[0].trim()} (${idRaw})` : idRaw;
    const directMpcRaw = numCol(row, cols.dist);
    const mod0Raw = numCol(row, cols.mod0);
    const mod0Mpc = Number.isFinite(mod0Raw) ? Math.pow(10, (mod0Raw - 25) / 5) : NaN;
    const directLyRaw = numCol(row, cols.distLy);

    let lookupHit = null;
    if (distanceLookup) {
      for (const nid of normIds) {
        const hit = distanceLookup.get(nid);
        if (hit) {
          lookupHit = hit;
          break;
        }
      }
    }

    const distMpcRaw =
      Number.isFinite(directMpcRaw) && directMpcRaw > 0
        ? directMpcRaw
        : Number.isFinite(mod0Mpc) && mod0Mpc > 0
          ? mod0Mpc
          : Number.isFinite(lookupHit?.distMpc) && lookupHit.distMpc > 0
            ? lookupHit.distMpc
            : NaN;

    const distLyResolved =
      Number.isFinite(directLyRaw) && directLyRaw > 0
        ? directLyRaw
        : Number.isFinite(lookupHit?.distLy) && lookupHit.distLy > 0
          ? lookupHit.distLy
          : Number.isFinite(distMpcRaw) && distMpcRaw > 0
            ? distMpcRaw * 1e6 * PARSEC_LY
            : (() => {
                const paxMas = numCol(row, cols.pax);
                return Number.isFinite(paxMas) && paxMas > 0.05 && paxMas < 50
                  ? (1000 / paxMas) * PARSEC_LY
                  : NaN;
              })();

    const majAxArcmin = numCol(row, cols.majAx);
    const constellation = strCol(row, cols.constellation);
    const hubble = strCol(row, cols.hubble);

    const isGalaxy = typeRaw === 'G' || typeRaw === 'GGroup' || typeRaw === 'GPair' || typeRaw === 'GTrpl';
    if (isGalaxy) {
      if (!Number.isFinite(distMpcRaw) || distMpcRaw <= 0.01 || distMpcRaw > maxGalaxyMpc) {
        if (requireDistance) {
          skippedNoDistance += 1;
          continue;
        }
      }
      const distMpc = Number.isFinite(distMpcRaw) && distMpcRaw > 0.01 ? distMpcRaw : 12;
      const offsetRoot = astroCoordToMilkyWayOffsetM({
        equatorial: { raDeg, decDeg, distanceMpc: distMpc },
      });
      const cellSizeM = CATALOG_LOCAL_CELL_SIZE_M;
      const cx = Math.floor(offsetRoot.x / cellSizeM + 0.5) || 0;
      const cy = Math.floor(offsetRoot.y / cellSizeM + 0.5) || 0;
      const cz = Math.floor(offsetRoot.z / cellSizeM + 0.5) || 0;
      const slot = nextSlot;
      if (slot > CATALOG_INTERGALACTIC_SLOT_MAX) {
        skipped += 1;
        continue;
      }
      nextSlot += 1;

      const morphology = mapOpenNgcHubbleMorphology(hubble);
      const radiusM =
        Number.isFinite(majAxArcmin) && majAxArcmin > 0
          ? Math.max(6e19, Math.min(8e20, distMpc * MPC_M * (majAxArcmin * (Math.PI / (180 * 60))) * 0.5))
          : 3.2e20;

      for (const nid of normIds) seenIds.add(nid);
      entities.push({
        id: `openngc-${idRaw.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        address: `v2/${cx}.${cy}.${cz}.${slot}`,
        scope: 'intergalactic',
        galaxyAddress: null,
        cellKey: `${cx}.${cy}.${cz}`,
        regionId,
        packId,
        kind: 'galaxy',
        name: displayName,
        subtitle: `OpenNGC ${hubble || typeRaw} · ${distMpc.toFixed(1)} Mpc`,
        coord: { equatorial: { raDeg, decDeg, distanceMpc: distMpc } },
        payload: { radiusM, galaxyRecipe: { morphology, radiusM } },
        meta: {
          source: lookupHit?.source ? `OpenNGC + ${lookupHit.source}` : 'OpenNGC',
          catalogIds: [idRaw],
          distanceMpc: distMpc,
          ...(constellation ? { constellation } : {}),
          ...(hubble ? { hubble } : {}),
        },
        createdAt: ts,
        updatedAt: ts,
      });
      continue;
    }

    let kind = null;
    if (typeRaw === 'SNR') kind = 'supernova';
    else if (typeRaw === 'PN' || typeRaw === 'HII' || typeRaw === 'GNe' || typeRaw === 'EmN' || typeRaw === 'RfN' || typeRaw === 'Cl+N' || typeRaw === 'Neb') {
      kind = 'nebula';
    } else if (includeClusters && (typeRaw === 'GCl' || typeRaw === 'OCl')) {
      kind = 'star-system';
    }
    if (!kind) {
      skipped += 1;
      continue;
    }

    if (!Number.isFinite(distLyResolved) || distLyResolved < 20 || distLyResolved > 150_000) {
      if (requireDistance) {
        skippedNoDistance += 1;
        continue;
      }
    }

    const distLy = Number.isFinite(distLyResolved) && distLyResolved > 0 ? distLyResolved : 2500;
    const offsetM = astroCoordToMilkyWayOffsetM({
      equatorial: { raDeg, decDeg, distanceLy: distLy },
    });
    const sector = computeMilkyWaySector(offsetM, DEFAULT_MILKY_WAY_RADIUS_M);
    const nodeIndex = nextNode;
    if (nodeIndex > CATALOG_NODE_INDEX_MAX) {
      skipped += 1;
      continue;
    }
    nextNode += 1;

    const minRad = typeRaw === 'PN' ? 0.3 : 1.5;
    const maxRad = typeRaw === 'PN' ? 4.5 : 110;
    const radiusLy =
      Number.isFinite(majAxArcmin) && majAxArcmin > 0
        ? Math.max(minRad, Math.min(maxRad, distLy * (majAxArcmin * (Math.PI / (180 * 60))) * 0.5))
        : typeRaw === 'PN'
          ? 1.2
          : 12;

    const payload = { radiusLy };
    if (kind === 'supernova') {
      payload.supernovaRecipe = {
        phase: 0.58,
        coreColor: [0.82, 0.94, 1.0],
        shellColor: [0.38, 0.84, 1.0],
      };
    } else if (kind === 'nebula') {
      if (typeRaw === 'PN') {
        payload.nebulaRecipe = {
          morphology: 'planetary',
          cavityRadius: 0.38,
          gasDensity: 1.25,
          dustDensity: 0.25,
          innerColor: [0.24, 0.88, 1.0],
          midColor: [0.95, 0.72, 0.36],
          outerColor: [0.96, 0.28, 0.32],
        };
      } else if (typeRaw === 'RfN') {
        payload.nebulaRecipe = {
          morphology: 'reflection',
          cavityRadius: 0.2,
          gasDensity: 1.1,
          dustDensity: 0.8,
          innerColor: [0.56, 0.84, 1.0],
          midColor: [0.3, 0.58, 0.96],
          outerColor: [0.14, 0.26, 0.54],
        };
      } else {
        payload.nebulaRecipe = {
          morphology: 'diffuse',
          cavityRadius: 0.24,
          gasDensity: 1.35,
          dustDensity: 0.95,
          innerColor: [0.38, 0.84, 1.0],
          midColor: [1.0, 0.36, 0.6],
          outerColor: [0.68, 0.16, 0.26],
        };
      }
    } else if (typeRaw === 'GCl') {
      payload.color = [1.0, 0.88, 0.66];
      payload.brightness = 0.95;
      payload.size = 1.48;
      payload.starSystem = { spectralClass: 'K' };
    } else if (typeRaw === 'OCl') {
      payload.color = [0.82, 0.91, 1.0];
      payload.brightness = 0.9;
      payload.size = 1.35;
      payload.starSystem = { spectralClass: 'B' };
    }

    for (const nid of normIds) seenIds.add(nid);
    entities.push({
      id: `openngc-${idRaw.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      address: `${galaxyAddress}.${sector}.${nodeIndex}`,
      scope: 'node',
      galaxyAddress,
      cellKey: null,
      regionId,
      packId,
      kind,
      name: displayName,
      subtitle: `OpenNGC ${typeRaw} · ${Math.round(distLy).toLocaleString('en-US')} ly`,
      coord: { equatorial: { raDeg, decDeg, distanceLy: distLy } },
      offsetM,
      payload,
      meta: {
        source: lookupHit?.source ? `OpenNGC + ${lookupHit.source}` : 'OpenNGC',
        catalogIds: [idRaw],
        distanceLy: distLy,
        openNgcType: typeRaw,
        ...(constellation ? { constellation } : {}),
      },
      createdAt: ts,
      updatedAt: ts,
    });
  }

  return { entities, skipped, duplicates, skippedNoDistance };
}

/**
 * Parse SIMBAD TAP `mesDistance` CSV (`id,dist,unit`) into a lookup Map keyed by
 * `normalizeCatalogId(id)` with median real distances `{ distMpc, distLy, source }`.
 */
export function parseSimbadDistanceCsv(csvText, existingMap = new Map()) {
  const rawRows = parseCsvRecords(csvText, ',');
  if (rawRows.length === 0) return existingMap;

  const cols = resolveHeaderColumnMap(rawRows[0], {
    id: ['id', 'main_id'],
    dist: ['dist', 'distance'],
    unit: ['unit'],
  });
  const samples = new Map();

  for (const row of rawRows) {
    const id = strCol(row, cols.id);
    const dist = numCol(row, cols.dist);
    const unit = strCol(row, cols.unit).toLowerCase();
    if (!id || !Number.isFinite(dist) || dist <= 0) continue;

    let distMpc = NaN;
    if (unit === 'mpc') distMpc = dist;
    else if (unit === 'kpc') distMpc = dist * 1e-3;
    else if (unit === 'pc') distMpc = dist * 1e-6;
    else continue;

    if (!Number.isFinite(distMpc) || distMpc <= 1e-6 || distMpc > 1000) continue;
    const key = normalizeCatalogId(id);
    if (!key) continue;
    let arr = samples.get(key);
    if (!arr) {
      arr = [];
      samples.set(key, arr);
    }
    arr.push(distMpc);
  }

  for (const [key, arr] of samples.entries()) {
    arr.sort((a, b) => a - b);
    const mid = Math.floor(arr.length / 2);
    const medianMpc = arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) * 0.5;
    existingMap.set(key, {
      distMpc: medianMpc,
      distLy: medianMpc * 1e6 * PARSEC_LY,
      source: 'SIMBAD',
    });
  }
  return existingMap;
}

/**
 * Convert Cairn's existing `public/catalog/` real-world JSON chunks into `{ entities, catalogStars }`
 * for offline `--source local-seed` ingestion testing.
 */
export function convertLocalCatalogJsonToDbRecords(catalogRootDir) {
  const manifestPath = path.join(catalogRootDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entities = [];
  const catalogStars = [];
  const ts = new Date().toISOString();

  for (const rel of manifest.intergalactic ?? []) {
    const file = path.join(catalogRootDir, rel);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (parsed.entries ?? []);
    for (const e of list) {
      const pos = astroCoordToMilkyWayOffsetM(e.coord);
      const cx = Math.floor(pos.x / CATALOG_LOCAL_CELL_SIZE_M + 0.5) || 0;
      const cy = Math.floor(pos.y / CATALOG_LOCAL_CELL_SIZE_M + 0.5) || 0;
      const cz = Math.floor(pos.z / CATALOG_LOCAL_CELL_SIZE_M + 0.5) || 0;
      entities.push({
        id: `cat-ig-${e.id}`,
        address: `v2/${cx}.${cy}.${cz}.${e.slot}`,
        scope: 'intergalactic',
        galaxyAddress: null,
        cellKey: `${cx}.${cy}.${cz}`,
        regionId: 'local-group',
        packId: 'cairn-real-world',
        kind: e.kind,
        name: e.name,
        ...(e.subtitle ? { subtitle: e.subtitle } : {}),
        coord: e.coord,
        payload: {
          ...(e.radiusLy != null ? { radiusLy: e.radiusLy } : {}),
          ...(e.radiusM != null ? { radiusM: e.radiusM } : {}),
          ...(e.galaxyRecipe ? { galaxyRecipe: e.galaxyRecipe } : {}),
          ...(e.blackHoleRecipe ? { blackHoleRecipe: e.blackHoleRecipe } : {}),
        },
        meta: e.meta ?? {},
        createdAt: ts,
        updatedAt: ts,
      });
    }
  }

  for (const [galaxyAddress, relList] of Object.entries(manifest.galaxies ?? {})) {
    const igMatch = entities.find((item) => item.address === galaxyAddress);
    const radiusM = igMatch?.payload?.radiusM ?? DEFAULT_MILKY_WAY_RADIUS_M;
    const ori = igMatch?.payload?.galaxyRecipe?.orientation ?? DEFAULT_MILKY_WAY_ORIENTATION;
    const orientation = {
      tiltRad: ori.tiltRad ?? DEFAULT_MILKY_WAY_ORIENTATION.tiltRad,
      yawRad: ori.yawRad ?? DEFAULT_MILKY_WAY_ORIENTATION.yawRad,
      rollRad: ori.rollRad ?? DEFAULT_MILKY_WAY_ORIENTATION.rollRad,
    };

    for (const rel of relList ?? []) {
      const file = path.join(catalogRootDir, rel);
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (parsed.entries ?? []);
      for (const e of list) {
        const offsetM = astroCoordToMilkyWayOffsetM(e.coord, orientation);
        const sector = computeMilkyWaySector(offsetM, radiusM, orientation);
        const address = `${galaxyAddress}.${sector}.${e.nodeIndex}`;

        if (e.kind === 'star-system' && !(e.starSystem?.planets?.length > 0)) {
          const gal = 'galactic' in e.coord ? e.coord.galactic : null;
          const distLy = e.meta?.distanceLy ?? gal?.distanceLy ?? 100;
          const cls = e.starSystem?.spectralClass ?? 'G';
          const { color } = tempKToSpectralAndRgb(SPECTRAL_DEFAULT_TEMP_K[cls] ?? 5778);
          catalogStars.push({
            address,
            galaxyAddress,
            regionId: 'local-group',
            packId: 'cairn-real-world',
            source: 'cairn-local-seed',
            sourceId: e.id,
            sector,
            nodeIndex: e.nodeIndex,
            name: e.name,
            spectralClass: cls,
            offsetM,
            color: e.color ?? color,
            brightness: e.brightness ?? 0.92,
            size: e.size ?? 1.35,
            distLy,
            lDeg: gal?.lDeg ?? null,
            bDeg: gal?.bDeg ?? null,
            cell: {
              x: Math.floor(offsetM.x / (100 * LY_M)),
              y: Math.floor(offsetM.y / (100 * LY_M)),
              z: Math.floor(offsetM.z / (100 * LY_M)),
            },
            isLandmark: true,
            meta: e.meta ?? {},
          });
          continue;
        }

        entities.push({
          id: `cat-node-${e.id}`,
          address,
          scope: 'node',
          galaxyAddress,
          cellKey: null,
          regionId: 'local-group',
          packId: 'cairn-real-world',
          kind: e.kind,
          name: e.name,
          ...(e.subtitle ? { subtitle: e.subtitle } : {}),
          coord: e.coord,
          offsetM,
          payload: {
            ...(e.radiusLy != null ? { radiusLy: e.radiusLy } : {}),
            ...(e.radiusM != null ? { radiusM: e.radiusM } : {}),
            ...(e.brightness != null ? { brightness: e.brightness } : {}),
            ...(e.color ? { color: e.color } : {}),
            ...(e.size != null ? { size: e.size } : {}),
            ...(e.nebulaRecipe ? { nebulaRecipe: e.nebulaRecipe } : {}),
            ...(e.blackHoleRecipe ? { blackHoleRecipe: e.blackHoleRecipe } : {}),
            ...(e.supernovaRecipe ? { supernovaRecipe: e.supernovaRecipe } : {}),
            ...(e.starSystem ? { starSystem: e.starSystem } : {}),
            ...(e.pois ? { pois: e.pois } : {}),
          },
          meta: e.meta ?? {},
          createdAt: ts,
          updatedAt: ts,
        });
      }
    }
  }

  return { entities, catalogStars };
}
