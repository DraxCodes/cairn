#!/usr/bin/env node
/**
 * One-time / repeatable real-world astronomical catalog ingester into Cairn's portable SQLite DB
 * (`data/cairn-world.sqlite`). Real-world data only — supports:
 *   - `--source local-seed` : Cairn's curated `public/catalog/` real-world landmarks & systems
 *   - `--source hyg` : HYG v3/v4 bright & named stars (fills Gaia's `G < 3.5` saturation gap)
 *   - `--source gaia-csv --file <path>` : local ESA Gaia DR3 CSV into `catalog_stars`
 *   - `--source gaia-tap` : ESA Gaia DR3 Tier 2 (`parallax_over_error > 5`) via Gaia TAP ADQL
 *   - `--source openngc-csv --file <path>` : local OpenNGC CSV into Layer 2 `entities`
 *   - `--source openngc-o1` : official OpenNGC (`NGC.csv` + `addendum.csv`) + verified SIMBAD
 *     distances only (zero artificial distance shells)
 *   - `--source combo` : runs the recommended first real-world bundle in order:
 *     `local-seed` -> `hyg` -> `gaia-tap` (deduplicated) -> `openngc-o1` (deduplicated)
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';
import {
  buildStarSpatialIndex,
  collectNormalizedCatalogIds,
  convertLocalCatalogJsonToDbRecords,
  parseGaiaCsvRows,
  parseHygCsvRows,
  parseOpenNgcCsvRows,
  parseSimbadDistanceCsv,
} from '../server/catalog-ingest-helpers.mjs';
import { SqliteWorldRepository } from '../server/sqlite-repository.mjs';

const HYG_URLS = [
  'https://codeberg.org/astronexus/hyg/raw/branch/main/data/hyg/CURRENT/hygdata_v42.csv.gz',
  'https://codeberg.org/astronexus/hyg/raw/branch/main/data/hyg/CURRENT/hyg_v42.csv.gz',
  'https://codeberg.org/astronexus/hyg/raw/branch/main/hygdata_v42.csv.gz',
  'https://raw.githubusercontent.com/astronexus/HYG-Database/main/hyg/CURRENT/hygdata_v41.csv',
  'https://raw.githubusercontent.com/astronexus/HYG-Database/master/hyg/CURRENT/hygdata_v3.csv',
];

const GAIA_TAP_ENDPOINTS = [
  'https://gaia.ari.uni-heidelberg.de/tap/sync',
  'https://gaia.aip.de/tap/sync',
  'https://gea.esac.esa.int/tap-server/tap/sync',
];

const SIMBAD_TAP_ENDPOINTS = [
  'https://simbad.cfa.harvard.edu/simbad/sim-tap/sync',
  'https://simbad.idia.ac.za/simbad/sim-tap/sync',
  'https://simbad.cds.unistra.fr/simbad/sim-tap/sync',
];

const OPENNGC_URLS = {
  ngc: 'https://raw.githubusercontent.com/mattiaverga/OpenNGC/master/database_files/NGC.csv',
  addendum: 'https://raw.githubusercontent.com/mattiaverga/OpenNGC/master/database_files/addendum.csv',
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function parseNumericArg(args, key, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = args[key];
  if (raw === undefined) return fallback;
  if (raw === true || raw === '') {
    throw new Error(`Missing numeric value for --${key}`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`Invalid --${key} value '${raw}' (expected number in [${min}, ${max}])`);
  }
  return integer ? Math.trunc(num) : num;
}

function isLikelyMarkupOrErrorPage(text) {
  return /^\s*(?:<!doctype|<html|<\?xml|<votable)/i.test(text);
}

async function fetchWithCache(
  url,
  cachePath,
  { decompressGzip = false, refresh = false, timeoutMs = 120_000, method = 'GET', headers = {}, body } = {},
) {
  if (!refresh && cachePath && fs.existsSync(cachePath)) {
    const cached = fs.readFileSync(cachePath, 'utf8');
    if (!isLikelyMarkupOrErrorPage(cached)) return cached;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { 'User-Agent': 'Cairn-Universe-Catalog-Ingester/1.0', ...headers },
      ...(body !== undefined ? { body } : {}),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const looksGzip = decompressGzip || url.endsWith('.gz') || (buf[0] === 0x1f && buf[1] === 0x8b);
    const text = looksGzip ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    if (isLikelyMarkupOrErrorPage(text)) {
      throw new Error(`Endpoint returned markup/VOTable instead of CSV: ${url}`);
    }
    if (cachePath) {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, text, 'utf8');
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTapPostWithMirrors(endpoints, adql, cachePath, { refresh = false, timeoutMs = 180_000 } = {}) {
  if (!refresh && cachePath && fs.existsSync(cachePath)) {
    const cached = fs.readFileSync(cachePath, 'utf8');
    if (!isLikelyMarkupOrErrorPage(cached)) return cached;
  }
  let lastErr = null;
  for (const endpoint of endpoints) {
    try {
      const formBody = new URLSearchParams({
        REQUEST: 'doQuery',
        LANG: 'ADQL',
        FORMAT: 'csv',
        QUERY: adql,
      });
      return await fetchWithCache(endpoint, cachePath, {
        refresh: true,
        timeoutMs,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody,
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`All TAP mirrors failed: ${lastErr?.message ?? lastErr}`);
}

async function fetchHygCsv(cacheDir, { refresh = false } = {}) {
  const cachePath = path.join(cacheDir, 'hyg-latest.csv');
  if (!refresh && fs.existsSync(cachePath)) {
    const cached = fs.readFileSync(cachePath, 'utf8');
    if (!isLikelyMarkupOrErrorPage(cached)) return cached;
  }
  let lastErr = null;
  for (const url of HYG_URLS) {
    try {
      return await fetchWithCache(url, cachePath, {
        decompressGzip: url.endsWith('.gz'),
        refresh: true,
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`All HYG download mirrors failed: ${lastErr?.message ?? lastErr}`);
}

async function fetchGaiaTapCsv({
  limit = 110_000,
  maxMag = 11.5,
  minParallax = 0.05,
  minSnr = 5,
  cacheDir,
  refresh = false,
}) {
  const safeLimit = Math.max(1, Math.min(500_000, Math.trunc(Number(limit) || 110_000)));
  const rawMaxMag = Number(maxMag);
  const safeMaxMag = Number.isFinite(rawMaxMag) ? Math.max(-5, Math.min(22, rawMaxMag)) : 11.5;
  const rawMinPlx = Number(minParallax);
  const safeMinPlx = Number.isFinite(rawMinPlx) ? Math.max(0.001, Math.min(1000, rawMinPlx)) : 0.05;
  const rawMinSnr = Number(minSnr);
  const safeMinSnr = Number.isFinite(rawMinSnr) ? Math.max(0, Math.min(1000, rawMinSnr)) : 5;
  const cachePath = cacheDir
    ? path.join(cacheDir, `gaia-dr3-top${safeLimit}-g${safeMaxMag}-snr${safeMinSnr}.csv`)
    : null;

  const adql = [
    `SELECT TOP ${safeLimit}`,
    'source_id, ra, dec, parallax, parallax_over_error, phot_g_mean_mag, bp_rp, teff_gspphot',
    'FROM gaiadr3.gaia_source',
    `WHERE parallax > ${safeMinPlx} AND parallax_over_error > ${safeMinSnr} AND phot_g_mean_mag <= ${safeMaxMag}`,
    'ORDER BY phot_g_mean_mag ASC',
  ].join(' ');
  return fetchTapPostWithMirrors(GAIA_TAP_ENDPOINTS, adql, cachePath, { refresh, timeoutMs: 180_000 });
}

async function fetchSimbadDistancesCsv(prefix, cachePath, { refresh = false } = {}) {
  const adql = [
    'SELECT i.id, m.dist, m.unit',
    'FROM ident AS i',
    'JOIN mesDistance AS m ON i.oidref = m.oidref',
    `WHERE i.id LIKE '${prefix}' AND m.dist IS NOT NULL`,
  ].join(' ');
  return fetchTapPostWithMirrors(SIMBAD_TAP_ENDPOINTS, adql, cachePath, { refresh, timeoutMs: 120_000 });
}

async function fetchOpenNgcO1Dataset(cacheDir, { refresh = false } = {}) {
  const ngcCsv = await fetchWithCache(
    OPENNGC_URLS.ngc,
    path.join(cacheDir, 'openngc-NGC.csv'),
    { refresh },
  );
  const addendumCsv = await fetchWithCache(
    OPENNGC_URLS.addendum,
    path.join(cacheDir, 'openngc-addendum.csv'),
    { refresh },
  );

  const distanceLookup = new Map();
  const simbadPrefixes = [
    { prefix: 'NGC %', file: 'simbad-dist-ngc.csv' },
    { prefix: 'IC %', file: 'simbad-dist-ic.csv' },
    { prefix: 'M %', file: 'simbad-dist-messier.csv' },
  ];
  for (const { prefix, file } of simbadPrefixes) {
    try {
      const csv = await fetchSimbadDistancesCsv(prefix, path.join(cacheDir, file), { refresh });
      parseSimbadDistanceCsv(csv, distanceLookup);
    } catch (err) {
      console.warn(`[warn] SIMBAD distance query for '${prefix}' failed: ${err.message}`);
    }
  }

  return { ngcCsv, addendumCsv, distanceLookup };
}

function parseOpenNgcO1Dataset({
  ngcCsv,
  addendumCsv,
  distanceLookup,
  packId = 'openngc',
  maxGalaxyMpc = 100,
  existingIds = null,
}) {
  const seenIds = new Set();
  const ngcMain = parseOpenNgcCsvRows(ngcCsv, {
    packId,
    startNodeIndex: 400_000,
    startIgSlot: 20_000,
    requireDistance: true,
    maxGalaxyMpc,
    includeClusters: true,
    distanceLookup,
    existingIds,
    seenIds,
  });
  const ngcAdd = parseOpenNgcCsvRows(addendumCsv, {
    packId,
    startNodeIndex: 400_000 + ngcMain.entities.filter((e) => e.scope === 'node').length,
    startIgSlot: 20_000 + ngcMain.entities.filter((e) => e.scope === 'intergalactic').length,
    requireDistance: true,
    maxGalaxyMpc,
    includeClusters: true,
    distanceLookup,
    existingIds,
    seenIds,
  });
  return {
    entities: [...ngcMain.entities, ...ngcAdd.entities],
    skipped: ngcMain.skipped + ngcAdd.skipped,
    duplicates: ngcMain.duplicates + ngcAdd.duplicates,
    skippedNoDistance: ngcMain.skippedNoDistance + ngcAdd.skippedNoDistance,
  };
}

function summarizeOpenNgcEntities(entities) {
  const counts = { galaxies: 0, nebulae: 0, supernovae: 0, clusters: 0 };
  for (const e of entities) {
    if (e.kind === 'galaxy') counts.galaxies += 1;
    else if (e.kind === 'nebula') counts.nebulae += 1;
    else if (e.kind === 'supernova') counts.supernovae += 1;
    else if (e.kind === 'star-system') counts.clusters += 1;
  }
  return counts;
}

async function runComboIngest({
  dbPath,
  cacheDir,
  refresh,
  dryRun,
  hygMaxMag = 8.4,
  targetTotalStars = 115_000,
  gaiaMaxMag = 11.5,
  minSnr = 5,
  maxGalaxyMpc = 100,
}) {
  const t0 = performance.now();
  const seedDir = path.resolve('public/catalog');
  const localSeed = convertLocalCatalogJsonToDbRecords(seedDir);
  const existingIds = collectNormalizedCatalogIds({
    entities: localSeed.entities,
    catalogStars: localSeed.catalogStars,
  });
  const starIndex = buildStarSpatialIndex(localSeed.catalogStars);

  // 1. HYG v3/v4 bright & named stars (110_000 .. 239_999)
  const hygCsv = await fetchHygCsv(cacheDir, { refresh });
  const hyg = parseHygCsvRows(hygCsv, {
    packId: 'hyg-v3',
    startIndex: 110_000,
    maxIndex: 239_999,
    maxMag: hygMaxMag,
    keepAllNamed: true,
    keepNearPc: 50,
    existingIds,
    existingStarIndex: starIndex,
  });

  // 2. Gaia DR3 Tier 2 deep precision stars (240_000 .. 399_999), deduped against seed + HYG
  const existingStarCount = localSeed.catalogStars.length + hyg.stars.length;
  const gaiaRemainingBudget = Math.max(20_000, targetTotalStars - existingStarCount);
  const gaiaTapLimit = Math.min(200_000, Math.round(gaiaRemainingBudget * 2.2));
  const gaiaCsv = await fetchGaiaTapCsv({
    limit: gaiaTapLimit,
    maxMag: gaiaMaxMag,
    minSnr,
    cacheDir,
    refresh,
  });
  const gaia = parseGaiaCsvRows(gaiaCsv, {
    packId: 'gaia-dr3',
    startIndex: 240_000,
    maxIndex: 399_999,
    limit: gaiaRemainingBudget,
    minSnr,
    existingIds,
    existingStarIndex: starIndex,
  });

  // 3. OpenNGC Option O1 (verified distances ONLY, zero artificial shells, deduped against seed)
  const { ngcCsv, addendumCsv, distanceLookup } = await fetchOpenNgcO1Dataset(cacheDir, { refresh });
  const openNgcRes = parseOpenNgcO1Dataset({
    ngcCsv,
    addendumCsv,
    distanceLookup,
    packId: 'openngc',
    maxGalaxyMpc,
    existingIds,
  });
  const openNgcEntities = openNgcRes.entities;
  const openNgcSummary = summarizeOpenNgcEntities(openNgcEntities);

  const summary = {
    ok: true,
    dryRun,
    source: 'combo',
    dbPath,
    packs: {
      localSeed: {
        stars: localSeed.catalogStars.length,
        entities: localSeed.entities.length,
      },
      hyg: {
        stars: hyg.stars.length,
        skipped: hyg.skipped,
        duplicates: hyg.duplicates,
      },
      gaiaDr3: {
        stars: gaia.stars.length,
        skipped: gaia.skipped,
        duplicates: gaia.duplicates,
      },
      openNgcO1: {
        ...openNgcSummary,
        totalEntities: openNgcEntities.length,
        distanceLookupKeys: distanceLookup.size,
        duplicatesWithSeed: openNgcRes.duplicates,
        skippedNoDistance: openNgcRes.skippedNoDistance,
      },
    },
  };

  if (dryRun) {
    return {
      ...summary,
      elapsedMs: Number((performance.now() - t0).toFixed(1)),
    };
  }

  const repo = new SqliteWorldRepository({ dbPath });
  try {
    await repo.upsertCatalogStarsBatch(localSeed.catalogStars, { replacePackId: 'cairn-real-world' });
    await repo.upsertEntitiesBatch(localSeed.entities, { replacePackId: 'cairn-real-world' });
    await repo.upsertCatalogStarsBatch(hyg.stars, { replacePackId: 'hyg-v3' });
    await repo.upsertCatalogStarsBatch(gaia.stars, { replacePackId: 'gaia-dr3' });
    await repo.upsertEntitiesBatch(openNgcEntities, { replacePackId: 'openngc' });

    const status = await repo.getStatus();
    try {
      repo.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint error if another reader holds a lock
    }
    const dbBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    return {
      ...summary,
      counts: status.counts,
      dbSizeMb: Number((dbBytes / (1024 * 1024)).toFixed(2)),
      elapsedMs: Number((performance.now() - t0).toFixed(1)),
    };
  } finally {
    repo.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const source = String(args.source ?? '').trim();
  const dbPath = path.resolve(String(args.db ?? 'data/cairn-world.sqlite'));
  const cacheDir = path.resolve(String(args['cache-dir'] ?? '.scratch/catalog-cache'));
  const packId = typeof args.pack === 'string' ? args.pack : undefined;
  const replacePack = Boolean(args['replace-pack']);
  const dryRun = Boolean(args['dry-run']);
  const refresh = Boolean(args.refresh);
  const limit = parseNumericArg(args, 'limit', 100_000, { min: 1, max: 500_000, integer: true });
  const maxMag = parseNumericArg(args, 'max-mag', 11.5, { min: -5, max: 22 });
  const minSnr = parseNumericArg(args, 'min-snr', 5, { min: 0, max: 1000 });
  const hygMaxMag = parseNumericArg(args, 'hyg-max-mag', 8.4, { min: -5, max: 22 });
  const targetTotalStars = parseNumericArg(args, 'target-stars', 115_000, { min: 1_000, max: 350_000, integer: true });
  const maxGalaxyMpc = parseNumericArg(args, 'max-mpc', 100, { min: 0.1, max: 1000 });
  const t0 = performance.now();

  if (!source) {
    console.error(
      'Usage: node tools/ingest-real-catalog.mjs --source <combo|local-seed|hyg|gaia-csv|gaia-tap|openngc-csv|openngc-o1> [--file <path>] [--db data/cairn-world.sqlite] [--cache-dir .scratch/catalog-cache] [--limit 100000] [--max-mag 11.5] [--min-snr 5] [--max-mpc 100] [--replace-pack] [--refresh] [--dry-run]',
    );
    process.exit(1);
  }

  if (source === 'combo') {
    const out = await runComboIngest({
      dbPath,
      cacheDir,
      refresh,
      dryRun,
      hygMaxMag,
      targetTotalStars,
      gaiaMaxMag: maxMag,
      minSnr,
      maxGalaxyMpc,
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  let starsToWrite = [];
  let entitiesToWrite = [];
  let skipped = 0;

  if (source === 'local-seed') {
    const catalogRoot = path.resolve(String(args.dir ?? 'public/catalog'));
    const res = convertLocalCatalogJsonToDbRecords(catalogRoot);
    starsToWrite = res.catalogStars;
    entitiesToWrite = res.entities;
  } else if (source === 'hyg') {
    const csv = args.file
      ? fs.readFileSync(path.resolve(String(args.file)), 'utf8')
      : await fetchHygCsv(cacheDir, { refresh });
    const res = parseHygCsvRows(csv, {
      packId: packId ?? 'hyg-v3',
      maxMag: parseNumericArg(args, 'max-mag', 8.5, { min: -5, max: 22 }),
      limit,
    });
    starsToWrite = res.stars;
    skipped = res.skipped;
  } else if (source === 'gaia-csv') {
    const file = path.resolve(String(args.file ?? ''));
    if (!args.file || !fs.existsSync(file)) {
      throw new Error(`Missing --file for gaia-csv: ${file}`);
    }
    const res = parseGaiaCsvRows(fs.readFileSync(file, 'utf8'), {
      packId: packId ?? 'gaia-dr3',
      startIndex: 240_000,
      maxIndex: 399_999,
      limit,
      minSnr,
    });
    starsToWrite = res.stars;
    skipped = res.skipped;
  } else if (source === 'gaia-tap') {
    const csv = await fetchGaiaTapCsv({ limit, maxMag, minSnr, cacheDir, refresh });
    const res = parseGaiaCsvRows(csv, {
      packId: packId ?? 'gaia-dr3',
      startIndex: 240_000,
      maxIndex: 399_999,
      limit,
      minSnr,
    });
    starsToWrite = res.stars;
    skipped = res.skipped;
  } else if (source === 'openngc-csv') {
    const file = path.resolve(String(args.file ?? ''));
    if (!args.file || !fs.existsSync(file)) {
      throw new Error(`Missing --file for openngc-csv: ${file}`);
    }
    const res = parseOpenNgcCsvRows(fs.readFileSync(file, 'utf8'), {
      packId: packId ?? 'openngc',
      requireDistance: Boolean(args['require-distance']),
      maxGalaxyMpc,
    });
    entitiesToWrite = res.entities;
    skipped = res.skipped;
  } else if (source === 'openngc-o1') {
    const localSeed = convertLocalCatalogJsonToDbRecords(path.resolve('public/catalog'));
    const existingIds = collectNormalizedCatalogIds({
      entities: localSeed.entities,
      catalogStars: localSeed.catalogStars,
    });
    const { ngcCsv, addendumCsv, distanceLookup } = await fetchOpenNgcO1Dataset(cacheDir, { refresh });
    const res = parseOpenNgcO1Dataset({
      ngcCsv,
      addendumCsv,
      distanceLookup,
      packId: packId ?? 'openngc',
      maxGalaxyMpc,
      existingIds,
    });
    entitiesToWrite = res.entities;
    skipped = res.skipped + res.skippedNoDistance + res.duplicates;
  } else {
    throw new Error(`Unknown --source '${source}'`);
  }

  const parseMs = performance.now() - t0;

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          source,
          starsParsed: starsToWrite.length,
          entitiesParsed: entitiesToWrite.length,
          skipped,
          elapsedMs: Number(parseMs.toFixed(1)),
        },
        null,
        2,
      ),
    );
    return;
  }

  const repo = new SqliteWorldRepository({ dbPath });
  try {
    let starsUpserted = 0;
    let entitiesUpserted = 0;
    if (starsToWrite.length > 0) {
      const res = await repo.upsertCatalogStarsBatch(starsToWrite, {
        replacePackId: replacePack ? (packId ?? starsToWrite[0].packId) : undefined,
      });
      starsUpserted = res.upserted;
    }
    if (entitiesToWrite.length > 0) {
      const res = await repo.upsertEntitiesBatch(entitiesToWrite, {
        replacePackId: replacePack ? (packId ?? entitiesToWrite[0].packId) : undefined,
      });
      entitiesUpserted = res.upserted;
    }
    const status = await repo.getStatus();
    const totalMs = performance.now() - t0;
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: false,
          source,
          dbPath,
          starsUpserted,
          entitiesUpserted,
          skipped,
          counts: status.counts,
          elapsedMs: Number(totalMs.toFixed(1)),
        },
        null,
        2,
      ),
    );
  } finally {
    repo.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
