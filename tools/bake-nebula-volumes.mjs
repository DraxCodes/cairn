#!/usr/bin/env node
/**
 * Bulk offline baker CLI for `.cvol` v1 hybrid volumetric nebula assets.
 *
 * Usage:
 *   node tools/bake-nebula-volumes.mjs [--manifest tools/nebula-bake-manifest.json] [--only b33-horsehead] [--redownload]
 *
 * Downloads remote source imagery into gitignored `.scratch/nebula-sources/` (or reads local
 * files), decodes linear RGB via `playwright-core`, runs star suppression + emission/dust
 * decomposition + 3D depth lifting, and writes gzip-compressed `.cvol` files.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const CVOL_MAGIC = 0x4c4f5643;
const CVOL_VERSION = 1;
const CVOL_HEADER_BYTES = 48;
const CVOL_FLAG_DETAIL_SHEET = 1;
const CVOL_FLAG_GZIP_PAYLOAD = 4;

const SOURCE_CACHE_DIR = path.resolve('.scratch/nebula-sources');

function parseArgs(argv) {
  const opts = {
    manifest: 'tools/nebula-bake-manifest.json',
    only: null,
    redownload: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--manifest' && argv[i + 1]) {
      opts.manifest = argv[++i];
    } else if (arg === '--only' && argv[i + 1]) {
      opts.only = argv[++i];
    } else if (arg === '--redownload') {
      opts.redownload = true;
    }
  }
  return opts;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hash3(ix, iy, iz) {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(iz, 2147483647);
  n = (n ^ (n >>> 13)) | 0;
  n = Math.imul(n, 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function valueNoise3(x, y, z) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);

  const n000 = hash3(ix, iy, iz);
  const n100 = hash3(ix + 1, iy, iz);
  const n010 = hash3(ix, iy + 1, iz);
  const n110 = hash3(ix + 1, iy + 1, iz);
  const n001 = hash3(ix, iy, iz + 1);
  const n101 = hash3(ix + 1, iy, iz + 1);
  const n011 = hash3(ix, iy + 1, iz + 1);
  const n111 = hash3(ix + 1, iy + 1, iz + 1);

  const nx00 = n000 + (n100 - n000) * ux;
  const nx10 = n010 + (n110 - n010) * ux;
  const nx01 = n001 + (n101 - n001) * ux;
  const nx11 = n011 + (n111 - n011) * ux;

  const nxy0 = nx00 + (nx10 - nx00) * uy;
  const nxy1 = nx01 + (nx11 - nx01) * uy;
  return nxy0 + (nxy1 - nxy0) * uz;
}

function fbm3(x, y, z) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  for (let o = 0; o < 3; o += 1) {
    sum += amp * valueNoise3(x * freq, y * freq, z * freq);
    freq *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

async function resolveSourceFile(entry, force) {
  if (entry.sourcePath) {
    return path.resolve(entry.sourcePath);
  }
  await fs.mkdir(SOURCE_CACHE_DIR, { recursive: true });
  const urlObj = new URL(entry.sourceUrl);
  const ext = path.extname(urlObj.pathname) || '.jpg';
  const cachedPath = path.join(SOURCE_CACHE_DIR, `${entry.id}${ext}`);
  if (!force) {
    try {
      const stat = await fs.stat(cachedPath);
      if (stat.size > 1024) {
        return cachedPath;
      }
    } catch {
      // Cache miss: download below.
    }
  }
  console.log(`[bake] downloading ${entry.id} <- ${entry.sourceUrl}`);
  const res = await fetch(entry.sourceUrl, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${entry.sourceUrl}`);
  }
  const ctype = res.headers.get('content-type') || '';
  if (!ctype.startsWith('image/')) {
    throw new Error(`Expected image/* response for ${entry.sourceUrl}, got "${ctype}"`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(cachedPath, buf);
  console.log(`[bake] cached ${(buf.byteLength / 1024).toFixed(0)} KB -> ${path.relative(process.cwd(), cachedPath)}`);
  return cachedPath;
}

async function decodeImageLinear(browser, filePath, targetW, targetH, entry) {
  const buf = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;

  const page = await browser.newPage({ viewport: { width: 64, height: 64 } });
  try {
    const rgba = await page.evaluate(
      async ({ url, w, h, crop, rotateDeg }) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const sw = img.naturalWidth;
        const sh = img.naturalHeight;
        const [cx0, cy0, cx1, cy1] = crop ?? [0, 0, 1, 1];
        const sx = Math.round(cx0 * sw);
        const sy = Math.round(cy0 * sh);
        const sWidth = Math.max(1, Math.round((cx1 - cx0) * sw));
        const sHeight = Math.max(1, Math.round((cy1 - cy0) * sh));

        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        if (rotateDeg) {
          ctx.translate(w / 2, h / 2);
          ctx.rotate((rotateDeg * Math.PI) / 180);
          ctx.drawImage(img, sx, sy, sWidth, sHeight, -w / 2, -h / 2, w, h);
        } else {
          ctx.drawImage(img, sx, sy, sWidth, sHeight, 0, 0, w, h);
        }
        return Array.from(ctx.getImageData(0, 0, w, h).data);
      },
      { url: dataUrl, w: targetW, h: targetH, crop: entry.crop ?? null, rotateDeg: entry.rotateDeg ?? 0 },
    );

    const n = targetW * targetH;
    const lin = new Float32Array(n * 3);
    for (let i = 0; i < n; i += 1) {
      lin[i * 3] = srgbToLinear(rgba[i * 4] / 255);
      lin[i * 3 + 1] = srgbToLinear(rgba[i * 4 + 1] / 255);
      lin[i * 3 + 2] = srgbToLinear(rgba[i * 4 + 2] / 255);
    }
    return lin;
  } finally {
    await page.close();
  }
}

/**
 * Strip sharp compact point-source stars using ring median comparisons so stars never smear
 * into rods when orbiting 3D nebula volumes.
 */
function suppressPointStars(lin, w, h) {
  const work = new Float32Array(lin);
  const dirs = [
    [1, 0], [0.707, 0.707], [0, 1], [-0.707, 0.707],
    [-1, 0], [-0.707, -0.707], [0, -1], [0.707, -0.707],
  ];
  const lumArr = new Float64Array(8);
  const idxArr = new Int32Array(8);

  const runRingPass = (radius, ratioThresh, addThresh) => {
    const next = new Float32Array(work);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let count = 0;
        for (let d = 0; d < 8; d += 1) {
          const sx = clamp(Math.round(x + dirs[d][0] * radius), 0, w - 1);
          const sy = clamp(Math.round(y + dirs[d][1] * radius), 0, h - 1);
          const si = (sy * w + sx) * 3;
          lumArr[count] = 0.2126 * work[si] + 0.7152 * work[si + 1] + 0.0722 * work[si + 2];
          idxArr[count] = si;
          count += 1;
        }
        // Simple sort of 8 indices by ring luminance to exclude neighbor stars cleanly.
        const order = [0, 1, 2, 3, 4, 5, 6, 7];
        order.sort((a, b) => lumArr[a] - lumArr[b]);
        const ring75 = lumArr[order[5]];
        const ringMedian = (lumArr[order[2]] + lumArr[order[3]] + lumArr[order[4]]) / 3;

        const ci = (y * w + x) * 3;
        const cLum = 0.2126 * work[ci] + 0.7152 * work[ci + 1] + 0.0722 * work[ci + 2];
        if (cLum > ring75 * ratioThresh + addThresh) {
          let sr = 0;
          let sg = 0;
          let sb = 0;
          for (let k = 1; k <= 4; k += 1) {
            const si = idxArr[order[k]];
            sr += work[si];
            sg += work[si + 1];
            sb += work[si + 2];
          }
          const blend = clamp((cLum - (ringMedian * ratioThresh + addThresh)) / Math.max(cLum, 0.05), 0, 1);
          const k = 0.25;
          next[ci] = work[ci] * (1 - blend) + sr * k * blend;
          next[ci + 1] = work[ci + 1] * (1 - blend) + sg * k * blend;
          next[ci + 2] = work[ci + 2] * (1 - blend) + sb * k * blend;
        }
      }
    }
    work.set(next);
  };

  runRingPass(13, 2.05, 0.08);
  runRingPass(7, 1.75, 0.045);
  runRingPass(4, 1.50, 0.025);
  runRingPass(2, 1.35, 0.015);
  return work;
}

/**
 * Separable horizontal+vertical box blur (approximates smooth Gaussian envelope in O(N)).
 */
function boxBlurScalar(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  const inv = 1 / (radius * 2 + 1);

  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    let acc = src[row] * (radius + 1);
    for (let dx = 1; dx <= radius; dx += 1) {
      acc += src[row + Math.min(dx, w - 1)];
    }
    for (let x = 0; x < w; x += 1) {
      tmp[row + x] = acc * inv;
      const addX = Math.min(w - 1, x + radius + 1);
      const subX = Math.max(0, x - radius);
      acc += src[row + addX] - src[row + subX];
    }
  }

  for (let x = 0; x < w; x += 1) {
    let acc = tmp[x] * (radius + 1);
    for (let dy = 1; dy <= radius; dy += 1) {
      acc += tmp[Math.min(dy, h - 1) * w + x];
    }
    for (let y = 0; y < h; y += 1) {
      dst[y * w + x] = acc * inv;
      const addY = Math.min(h - 1, y + radius + 1);
      const subY = Math.max(0, y - radius);
      acc += tmp[addY * w + x] - tmp[subY * w + x];
    }
  }
  return dst;
}

function estimatePerimeterSkyFloor(lin, w, h) {
  const rs = [];
  const gs = [];
  const bs = [];
  const margin = 8;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      if (x >= margin && x < w - margin && y >= margin && y < h - margin) continue;
      const i = (y * w + x) * 3;
      rs.push(lin[i]);
      gs.push(lin[i + 1]);
      bs.push(lin[i + 2]);
    }
  }
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const idx = Math.floor(rs.length * 0.18);
  return [rs[idx] ?? 0, gs[idx] ?? 0, bs[idx] ?? 0];
}

function buildDetailField(linStarFree, w, h, depthProfile) {
  const [skyR, skyG, skyB] = estimatePerimeterSkyFloor(linStarFree, w, h);
  const n = w * h;
  const emitLin = new Float32Array(n * 3);
  const maxChan = new Float32Array(n);
  const edgeMask = new Float32Array(n);

  for (let y = 0; y < h; y += 1) {
    const ny = 1 - ((y + 0.5) / h) * 2;
    for (let x = 0; x < w; x += 1) {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const p = y * w + x;
      const i = p * 3;

      const perturb = (fbm3(nx * 2.1 + 3.1, ny * 2.1 - 1.7, 0.5) - 0.5) * 0.24;
      const edgeDist = Math.hypot(nx, ny) * 0.80 + Math.max(Math.abs(nx), Math.abs(ny)) * 0.22 + perturb;
      const feather = smoothstep(0.96, 0.60, edgeDist);
      edgeMask[p] = feather;

      const r = Math.max(0, linStarFree[i] - skyR * 0.88) * feather;
      const g = Math.max(0, linStarFree[i + 1] - skyG * 0.88) * feather;
      const b = Math.max(0, linStarFree[i + 2] - skyB * 0.88) * feather;
      emitLin[i] = r;
      emitLin[i + 1] = g;
      emitLin[i + 2] = b;
      maxChan[p] = Math.max(r, Math.max(g, b));
    }
  }

  const envTight = boxBlurScalar(maxChan, w, h, 24);
  const envWide = boxBlurScalar(envTight, w, h, 48);

  const detailRgba = new Uint8Array(n * 4);
  const dustFloat = new Float32Array(n);

  for (let y = 0; y < h; y += 1) {
    const ny = 1 - ((y + 0.5) / h) * 2;
    for (let x = 0; x < w; x += 1) {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const p = y * w + x;
      const i = p * 3;
      const r = emitLin[i];
      const g = emitLin[i + 1];
      const b = emitLin[i + 2];
      const L = maxChan[p];
      const env = Math.max(envTight[p], envWide[p] * 0.85);

      // Dark absorption pillars/cliffs carving into bright surrounding emission.
      const deficit = clamp((env - L) / Math.max(env, 0.04), 0, 1);
      let dust = smoothstep(0.16, 0.68, deficit) * smoothstep(0.016, 0.12, env) * edgeMask[p];

      if (depthProfile === 'ionization-wall') {
        // Dense southern dark molecular wall blocking background stars without snuffing out blue reflection NGC 2023.
        const cliffNoise = fbm3(nx * 2.4 + 1.2, ny * 2.4, 2.3);
        const lowLuminance = smoothstep(0.14, 0.02, L);
        const notBlueRefl = smoothstep(0.12, 0.02, b - r * 0.85);
        const shelfBand = smoothstep(0.06, -0.45, ny + (cliffNoise - 0.5) * 0.24);
        dust = Math.max(dust, shelfBand * 0.88 * lowLuminance * notBlueRefl * edgeMask[p]);
      } else if (depthProfile === 'pillars-front') {
        dust = Math.max(dust, smoothstep(0.20, 0.72, deficit) * 1.18 * edgeMask[p]);
      }

      dustFloat[p] = clamp(dust, 0, 1);

      // Encode inverse-calibrated `pow(x, 1/1.85)` so `calibrate_nebula_swatch` recovers exact linear radiance with smooth shadows.
      const invGamma = 1 / 1.85;
      detailRgba[p * 4] = Math.round(Math.pow(clamp(r, 0, 1), invGamma) * 255);
      detailRgba[p * 4 + 1] = Math.round(Math.pow(clamp(g, 0, 1), invGamma) * 255);
      detailRgba[p * 4 + 2] = Math.round(Math.pow(clamp(b, 0, 1), invGamma) * 255);
      detailRgba[p * 4 + 3] = Math.round(dustFloat[p] * 255);
    }
  }

  return { emitLin, dustFloat, detailRgba };
}

function liftToVolume3D(emitLin, dustFloat, detW, detH, volW, volH, volD, depthProfile) {
  // Downsample emission and dust cleanly to `volW x volH` slice anchors.
  const slabE = new Float32Array(volW * volH * 3);
  const slabD = new Float32Array(volW * volH);

  for (let vy = 0; vy < volH; vy += 1) {
    const y0 = Math.floor((vy * detH) / volH);
    const y1 = Math.max(y0 + 1, Math.floor(((vy + 1) * detH) / volH));
    for (let vx = 0; vx < volW; vx += 1) {
      const x0 = Math.floor((vx * detW) / volW);
      const x1 = Math.max(x0 + 1, Math.floor(((vx + 1) * detW) / volW));
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sd = 0;
      let count = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        const row = yy * detW;
        for (let xx = x0; xx < x1; xx += 1) {
          const p = row + xx;
          sr += emitLin[p * 3];
          sg += emitLin[p * 3 + 1];
          sb += emitLin[p * 3 + 2];
          sd += dustFloat[p];
          count += 1;
        }
      }
      const outIdx = vy * volW + vx;
      slabE[outIdx * 3] = sr / count;
      slabE[outIdx * 3 + 1] = sg / count;
      slabE[outIdx * 3 + 2] = sb / count;
      slabD[outIdx] = sd / count;
    }
  }

  const volData = new Uint8Array(volW * volH * volD * 4);
  const invGamma = 1 / 1.85;

  for (let vz = 0; vz < volD; vz += 1) {
    const nz = ((vz + 0.5) / volD) * 2 - 1; // -1 (back) .. +1 (front)
    const fadeZ = smoothstep(0.99, 0.74, Math.abs(nz));
    for (let vy = 0; vy < volH; vy += 1) {
      const ny = 1 - ((vy + 0.5) / volH) * 2;
      const fadeY = smoothstep(0.99, 0.80, Math.abs(ny));
      for (let vx = 0; vx < volW; vx += 1) {
        const nx = ((vx + 0.5) / volW) * 2 - 1;
        const fadeX = smoothstep(0.99, 0.80, Math.abs(nx));
        const edgeFade = fadeX * fadeY * fadeZ;

        const baseIdx = vy * volW + vx;
        const er = slabE[baseIdx * 3];
        const eg = slabE[baseIdx * 3 + 1];
        const eb = slabE[baseIdx * 3 + 2];
        const dv = slabD[baseIdx];

        const turbulence = fbm3(nx * 2.4 + 5.7, ny * 2.4 - 2.3, nz * 2.0 + 1.9);
        const zWarp = nz + (turbulence - 0.5) * 0.18;

        let zEmitCenter = -0.10;
        let zEmitSigma = 0.095;
        let zDustCenter = 0.22;
        let zDustSigma = 0.095;

        if (depthProfile === 'ionization-wall') {
          const bluePocket = clamp((eb - er * 0.75) * 3.8, 0, 1);
          const brightActive = clamp(Math.max(er, eg, eb) * 2.4, 0, 1);
          // Background H-alpha curtain sits cleanly behind while NGC 2023 & bright rims step slightly forward, and B33 dust sits distinctly in front.
          zEmitCenter = -0.22 + 0.30 * bluePocket + 0.07 * Math.sin(nx * 2.4) + 0.07 * (1 - smoothstep(-0.3, 0.5, ny)) * brightActive;
          zEmitSigma = 0.135;
          zDustCenter = 0.18 + 0.13 * dv;
          zDustSigma = 0.135;
        } else if (depthProfile === 'pillars-front') {
          const ridgeLum = clamp(Math.max(er, eg, eb) * 2.2, 0, 1);
          zEmitCenter = -0.20 + 0.12 * Math.sin(nx * 2.6 + 0.7) + 0.14 * ridgeLum * (1 - clamp(dv * 1.5, 0, 1));
          zEmitSigma = 0.145;
          zDustCenter = 0.16 + 0.16 * dv;
          zDustSigma = 0.145;
        } else {
          // cavity-shell: cupped blister cavity curving forward at the rim with veil dust draped in front
          const r2 = clamp(Math.hypot(nx, ny), 0, 1);
          zEmitCenter = -0.28 + 0.42 * smoothstep(0.14, 0.88, r2);
          zEmitSigma = 0.145;
          zDustCenter = 0.20 + 0.11 * dv;
          zDustSigma = 0.135;
        }

        // Smooth Nyquist-safe sculpted relief sheet + soft volumetric veil so both close-ups and 75° oblique orbits stay contour-free.
        const coreE = Math.exp(-Math.pow((zWarp - zEmitCenter) / zEmitSigma, 2));
        const veilE = Math.exp(-Math.pow((zWarp - zEmitCenter * 0.5) / 0.34, 2)) * 0.06;
        const emitProf = (coreE + veilE) * (0.86 + 0.28 * turbulence) * edgeFade * 1.68;

        const coreD = Math.exp(-Math.pow((zWarp - zDustCenter) / zDustSigma, 2));
        const veilD = Math.exp(-Math.pow((zWarp - zDustCenter * 0.6) / 0.30, 2)) * 0.05;
        const dustProf = (coreD + veilD) * (0.86 + 0.28 * turbulence) * edgeFade * 1.55;

        const outP = ((vz * volH + vy) * volW + vx) * 4;
        volData[outP] = Math.round(Math.pow(clamp(er * emitProf, 0, 1), invGamma) * 255);
        volData[outP + 1] = Math.round(Math.pow(clamp(eg * emitProf, 0, 1), invGamma) * 255);
        volData[outP + 2] = Math.round(Math.pow(clamp(eb * emitProf, 0, 1), invGamma) * 255);
        volData[outP + 3] = Math.round(clamp(dv * dustProf, 0, 1) * 255);
      }
    }
  }

  return volData;
}

function packCvolFile(header, volumeData, detailData) {
  const hasDetail = header.detailW > 0 && header.detailH > 0 && detailData !== null;
  const detBytes = hasDetail ? detailData.byteLength : 0;
  const rawPayload = new Uint8Array(volumeData.byteLength + detBytes);
  rawPayload.set(volumeData, 0);
  if (hasDetail) rawPayload.set(detailData, volumeData.byteLength);
  const gzPayload = new Uint8Array(gzipSync(rawPayload, { level: 9 }));

  const out = new Uint8Array(CVOL_HEADER_BYTES + gzPayload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, CVOL_HEADER_BYTES);
  view.setUint32(0, CVOL_MAGIC, true);
  view.setUint32(4, CVOL_VERSION, true);
  view.setUint32(8, header.volW >>> 0, true);
  view.setUint32(12, header.volH >>> 0, true);
  view.setUint32(16, header.volD >>> 0, true);
  view.setUint32(20, (hasDetail ? header.detailW : 0) >>> 0, true);
  view.setUint32(24, (hasDetail ? header.detailH : 0) >>> 0, true);
  view.setUint32(28, (hasDetail ? CVOL_FLAG_DETAIL_SHEET : 0) | CVOL_FLAG_GZIP_PAYLOAD, true);
  view.setFloat32(32, header.aspectX, true);
  view.setFloat32(36, header.aspectY, true);
  view.setFloat32(40, header.aspectZ, true);
  view.setFloat32(44, header.emissionGain, true);
  out.set(gzPayload, CVOL_HEADER_BYTES);
  return out;
}

async function main() {
  const opts = parseArgs(process.argv);
  const manifestRaw = await fs.readFile(path.resolve(opts.manifest), 'utf8');
  const manifest = JSON.parse(manifestRaw);
  const entries = opts.only
    ? manifest.entries.filter((e) => e.id === opts.only)
    : manifest.entries;

  if (entries.length === 0) {
    throw new Error(`No matching entries found in ${opts.manifest}`);
  }

  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
  });

  try {
    for (const entry of entries) {
      const [volW, volH, volD] = entry.volSize;
      const [detW, detH] = entry.detailSize;
      const [aspectX, aspectY, aspectZ] = entry.aspect;
      const srcPath = await resolveSourceFile(entry, opts.redownload);
      const t0 = performance.now();
      const lin = await decodeImageLinear(browser, srcPath, detW, detH, entry);
      const starFree = entry.starSuppression !== false ? suppressPointStars(lin, detW, detH) : lin;
      const { emitLin, dustFloat, detailRgba } = buildDetailField(starFree, detW, detH, entry.depthProfile || 'cavity-shell');
      const volData = liftToVolume3D(emitLin, dustFloat, detW, detH, volW, volH, volD, entry.depthProfile || 'cavity-shell');

      const outPath = path.resolve(entry.output);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const packed = packCvolFile(
        {
          volW,
          volH,
          volD,
          detailW: detW,
          detailH: detH,
          aspectX,
          aspectY,
          aspectZ,
          emissionGain: entry.emissionGain ?? 2.2,
        },
        volData,
        detailRgba,
      );
      await fs.writeFile(outPath, packed);
      const elapsedMs = (performance.now() - t0).toFixed(0);
      console.log(
        `[bake] ${entry.id}: wrote ${(packed.byteLength / 1024).toFixed(1)} KB -> ${entry.output} ` +
        `(vol ${volW}x${volH}x${volD}, detail ${detW}x${detH}, ${elapsedMs} ms)`,
      );
    }
  } finally {
    await browser.close();
  }
}

await main();
