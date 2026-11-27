/**
 * Pure astronomical coordinate transforms, physical photometry conversions, CSV parsers
 * (Gaia DR3 + OpenNGC), and local catalog converters for one-time DB ingestion.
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

function pickField(row, names) {
  for (const key of names) {
    if (row[key] !== undefined && row[key] !== '') return row[key];
    const lower = Object.keys(row).find((k) => k.toLowerCase() === key.toLowerCase());
    if (lower && row[lower] !== '') return row[lower];
  }
  return undefined;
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
 * Parse Gaia DR3 CSV export into ready-to-insert `catalog_stars` rows.
 */
export function parseGaiaCsvRows(csvText, options = {}) {
  const rawRows = parseCsvRecords(csvText);
  const startIndex = options.startIndex ?? 110_000;
  const maxRows = options.limit ?? CATALOG_NODE_INDEX_MAX - startIndex + 1;
  const galaxyAddress = options.galaxyAddress ?? 'v2/0.0.0.0';
  const regionId = options.regionId ?? 'local-group';
  const packId = options.packId ?? 'gaia-dr3';
  const cellSizeLy = options.cellSizeLy ?? 100;
  const landmarkMagCut = options.landmarkMagCut ?? 4.5;

  const stars = [];
  let skipped = 0;

  for (const row of rawRows) {
    if (stars.length >= maxRows) break;
    const raDeg = Number(pickField(row, ['ra', 'raDeg', 'ra_deg']));
    const decDeg = Number(pickField(row, ['dec', 'decDeg', 'dec_deg']));
    const parallaxMas = Number(pickField(row, ['parallax', 'plx', 'parallax_mas']));
    if (!Number.isFinite(raDeg) || !Number.isFinite(decDeg) || !Number.isFinite(parallaxMas) || parallaxMas <= 0.01) {
      skipped += 1;
      continue;
    }

    const distPc = 1000 / parallaxMas;
    const distLy = distPc * PARSEC_LY;
    if (!Number.isFinite(distLy) || distLy <= 0 || distLy > 250_000) {
      skipped += 1;
      continue;
    }

    const appMagRaw = Number(pickField(row, ['phot_g_mean_mag', 'g_mag', 'mag', 'vmag']));
    const appMag = Number.isFinite(appMagRaw) ? appMagRaw : null;
    const absMag = appMag !== null ? appMag - 5 * (Math.log10(distPc) - 1) : 4.8;

    const teffRaw = Number(pickField(row, ['teff_gspphot', 'teff_val', 'teff', 'tempK']));
    const bpRpRaw = Number(pickField(row, ['bp_rp', 'b_v']));
    const tempK = Number.isFinite(teffRaw) && teffRaw > 1000 ? Math.round(teffRaw) : bpRpToTempK(bpRpRaw);
    const { spectralClass, color } = tempKToSpectralAndRgb(tempK);
    const { brightness, size } = absMagToBrightnessAndSize(absMag, distLy);

    const { lDeg, bDeg } = equatorialToGalactic(raDeg, decDeg);
    const offsetM = astroCoordToMilkyWayOffsetM({
      galactic: { lDeg, bDeg, distanceLy: distLy },
    });
    const sector = computeMilkyWaySector(offsetM, DEFAULT_MILKY_WAY_RADIUS_M);
    const nodeIndex = startIndex + stars.length;
    if (nodeIndex > CATALOG_NODE_INDEX_MAX) break;

    const sourceId = String(pickField(row, ['source_id', 'designation', 'id']) ?? nodeIndex);
    const name = pickField(row, ['name', 'proper_name', 'common_name']) ?? null;
    const address = `${galaxyAddress}.${sector}.${nodeIndex}`;
    const cellX = Math.floor(offsetM.x / (cellSizeLy * LY_M));
    const cellY = Math.floor(offsetM.y / (cellSizeLy * LY_M));
    const cellZ = Math.floor(offsetM.z / (cellSizeLy * LY_M));
    const isLandmark = Boolean(name) || (appMag !== null && appMag <= landmarkMagCut);

    stars.push({
      address,
      galaxyAddress,
      regionId,
      packId,
      source: 'gaia-dr3',
      sourceId,
      sector,
      nodeIndex,
      name,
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
      cell: { x: cellX, y: cellY, z: cellZ },
      isLandmark,
      meta: {
        source: 'ESA Gaia DR3',
        catalogIds: [`Gaia DR3 ${sourceId}`],
      },
    });
  }

  return { stars, skipped };
}

/**
 * Parse OpenNGC CSV export into Layer 2 `WorldEntity` rows (nebulae, SNRs, galaxies).
 */
export function parseOpenNgcCsvRows(csvText, options = {}) {
  const rawRows = parseCsvRecords(csvText);
  const startNodeIndex = options.startNodeIndex ?? 400_000;
  const startIgSlot = options.startIgSlot ?? 20_000;
  const galaxyAddress = options.galaxyAddress ?? 'v2/0.0.0.0';
  const regionId = options.regionId ?? 'local-group';
  const packId = options.packId ?? 'openngc';

  const entities = [];
  let skipped = 0;
  let nextNode = startNodeIndex;
  let nextSlot = startIgSlot;
  const ts = new Date().toISOString();

  for (const row of rawRows) {
    const idRaw = String(pickField(row, ['Name', 'name', 'id']) ?? '').trim();
    const typeRaw = String(pickField(row, ['Type', 'type']) ?? '').trim();
    const raDeg = parseSexagesimalRaDeg(pickField(row, ['RA', 'ra', 'raDeg']));
    const decDeg = parseSexagesimalDecDeg(pickField(row, ['Dec', 'dec', 'decDeg']));
    if (!idRaw || !Number.isFinite(raDeg) || !Number.isFinite(decDeg)) {
      skipped += 1;
      continue;
    }

    const commonName = pickField(row, ['Common names', 'common_name', 'commonName']) ?? '';
    const displayName = commonName ? `${commonName.split(',')[0].trim()} (${idRaw})` : idRaw;
    const directMpcRaw = Number(pickField(row, ['Dist', 'distMpc', 'distanceMpc']));
    const mod0Raw = Number(pickField(row, ['Mod0', 'mod0']));
    const mod0Mpc = Number.isFinite(mod0Raw) ? Math.pow(10, (mod0Raw - 25) / 5) : NaN;
    const distMpcRaw =
      Number.isFinite(directMpcRaw) && directMpcRaw > 0
        ? directMpcRaw
        : Number.isFinite(mod0Mpc) && mod0Mpc > 0
          ? mod0Mpc
          : NaN;
    const majAxArcmin = Number(pickField(row, ['MajAx', 'majAx', 'sizeArcmin']));

    const isGalaxy = typeRaw === 'G' || typeRaw === 'GGroup' || typeRaw === 'GPair' || typeRaw === 'GTrpl';
    if (isGalaxy) {
      const distMpc = Number.isFinite(distMpcRaw) && distMpcRaw > 0.01 ? distMpcRaw : 12;
      const offsetRoot = astroCoordToMilkyWayOffsetM({
        equatorial: { raDeg, decDeg, distanceMpc: distMpc },
      });
      const cellSizeM = CATALOG_LOCAL_CELL_SIZE_M;
      const cx = Math.floor(offsetRoot.x / cellSizeM + 0.5) || 0;
      const cy = Math.floor(offsetRoot.y / cellSizeM + 0.5) || 0;
      const cz = Math.floor(offsetRoot.z / cellSizeM + 0.5) || 0;
      const slot = nextSlot;
      nextSlot += 1;
      if (slot > CATALOG_INTERGALACTIC_SLOT_MAX) break;
      const radiusM =
        Number.isFinite(majAxArcmin) && majAxArcmin > 0
          ? Math.max(8e19, Math.min(8e20, distMpc * MPC_M * (majAxArcmin * (Math.PI / (180 * 60))) * 0.5))
          : 3.2e20;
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
        subtitle: `OpenNGC ${typeRaw} · ${distMpc.toFixed(1)} Mpc`,
        coord: { equatorial: { raDeg, decDeg, distanceMpc: distMpc } },
        payload: { radiusM, galaxyRecipe: { morphology: 'spiral', radiusM } },
        meta: { source: 'OpenNGC', catalogIds: [idRaw], distanceMpc: distMpc },
        createdAt: ts,
        updatedAt: ts,
      });
      continue;
    }

    let kind = null;
    if (typeRaw === 'SNR') kind = 'supernova';
    else if (typeRaw === 'PN' || typeRaw === 'HII' || typeRaw === 'GNe' || typeRaw === 'RfN' || typeRaw === 'Cl+N') {
      kind = 'nebula';
    }
    if (!kind) {
      skipped += 1;
      continue;
    }

    const distLyRaw = Number(pickField(row, ['distanceLy', 'distLy']));
    const distLy =
      Number.isFinite(distLyRaw) && distLyRaw > 0
        ? distLyRaw
        : Number.isFinite(distMpcRaw) && distMpcRaw > 0
          ? distMpcRaw * 3_261_563.777
          : 2500;
    const offsetM = astroCoordToMilkyWayOffsetM({
      equatorial: { raDeg, decDeg, distanceLy: distLy },
    });
    const sector = computeMilkyWaySector(offsetM, DEFAULT_MILKY_WAY_RADIUS_M);
    const nodeIndex = nextNode;
    nextNode += 1;
    if (nodeIndex > CATALOG_NODE_INDEX_MAX) break;
    const radiusLy =
      Number.isFinite(majAxArcmin) && majAxArcmin > 0
        ? Math.max(2.0, Math.min(80, distLy * (majAxArcmin * (Math.PI / (180 * 60))) * 0.5))
        : 12;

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
      subtitle: `OpenNGC ${typeRaw} · ${Math.round(distLy)} ly`,
      coord: { equatorial: { raDeg, decDeg, distanceLy: distLy } },
      offsetM,
      payload: { radiusLy },
      meta: { source: 'OpenNGC', catalogIds: [idRaw], distanceLy: distLy },
      createdAt: ts,
      updatedAt: ts,
    });
  }

  return { entities, skipped };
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
          const tempByClass = { O: 32000, B: 14000, A: 8500, F: 6500, G: 5778, K: 4400, M: 3200 };
          const { color } = tempKToSpectralAndRgb(tempByClass[cls] ?? 5778);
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
