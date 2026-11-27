#!/usr/bin/env node
/**
 * One-time / repeatable real-world astronomical catalog ingester into Cairn's portable SQLite DB
 * (`data/cairn-world.sqlite`). Supports:
 *   - `--source local-seed` : ingests Cairn's existing `public/catalog/` real-world chunks
 *   - `--source gaia-csv --file <path>` : parses local ESA Gaia DR3 CSV into `catalog_stars`
 *   - `--source gaia-tap` : fetches bright Gaia DR3 sample via ESA TAP ADQL and stores in `catalog_stars`
 *   - `--source openngc-csv --file <path>` : parses OpenNGC CSV into Layer 2 `entities`
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  convertLocalCatalogJsonToDbRecords,
  parseGaiaCsvRows,
  parseOpenNgcCsvRows,
} from '../server/catalog-ingest-helpers.mjs';
import { SqliteWorldRepository } from '../server/sqlite-repository.mjs';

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

async function fetchGaiaTapCsv({ limit = 100_000, maxMag = 12.5, minParallax = 0.05 }) {
  const safeLimit = Math.max(1, Math.min(500_000, Number(limit) || 100_000));
  const safeMaxMag = Number.isFinite(Number(maxMag)) ? Number(maxMag) : 12.5;
  const safeMinPlx = Number.isFinite(Number(minParallax)) ? Number(minParallax) : 0.05;
  const adql = [
    `SELECT TOP ${safeLimit}`,
    'source_id, ra, dec, parallax, phot_g_mean_mag, bp_rp, teff_gspphot',
    'FROM gaiadr3.gaia_source',
    `WHERE parallax > ${safeMinPlx} AND phot_g_mean_mag <= ${safeMaxMag}`,
    'ORDER BY phot_g_mean_mag ASC',
  ].join(' ');
  const url = `https://gea.esac.esa.int/tap-server/tap/sync?REQUEST=doQuery&LANG=ADQL&FORMAT=csv&QUERY=${encodeURIComponent(adql)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Gaia TAP request failed (${res.status} ${res.statusText})`);
  }
  return res.text();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const source = String(args.source ?? '').trim();
  const dbPath = path.resolve(String(args.db ?? 'data/cairn-world.sqlite'));
  const packId = typeof args.pack === 'string' ? args.pack : undefined;
  const replacePack = Boolean(args['replace-pack']);
  const dryRun = Boolean(args['dry-run']);
  const limit = args.limit !== undefined ? Number(args.limit) : 100_000;
  const maxMag = args['max-mag'] !== undefined ? Number(args['max-mag']) : 12.5;
  const t0 = performance.now();

  if (!source) {
    console.error(
      'Usage: node tools/ingest-real-catalog.mjs --source <local-seed|gaia-csv|gaia-tap|openngc-csv> [--file <path>] [--db data/cairn-world.sqlite] [--limit 100000] [--max-mag 12.5] [--replace-pack] [--dry-run]',
    );
    process.exit(1);
  }

  let starsToWrite = [];
  let entitiesToWrite = [];
  let skipped = 0;

  if (source === 'local-seed') {
    const catalogRoot = path.resolve(String(args.dir ?? 'public/catalog'));
    const res = convertLocalCatalogJsonToDbRecords(catalogRoot);
    starsToWrite = res.catalogStars;
    entitiesToWrite = res.entities;
  } else if (source === 'gaia-csv') {
    const file = path.resolve(String(args.file ?? ''));
    if (!args.file || !fs.existsSync(file)) {
      throw new Error(`Missing --file for gaia-csv: ${file}`);
    }
    const res = parseGaiaCsvRows(fs.readFileSync(file, 'utf8'), {
      packId: packId ?? 'gaia-dr3',
      limit,
    });
    starsToWrite = res.stars;
    skipped = res.skipped;
  } else if (source === 'gaia-tap') {
    const csv = await fetchGaiaTapCsv({ limit, maxMag });
    const res = parseGaiaCsvRows(csv, {
      packId: packId ?? 'gaia-dr3',
      limit,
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
    });
    entitiesToWrite = res.entities;
    skipped = res.skipped;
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
