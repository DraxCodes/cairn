// @ts-nocheck
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteWorldRepository, WORLD_SCHEMA_VERSION } from '../../../server/sqlite-repository.mjs';
import { createWorldApiHandler } from '../../../server/world-api.mjs';
import {
  buildStarSpatialIndex,
  collectNormalizedCatalogIds,
  convertLocalCatalogJsonToDbRecords,
  normalizeCatalogId,
  parseGaiaCsvRows,
  parseHygCsvRows,
  parseOpenNgcCsvRows,
  parseSimbadDistanceCsv,
} from '../../../server/catalog-ingest-helpers.mjs';
import { parseAddressOrThrow } from '../../frame/address';
import { writeGalaxyFrame, GALAXY_INSTANCE_FLOATS } from '../../render/galaxy-scene';
import { DEFAULT_SEED } from '../../state/url-state';
import { LY_M } from '../disc';
import { V2_GALAXY_TIER_STARS } from '../galaxy';
import { generateGalaxyV2, mergeGalaxyExternalNodes, V2_HOME_GALAXY_ADDRESS } from '../v2';
import { astroCoordToMilkyWayOffsetM } from '../catalog/coords';
import { resolveSystem } from '../authored';
import { v2NodeName, classifyNode } from '../v2';
import {
  ACTIVE_WORLD_CACHE,
  decodeCatalogStarsBinary,
  encodeCatalogStarsBinary,
  resetWorldStoreForTest,
  unpackStarIsLandmark,
  unpackStarSpectralClass,
} from './index';

afterEach(() => {
  resetWorldStoreForTest();
});

function makeSyntheticStars(count: number, startIdx: number = 110_000) {
  const specs = ['M', 'K', 'G', 'F', 'A', 'B', 'O'] as const;
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const sector = i % 3;
    const nodeIndex = startIdx + i;
    const ang = (i / Math.max(1, count)) * Math.PI * 2;
    const rad = (50 + (i % 15000)) * LY_M;
    rows.push({
      address: `v2/0.0.0.0.${sector}.${nodeIndex}`,
      galaxyAddress: 'v2/0.0.0.0',
      regionId: 'local-group',
      packId: 'gaia-dr3',
      source: 'gaia-dr3',
      sourceId: `1000${i}`,
      sector,
      nodeIndex,
      name: i < 5 ? `Alpha Test ${i}` : null,
      spectralClass: specs[i % specs.length],
      offsetM: { x: Math.cos(ang) * rad, y: ((i % 200) - 100) * LY_M, z: Math.sin(ang) * rad },
      color: [0.95, 0.88, 0.72],
      brightness: i < 5 ? 0.98 : 0.25 + ((i * 37) % 70) / 100,
      size: 0.85 + (i % 5) * 0.1,
      absMag: 2.5,
      appMag: i < 5 ? 1.5 : 8.5,
      distLy: rad / LY_M,
      raDeg: (i * 0.13) % 360,
      decDeg: ((i * 0.07) % 160) - 80,
      lDeg: 0,
      bDeg: 0,
      tempK: 5800,
      cell: { x: i % 10, y: 0, z: (i >> 3) % 10 },
      isLandmark: i < 5,
      meta: { source: 'test' },
    });
  }
  return rows;
}

describe('Option A Catalog DB, Binary Star Stream & Ingestion Helpers', () => {
  it('round-trips CSTR v1 binary buffer with Float64 galactic precision and bit-packed metadata', () => {
    const input = [
      {
        xM: 4.12345678901234e20,
        yM: -1.98765432109876e19,
        zM: 2.55555555555555e20,
        sector: 2,
        nodeIndex: 123456,
        brightness: 0.91,
        size: 1.4,
        r: 0.76,
        g: 0.88,
        b: 1.0,
        isLandmark: true,
        spectralClass: 'O' as const,
      },
      {
        xM: -3.25e17,
        yM: 8.1e16,
        zM: 1.4e17,
        sector: 0,
        nodeIndex: 123457,
        brightness: 0.32,
        size: 0.75,
        r: 1.0,
        g: 0.62,
        b: 0.42,
        isLandmark: false,
        spectralClass: 'M' as const,
      },
    ];

    const encoded = encodeCatalogStarsBinary(input);
    expect(encoded.byteLength).toBe(16 + 2 * 48);
    const decoded = decodeCatalogStarsBinary('v2/0.0.0.0', encoded);
    expect(decoded.count).toBe(2);
    expect(decoded.x[0]).toBe(input[0].xM);
    expect(decoded.y[0]).toBe(input[0].yM);
    expect(decoded.z[0]).toBe(input[0].zM);
    expect(decoded.sector[0]).toBe(2);
    expect(decoded.nodeIndex[0]).toBe(123456);
    expect(decoded.brightness[0]).toBeCloseTo(0.91, 5);
    expect(unpackStarIsLandmark(decoded.flags[0])).toBe(true);
    expect(unpackStarSpectralClass(decoded.flags[0])).toBe('O');
    expect(unpackStarIsLandmark(decoded.flags[1])).toBe(false);
    expect(unpackStarSpectralClass(decoded.flags[1])).toBe('M');
  });

  it('migrates SQLite to v2, batch-upserts 50,000 stars quickly, and streams/searches them', async () => {
    const repo = new SqliteWorldRepository({ dbPath: ':memory:' });
    try {
      const stars = makeSyntheticStars(50_000);
      const tInsert0 = performance.now();
      const up = await repo.upsertCatalogStarsBatch(stars);
      const insertMs = performance.now() - tInsert0;
      expect(up.upserted).toBe(50_000);
      expect(insertMs).toBeLessThan(10_000);

      const status = await repo.getStatus();
      expect(status.schemaVersion).toBe(WORLD_SCHEMA_VERSION);
      expect(status.counts.catalogStars).toBe(50_000);

      const tBin0 = performance.now();
      const bin = await repo.queryCatalogStarsBinary('v2/0.0.0.0', { limit: 50_000 });
      const binMs = performance.now() - tBin0;
      expect(bin.byteLength).toBe(16 + 50_000 * 48);
      expect(binMs).toBeLessThan(2_000);

      const decoded = decodeCatalogStarsBinary('v2/0.0.0.0', bin);
      expect(decoded.count).toBe(50_000);
      expect(unpackStarIsLandmark(decoded.flags[0])).toBe(true);

      const found = await repo.searchCatalogStars('Alpha Test 3', { galaxyAddress: 'v2/0.0.0.0' });
      expect(found.length).toBe(1);
      expect(found[0].address).toBe('v2/0.0.0.0.0.110003');

      const byAddr = await repo.getCatalogStarByAddress('v2/0.0.0.0.0.110003');
      expect(byAddr?.name).toBe('Alpha Test 3');

      // replacePackId idempotently replaces pack
      const replaceRes = await repo.upsertCatalogStarsBatch(stars.slice(0, 100), {
        replacePackId: 'gaia-dr3',
      });
      expect(replaceRes.upserted).toBe(100);
      const statusAfter = await repo.getStatus();
      expect(statusAfter.counts.catalogStars).toBe(100);

      console.info(
        `[catalog-stars benchmark] 50k SQLite batch insert: ${insertMs.toFixed(1)} ms | 50k CSTR binary encode (${(bin.byteLength / (1024 * 1024)).toFixed(2)} MB): ${binMs.toFixed(1)} ms`,
      );
    } finally {
      repo.close();
    }
  });

  it('serves /galaxy-stars.bin, /catalog-star, /catalog-stars/search, and /catalog-stars/batch over HTTP handler', async () => {
    const repo = new SqliteWorldRepository({ dbPath: ':memory:' });
    const handler = createWorldApiHandler(repo, { allowLoopbackWithoutToken: true });

    const invoke = (method: string, urlPath: string, body?: unknown) =>
      new Promise<{ statusCode: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const rawBody = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
        const listeners: Record<string, Function[]> = {};
        const req: any = {
          method,
          url: urlPath,
          headers: { host: '127.0.0.1:5173', 'content-type': 'application/json' },
          on(ev: string, cb: Function) {
            (listeners[ev] ??= []).push(cb);
            if (ev === 'end') {
              queueMicrotask(() => {
                if (rawBody) {
                  for (const fn of listeners.data ?? []) fn(rawBody);
                }
                for (const fn of listeners.end ?? []) fn();
              });
            }
            return req;
          },
          destroy() {},
        };
        const outHeaders: Record<string, string> = {};
        const res: any = {
          statusCode: 200,
          setHeader(k: string, v: string) {
            outHeaders[k.toLowerCase()] = v;
          },
          end(chunk?: any) {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
            resolve({ statusCode: res.statusCode, headers: outHeaders, body: Buffer.concat(chunks) });
          },
        };
        handler(req, res, () => resolve({ statusCode: 404, headers: outHeaders, body: Buffer.alloc(0) })).catch(
          reject,
        );
      });

    try {
      const sample = makeSyntheticStars(50);
      const putRes = await invoke('POST', '/catalog-stars/batch', {
        packId: 'gaia-dr3',
        replacePack: true,
        stars: sample,
      });
      expect(putRes.statusCode).toBe(200);
      expect(JSON.parse(putRes.body.toString('utf8')).upserted).toBe(50);

      const binRes = await invoke('GET', '/galaxy-stars.bin?address=v2%2F0.0.0.0&limit=100');
      expect(binRes.statusCode).toBe(200);
      expect(binRes.headers['content-type']).toContain('application/octet-stream');
      const decoded = decodeCatalogStarsBinary('v2/0.0.0.0', binRes.body);
      expect(decoded.count).toBe(50);

      const detailRes = await invoke('GET', '/catalog-star?address=v2%2F0.0.0.0.0.110000');
      expect(JSON.parse(detailRes.body.toString('utf8')).star.name).toBe('Alpha Test 0');

      const searchRes = await invoke('GET', '/catalog-stars/search?q=Alpha%20Test&galaxy=v2%2F0.0.0.0');
      expect(JSON.parse(searchRes.body.toString('utf8')).stars.length).toBe(5);
    } finally {
      repo.close();
    }
  });

  it('merges and packs 50,000 binary catalog stars into galaxy frames without 4096 truncation', () => {
    const sample = makeSyntheticStars(50_000);
    const encoded = encodeCatalogStarsBinary(
      sample.map((s) => ({
        xM: s.offsetM.x,
        yM: s.offsetM.y,
        zM: s.offsetM.z,
        sector: s.sector,
        nodeIndex: s.nodeIndex,
        brightness: s.brightness,
        size: s.size,
        r: s.color[0],
        g: s.color[1],
        b: s.color[2],
        isLandmark: s.isLandmark,
        spectralClass: s.spectralClass,
      })),
    );
    const decoded = decodeCatalogStarsBinary('v2/0.0.0.0', encoded);
    ACTIVE_WORLD_CACHE.setGalaxyCatalogStars('v2/0.0.0.0', decoded);

    const base = generateGalaxyV2(DEFAULT_SEED, V2_HOME_GALAXY_ADDRESS, 'rich');
    const merged = mergeGalaxyExternalNodes(base, V2_HOME_GALAXY_ADDRESS, DEFAULT_SEED);
    expect(merged.stars.length).toBe(base.stars.length + 50_000);

    // Dynamic capacity writeGalaxyFrame packs every single star when buffer is sized appropriately
    const out = new Float32Array((merged.stars.length + 128) * GALAXY_INSTANCE_FLOATS);
    const frame = writeGalaxyFrame(
      out,
      merged,
      'rich',
      { x: 0, y: 0, z: 0, yaw: 0, pitch: 0.25 },
      LY_M,
      1080,
      16 / 9,
      { lod: 0, contrast: 1, fit: 1, resolved: 1 },
    );
    expect(frame.count).toBeGreaterThan(1 + V2_GALAXY_TIER_STARS.rich.disc + 4096);

    // O(1) taxonomy / lazy spectral StarSystem / cached name resolution
    const probeAddr = parseAddressOrThrow('v2/0.0.0.0.0.110000');
    expect(classifyNode(DEFAULT_SEED, probeAddr)).toBe('star-system');
    const sys = resolveSystem(DEFAULT_SEED, probeAddr);
    expect(sys.planets.length).toBeGreaterThan(0);
    expect(v2NodeName(DEFAULT_SEED, probeAddr, 'star-system')).not.toBe('Sol');
  });

  it('parses Gaia DR3 CSV, OpenNGC semicolon CSV, and local public/catalog seed accurately', () => {
    const gaiaCsv = [
      'source_id,ra,dec,parallax,phot_g_mean_mag,bp_rp,teff_gspphot,name',
      '4472832130942575872,269.452,-12.0,546.97,9.54,2.8,3050,Barnard Star',
      '123456789,101.287,-16.716,379.21,-1.46,0.01,9940,Sirius',
      '999999999,10.0,10.0,-0.5,11.0,0.8,5500,InvalidNegPlx',
    ].join('\n');

    const { stars, skipped } = parseGaiaCsvRows(gaiaCsv);
    expect(stars.length).toBe(2);
    expect(skipped).toBe(1);

    const expectedOffset = astroCoordToMilkyWayOffsetM({
      equatorial: { raDeg: 101.287, decDeg: -16.716, distanceLy: (1000 / 379.21) * (3.085677581491367e16 / 9.4607304725808e15) },
    });
    const relErr =
      Math.hypot(
        stars[1].offsetM.x - expectedOffset.x,
        stars[1].offsetM.y - expectedOffset.y,
        stars[1].offsetM.z - expectedOffset.z,
      ) / Math.hypot(expectedOffset.x, expectedOffset.y, expectedOffset.z);
    expect(relErr).toBeLessThan(1e-6);

    const openNgcCsv = [
      'Name;Type;RA;Dec;Const;MajAx;MinAx;PA;B-Mag;V-Mag;J-Mag;H-Mag;K-Mag;Dist;Common names',
      'M 42;HII;05:35:17.3;-05:23:28;Ori;65.0;60.0;;;;;;;0.000412;Orion Nebula',
      'NGC 0224;G;00:42:44.3;+41:16:09;And;177.8;69.6;35;;3.44;;;;0.78;Andromeda Galaxy',
    ].join('\n');

    const ngc = parseOpenNgcCsvRows(openNgcCsv);
    expect(ngc.entities.length).toBe(2);
    expect(ngc.entities[0].kind).toBe('nebula');
    expect(ngc.entities[0].scope).toBe('node');
    expect(ngc.entities[1].kind).toBe('galaxy');
    expect(ngc.entities[1].scope).toBe('intergalactic');

    const localSeed = convertLocalCatalogJsonToDbRecords(path.resolve('public/catalog'));
    expect(localSeed.entities.length).toBeGreaterThan(5);
    expect(localSeed.catalogStars.length).toBeGreaterThan(0);
  });

  it('parses HYG stars (hours RA, pc sentinel, B-V temp), enforces Gaia SNR, and dedupes across sources', () => {
    const hygCsv = [
      'id,hip,hd,hr,gl,bf,proper,ra,dec,dist,mag,absmag,spect,ci,con',
      '0,,,,,,Sol,0,0,0,-26.7,4.85,G2V,0.656,',
      '1,32349,48915,2491,Gl 244A,9Alp CMa,Sirius,6.752477,-16.716116,2.6371,-1.44,1.45,A0m...,0.009,CMa',
      '2,69673,124897,5340,,16Alp Boo,Arcturus,14.261021,19.182409,11.2575,-0.05,-0.31,K2IIIp,1.239,Boo',
      '3,11767,8890,424,,1Alp UMi,Polaris,2.530301,89.264109,132.626,1.97,-3.64,F7:Ib-IIv,0.636,UMi',
      '4,999999,,,,,,GhostStar,10.0,10.0,100000,5.0,0.0,G2V,0.65,Leo',
    ].join('\n');

    // Existing Sirius in seed deduplicates Sirius from HYG, while Sol & GhostStar (dist >= 100000) skip.
    const existingIds = collectNormalizedCatalogIds({
      catalogStars: [{ name: 'Sirius', sourceId: 'sirius', meta: { catalogIds: ['HIP 32349'] } }],
    });
    const hygRes = parseHygCsvRows(hygCsv, { existingIds });
    expect(hygRes.stars.length).toBe(2);
    expect(hygRes.duplicates).toBe(1);
    expect(hygRes.skipped).toBe(2);
    expect(hygRes.stars[0].name).toBe('Arcturus');
    expect(hygRes.stars[0].raDeg).toBeCloseTo(14.261021 * 15, 3);
    expect(hygRes.stars[0].spectralClass).toBe('K');
    expect(hygRes.stars[1].name).toBe('Polaris');
    expect(hygRes.stars[1].isLandmark).toBe(true);

    // Gaia SNR filter + spatial deduplication against Arcturus (HIP 69673)
    const starIndex = buildStarSpatialIndex(hygRes.stars);
    const gaiaCsv = [
      'source_id,ra,dec,parallax,parallax_over_error,phot_g_mean_mag,bp_rp,teff_gspphot',
      `101,${14.261021 * 15},19.182409,88.83,220.0,0.1,1.3,4300`,
      '102,180.0,45.0,10.0,2.5,9.0,0.8,5600',
      '103,182.0,-30.0,12.5,45.0,9.2,0.55,6100',
    ].join('\n');
    const gaiaRes = parseGaiaCsvRows(gaiaCsv, {
      startIndex: 240_000,
      minSnr: 5,
      existingIds,
      existingStarIndex: starIndex,
    });
    expect(gaiaRes.duplicates).toBe(1); // Arcturus spatial duplicate caught!
    expect(gaiaRes.skipped).toBe(1); // SNR 2.5 <= 5 filtered!
    expect(gaiaRes.stars.length).toBe(1);
    expect(gaiaRes.stars[0].nodeIndex).toBe(240_000);
  });

  it('enforces OpenNGC Option O1 verified distances only, SIMBAD lookup, morphology, and seed dedupe', () => {
    expect(normalizeCatalogId('NGC 0224')).toBe('NGC224');
    expect(normalizeCatalogId('M 042')).toBe('M42');

    const simbadCsv = [
      'id,dist,unit',
      'M  87,16.4,Mpc',
      'NGC 6853,417,pc',
      'NGC 6210,2.04,kpc',
    ].join('\n');
    const distanceLookup = parseSimbadDistanceCsv(simbadCsv);
    expect(distanceLookup.get('M87')?.distMpc).toBeCloseTo(16.4, 3);
    expect(distanceLookup.get('NGC6853')?.distLy).toBeCloseTo(417 * 3.261563777, 1);

    const openNgcCsv = [
      'Name;Type;RA;Dec;Const;MajAx;Hubble;M;NGC;IC;Common names',
      'NGC 0224;G;00:42:44.3;+41:16:09;And;177.8;Sb;31;224;;Andromeda Galaxy',
      'NGC 1300;G;03:19:41.1;-19:24:40;Eri;6.2;SBbc;;1300;;',
      'NGC 4486;G;12:30:49.4;+12:23:28;Vir;7.2;E0;87;4486;;',
      'NGC 6853;PN;19:59:36.3;+22:43:16;Vul;8.0;;27;6853;;Dumbbell Nebula',
      'NGC 6210;PN;16:44:29.5;+23:47:59;Her;0.33;;;6210;;Turtle Nebula',
      'NGC 9999;G;01:00:00.0;+10:00:00;Psc;2.0;Sc;;9999;;NoDistanceGalaxy',
    ].join('\n');

    // Mark NGC 224 and M 87 as already present in local-seed, and supply NGC 1300 in distanceLookup
    distanceLookup.set('NGC1300', { distMpc: 18.8, distLy: 18.8e6 * 3.26156, source: 'test' });
    const existingIds = new Set(['NGC224', 'M87']);

    const out = parseOpenNgcCsvRows(openNgcCsv, {
      requireDistance: true,
      distanceLookup,
      existingIds,
    });
    expect(out.duplicates).toBe(2); // NGC 0224 & NGC 4486 (alias M 87) deduplicated!
    expect(out.skippedNoDistance).toBe(1); // NGC 9999 skipped (NO artificial 12 Mpc shell!)
    expect(out.entities.length).toBe(3);

    const ngc1300 = out.entities.find((e) => e.id === 'openngc-ngc-1300');
    expect(ngc1300?.kind).toBe('galaxy');
    expect(ngc1300?.payload?.galaxyRecipe?.morphology).toBe('barred-spiral');

    const dumbbell = out.entities.find((e) => e.id === 'openngc-ngc-6853');
    expect(dumbbell?.kind).toBe('nebula');
    expect(dumbbell?.payload?.nebulaRecipe?.morphology).toBe('planetary');
  });
});
