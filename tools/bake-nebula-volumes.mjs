#!/usr/bin/env node
/**
 * Bulk offline baker CLI for `.cvol` v2 physical dual-3D volumetric nebula assets.
 *
 * Usage:
 *   node tools/bake-nebula-volumes.mjs [--manifest tools/nebula-bake-manifest.json] [--only b33-horsehead] [--redownload]
 *
 * Pipeline per nebula:
 *   1. Decodes reference imagery (from cached `.scratch/nebula-sources/` or URL) to linear RGB (256x256).
 *   2. Runs multi-scale star suppression & sky-floor removal, decomposing emission vs. dark dust mask.
 *   3. Runs exact O(N) 2D Euclidean Distance Transform on the dust silhouette to inflate round 3D pillars.
 *   4. Synthesizes a full cubic 128^3 3D physical cloud field [dust, gas] with 3D FBM/Worley billows.
 *   5. Raytraces 3D self-shadowing & photo-evaporating ionization rims from manifest starlight sources.
 *   6. Builds a 64^3 3D spectral tint + multi-scattering ambient bounce volume and packs gzipped `.cvol` v2.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const CVOL_MAGIC = 0x4c4f5643;
const CVOL_VERSION = 2;
const CVOL_HEADER_BYTES = 52;
const CVOL_FLAG_TINT_VOLUME = 1;
const CVOL_FLAG_GZIP_PAYLOAD = 4;

const SOURCE_CACHE_DIR = path.resolve('.scratch/nebula-sources');
const PREP_RES = 256;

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

/**
 * Precompute a seamless 32^3 periodic inverted Worley LUT so 128^3 billowing cloud evaluation
 * stays O(1) per sample.
 */
function buildPeriodicWorleyLut(period = 32) {
  const cellPeriod = 8;
  const lut = new Float32Array(period * period * period);
  const invP = 1 / period;

  const hashCell = (cx, cy, cz, salt) => {
    const wx = ((cx % cellPeriod) + cellPeriod) % cellPeriod;
    const wy = ((cy % cellPeriod) + cellPeriod) % cellPeriod;
    const wz = ((cz % cellPeriod) + cellPeriod) % cellPeriod;
    return [
      hash3(wx + salt * 13, wy + 7, wz + 29),
      hash3(wx + 31, wy + salt * 17, wz + 11),
      hash3(wx + 19, wy + 23, wz + salt * 41),
    ];
  };

  for (let z = 0; z < period; z += 1) {
    for (let y = 0; y < period; y += 1) {
      for (let x = 0; x < period; x += 1) {
        const px = x * invP * cellPeriod;
        const py = y * invP * cellPeriod;
        const pz = z * invP * cellPeriod;
        const ix = Math.floor(px);
        const iy = Math.floor(py);
        const iz = Math.floor(pz);
        const fx = px - ix;
        const fy = py - iy;
        const fz = pz - iz;

        let minD2 = 4;
        for (let dz = -1; dz <= 1; dz += 1) {
          for (let dy = -1; dy <= 1; dy += 1) {
            for (let dx = -1; dx <= 1; dx += 1) {
              const [jx, jy, jz] = hashCell(ix + dx, iy + dy, iz + dz, 3);
              const vx = dx + (0.14 + 0.72 * jx) - fx;
              const vy = dy + (0.14 + 0.72 * jy) - fy;
              const vz = dz + (0.14 + 0.72 * jz) - fz;
              const d2 = vx * vx + vy * vy + vz * vz;
              if (d2 < minD2) minD2 = d2;
            }
          }
        }
        lut[(z * period + y) * period + x] = 1 - clamp(Math.sqrt(minD2), 0, 1);
      }
    }
  }

  return (nx, ny, nz) => {
    const ux = ((((nx * 0.5 + 0.5) * period) % period) + period) % period;
    const uy = ((((ny * 0.5 + 0.5) * period) % period) + period) % period;
    const uz = ((((nz * 0.5 + 0.5) * period) % period) + period) % period;
    const x0 = Math.floor(ux);
    const y0 = Math.floor(uy);
    const z0 = Math.floor(uz);
    const x1 = (x0 + 1) % period;
    const y1 = (y0 + 1) % period;
    const z1 = (z0 + 1) % period;
    const tx = ux - x0;
    const ty = uy - y0;
    const tz = uz - z0;
    const at = (ax, ay, az) => lut[(az * period + ay) * period + ax];
    const c00 = at(x0, y0, z0) * (1 - tx) + at(x1, y0, z0) * tx;
    const c10 = at(x0, y1, z0) * (1 - tx) + at(x1, y1, z0) * tx;
    const c01 = at(x0, y0, z1) * (1 - tx) + at(x1, y0, z1) * tx;
    const c11 = at(x0, y1, z1) * (1 - tx) + at(x1, y1, z1) * tx;
    const c0 = c00 * (1 - ty) + c10 * ty;
    const c1 = c01 * (1 - ty) + c11 * ty;
    return c0 * (1 - tz) + c1 * tz;
  };
}

const sampleWorleyLUT = buildPeriodicWorleyLut(32);

async function resolveSourceFile(entry, redownload) {
  if (entry.sourcePath) {
    return path.resolve(entry.sourcePath);
  }
  await fs.mkdir(SOURCE_CACHE_DIR, { recursive: true });
  const urlObj = new URL(entry.sourceUrl);
  const ext = path.extname(urlObj.pathname) || '.jpg';
  const cachedPath = path.join(SOURCE_CACHE_DIR, `${entry.id}${ext}`);
  if (!redownload) {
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

  runRingPass(5, 1.95, 0.06);
  runRingPass(3, 1.65, 0.035);
  runRingPass(1.5, 1.45, 0.02);
  return work;
}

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

/**
 * Exact O(W * H) 1D-parabola Euclidean Distance Transform (Felzenszwalb-Huttenlocher) computing
 * distance in pixels from every foreground pixel (mask = 1) to the nearest background pixel (0).
 */
function edt1d(f, n, v, z, d) {
  let k = 0;
  v[0] = 0;
  z[0] = -1e18;
  z[1] = 1e18;
  for (let q = 1; q < n; q += 1) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k -= 1;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k += 1;
    v[k] = q;
    z[k] = s;
    z[k + 1] = 1e18;
  }
  k = 0;
  for (let q = 0; q < n; q += 1) {
    while (z[k + 1] < q) k += 1;
    const diff = q - v[k];
    d[q] = diff * diff + f[v[k]];
  }
}

function computeEdt2D(dustMask, w, h, thresh = 0.28) {
  const INF = 1e9;
  const grid = new Float64Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    grid[i] = dustMask[i] > thresh ? INF : 0;
  }

  const maxDim = Math.max(w, h);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  for (let x = 0; x < w; x += 1) {
    for (let y = 0; y < h; y += 1) f[y] = grid[y * w + x];
    edt1d(f, h, v, z, d);
    for (let y = 0; y < h; y += 1) grid[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) f[x] = grid[row + x];
    edt1d(f, w, v, z, d);
    for (let x = 0; x < w; x += 1) grid[row + x] = d[x];
  }

  const distNorm = new Float32Array(w * h);
  const invHalf = 2 / Math.max(w, h);
  for (let i = 0; i < w * h; i += 1) {
    distNorm[i] = Math.sqrt(Math.max(0, grid[i])) * invHalf;
  }
  const ridgeEnv = boxBlurScalar(distNorm, w, h, 8);
  const halfThick = new Float32Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    const d0 = distNorm[i];
    if (d0 <= 0) continue;
    const R = Math.max(d0, ridgeEnv[i] * 1.45, 0.05);
    halfThick[i] = clamp(Math.sqrt(Math.max(0, 2 * R * d0 - d0 * d0)) * 1.45, 0.06, 0.42);
  }
  return { distNorm, halfThick };
}

function estimatePerimeterSkyFloor(lin, w, h) {
  const rs = [];
  const gs = [];
  const bs = [];
  const margin = 4;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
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

function buildPrepFields(linStarFree, w, h, depthProfile) {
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
      const perturb = (fbm3(nx * 2.1 + 3.1, ny * 2.1 - 1.7, 0.5) - 0.5) * 0.26;
      const edgeDist = Math.hypot(nx, ny) * 0.84 + Math.max(Math.abs(nx), Math.abs(ny)) * 0.16 + perturb;
      const feather = smoothstep(0.99, 0.56, edgeDist);
      edgeMask[p] = feather;

      const r = Math.max(0, linStarFree[i] - skyR * 0.88) * feather;
      const g = Math.max(0, linStarFree[i + 1] - skyG * 0.88) * feather;
      const b = Math.max(0, linStarFree[i + 2] - skyB * 0.88) * feather;
      emitLin[i] = r;
      emitLin[i + 1] = g;
      emitLin[i + 2] = b;
      maxChan[p] = Math.max(r, g, b);
    }
  }

  const envTight = boxBlurScalar(maxChan, w, h, 8);
  const envWide = boxBlurScalar(envTight, w, h, 16);
  const dustMask = new Float32Array(n);

  for (let y = 0; y < h; y += 1) {
    const ny = 1 - ((y + 0.5) / h) * 2;
    for (let x = 0; x < w; x += 1) {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const p = y * w + x;
      const i = p * 3;
      const r = emitLin[i];
      const b = emitLin[i + 2];
      const L = maxChan[p];
      const env = Math.max(envTight[p], envWide[p] * 0.85);
      const deficit = clamp((env - L) / Math.max(env, 0.04), 0, 1);
      let dust = smoothstep(0.16, 0.68, deficit) * smoothstep(0.016, 0.12, env) * edgeMask[p];

      if (depthProfile === 'ionization-wall') {
        const cliffNoise = fbm3(nx * 2.4 + 1.2, ny * 2.4, 2.3);
        const lowLum = smoothstep(0.14, 0.02, L);
        const notBlue = smoothstep(0.12, 0.02, b - r * 0.85);
        const shelfBand = smoothstep(0.06, -0.45, ny + (cliffNoise - 0.5) * 0.24);
        dust = Math.max(dust, shelfBand * 0.88 * lowLum * notBlue * edgeMask[p]);
      } else if (depthProfile === 'pillars-front') {
        dust = Math.max(dust, smoothstep(0.20, 0.72, deficit) * 1.15 * edgeMask[p]);
      }
      dustMask[p] = clamp(dust, 0, 1);
    }
  }

  const { halfThick } = computeEdt2D(dustMask, w, h, 0.28);
  return { emitLin, dustMask, halfThick };
}

function sampleField2D(field, stride, w, h, u, v, ch = 0) {
  const fx = clamp(u, 0, 1) * (w - 1);
  const fy = clamp(v, 0, 1) * (h - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const v00 = field[(y0 * w + x0) * stride + ch];
  const v10 = field[(y0 * w + x1) * stride + ch];
  const v01 = field[(y1 * w + x0) * stride + ch];
  const v11 = field[(y1 * w + x1) * stride + ch];
  return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
}

/**
 * Construct full cubic `volW x volH x volD` 3D physical [dust3d, gas3d] fields with genuine
 * cylindrical EDT-inflated pillars backed by deep billowing 3D cloud structures.
 */
function sculptPhysicalFields3D(prep, volW, volH, volD, depthProfile) {
  const { emitLin, dustMask, halfThick } = prep;
  const n = volW * volH * volD;
  const dust3d = new Float32Array(n);
  const gas3d = new Float32Array(n);

  for (let vz = 0; vz < volD; vz += 1) {
    const nz = ((vz + 0.5) / volD) * 2 - 1;
    for (let vy = 0; vy < volH; vy += 1) {
      const ny = 1 - ((vy + 0.5) / volH) * 2;
      const vImg = (vy + 0.5) / volH;
      for (let vx = 0; vx < volW; vx += 1) {
        const nx = ((vx + 0.5) / volW) * 2 - 1;
        const uImg = (vx + 0.5) / volW;

        const worl = sampleWorleyLUT(nx * 1.15, ny * 1.15, nz * 1.15);
        const turb = fbm3(nx * 2.5 + 4.3, ny * 2.5 - 1.9, nz * 2.5 + 3.1);
        const micro = fbm3(nx * 5.4 + 1.1, ny * 5.4 + 2.7, nz * 5.4 - 0.8);
        const billow = clamp(worl * 0.52 + turb * 0.34 + micro * 0.14, 0, 1);

        const r3 = Math.hypot(nx, ny, nz * 1.02) + (turb - 0.5) * 0.36 + (worl - 0.5) * 0.28;
        const env3D = smoothstep(1.04, 0.54, r3);
        if (env3D <= 0.002) continue;

        // Advect 2D image coordinates with 3D turbulence across depth so 90° side-on reveals
        // organic 3D billowing clouds instead of horizontal streaks extruded along Z.
        const flowX = (fbm3(nx * 2.2 + 7.1, ny * 2.2 + 2.3, nz * 2.4 - 1.1) - 0.5);
        const flowY = (fbm3(nx * 2.2 - 3.7, ny * 2.2 + 5.9, nz * 2.4 + 4.3) - 0.5);
        const sideAdv = Math.min(1, Math.abs(nz)) * 0.42;
        const uAdv = clamp(uImg + flowX * sideAdv, 0, 1);
        const vAdv = clamp(vImg + flowY * sideAdv * 0.85, 0, 1);

        const er = sampleField2D(emitLin, 3, PREP_RES, PREP_RES, uAdv, vAdv, 0);
        const eg = sampleField2D(emitLin, 3, PREP_RES, PREP_RES, uAdv, vAdv, 1);
        const eb = sampleField2D(emitLin, 3, PREP_RES, PREP_RES, uAdv, vAdv, 2);
        const eLum = Math.max(er, eg, eb);
        const dv2d = sampleField2D(dustMask, 1, PREP_RES, PREP_RES, uAdv, vAdv, 0);
        const zRad2d = Math.max(sampleField2D(halfThick, 1, PREP_RES, PREP_RES, uAdv, vAdv, 0), 0.10);

        let dust = 0;
        let gas = 0;
        const zNoise = (turb - 0.5) * 0.24 + (worl - 0.5) * 0.18;

        if (depthProfile === 'ionization-wall') {
          // B33 EDT-inflated circular pillar spine + deep billowing 3D southern molecular continent behind it.
          const spineZ = 0.18 + Math.sin(nx * 2.1) * 0.06;
          const pillarZ = Math.exp(-Math.pow((nz - spineZ + zNoise * 0.35) / (zRad2d * 1.15), 2));
          const horsePillar = dv2d * pillarZ * (0.72 + 0.55 * billow);

          const ridgeWave = 0.02 + Math.sin(nx * 1.9 + 0.5) * 0.14 + Math.cos(nz * 2.6 - 0.4) * 0.16;
          const continentZ = smoothstep(0.36, -0.04, nz + zNoise * 0.5) * smoothstep(-0.84, -0.42, nz - zNoise * 0.4);
          const continentY = smoothstep(ridgeWave + 0.12, ridgeWave - 0.38, ny + (worl - 0.5) * 0.16);
          const continent = continentZ * continentY * smoothstep(0.24, 0.72, billow) * 0.92;
          dust = Math.max(horsePillar, continent) * env3D;

          // Deep 3D H-alpha ionized gas canyon wrapping behind/above + localized spherical NGC 2023 blue pocket.
          const isBlue = clamp((eb - er * 0.72) * 3.8, 0, 1);
          const hAlphaSheet =
            Math.exp(-Math.pow((nz + 0.18 + Math.sin(nx * 1.7) * 0.14 + zNoise * 0.65) / 0.36, 2)) *
            smoothstep(0.18, 0.68, billow);
          const bluePocket = isBlue * Math.exp(-Math.pow((nz - 0.18) / 0.20, 2)) * (0.70 + 0.50 * turb);
          gas = clamp((eLum * hAlphaSheet * 1.8 + bluePocket * 1.35) * (1 - smoothstep(0.25, 0.68, dust)) * env3D, 0, 1.4);
        } else if (depthProfile === 'pillars-front') {
          // Staggered 3D cylindrical elephant trunks + massive deep molecular base cloud + wrapping OIII/SII ionized clouds.
          const pillarZSpine = 0.12 + 0.18 * Math.sin(nx * 4.2 + 0.6);
          const colProfile = Math.exp(-Math.pow((nz - pillarZSpine + zNoise * 0.32) / (zRad2d * 1.18), 2));
          const baseCloud =
            smoothstep(-0.26, -0.68, ny + (turb - 0.5) * 0.14) *
            smoothstep(0.55, 0.15, Math.abs(nz)) *
            smoothstep(0.24, 0.74, billow);
          dust = Math.max(dv2d * colProfile * (0.75 + 0.45 * billow), baseCloud * 0.92) * env3D;

          const amphZ = Math.exp(-Math.pow((nz + 0.22 + Math.cos(nx * 2.2) * 0.14 + zNoise * 0.6) / 0.42, 2));
          const pillarHalo = Math.exp(-Math.pow((nz - pillarZSpine) / 0.30, 2)) * smoothstep(0.15, 0.65, eLum);
          const sideBillowGas = smoothstep(0.26, 0.76, billow) * smoothstep(-0.1, 0.7, ny + 0.3) * 0.22;
          gas = clamp(
            ((eLum * (amphZ * 1.45 + pillarHalo * 0.65)) + sideBillowGas * amphZ) *
              (1 - smoothstep(0.28, 0.74, dust)) *
              env3D,
            0,
            1.4,
          );
        } else {
          // Orion blister cavity: open parabolic 3D shell backed by the massive Orion A molecular wall + foreground Veil lanes.
          const r2 = clamp(Math.hypot(nx, ny), 0, 1);
          const shellZ = -0.36 + 0.68 * smoothstep(0.05, 0.90, r2);
          const cavityGas =
            Math.exp(-Math.pow((nz - shellZ + zNoise * 0.45) / 0.24, 2)) *
            smoothstep(0.18, 0.68, billow);
          const rearCloud =
            smoothstep(-0.22, -0.58, nz + zNoise * 0.4) *
            smoothstep(-0.92, -0.45, nz - zNoise * 0.4) *
            smoothstep(0.24, 0.72, billow);
          const veilZ = Math.exp(-Math.pow((nz - 0.24 + zNoise * 0.3) / Math.max(zRad2d, 0.14), 2));
          dust = Math.max(dv2d * veilZ * (0.72 + 0.52 * billow), rearCloud * 0.88) * env3D;
          gas = clamp(eLum * cavityGas * 1.95 * (1 - smoothstep(0.26, 0.72, dust)) * env3D, 0, 1.4);
        }

        const idx = (vz * volH + vy) * volW + vx;
        dust3d[idx] = clamp(dust, 0, 1);
        gas3d[idx] = clamp(gas, 0, 1);
      }
    }
  }

  return { dust3d, gas3d };
}

/**
 * Offline 3D multi-source raytraced self-shadowing + central-difference dust ionization rim bake.
 */
function bakeLightTransport3D(dust3d, gas3d, volW, volH, volD, lights) {
  const n = volW * volH * volD;
  const volRgba = new Uint8Array(n * 4);
  const lightFloat = new Float32Array(n);
  const rimFloat = new Float32Array(n);

  const sampleDensity = (nx, ny, nz) => {
    const fx = clamp(nx * 0.5 + 0.5, 0, 1) * (volW - 1);
    const fy = clamp(0.5 - ny * 0.5, 0, 1) * (volH - 1);
    const fz = clamp(nz * 0.5 + 0.5, 0, 1) * (volD - 1);
    const ix = Math.round(fx);
    const iy = Math.round(fy);
    const iz = Math.round(fz);
    return (iz * volH + iy) * volW + ix;
  };

  const sliceStride = volW * volH;

  for (let vz = 0; vz < volD; vz += 1) {
    const nz = ((vz + 0.5) / volD) * 2 - 1;
    for (let vy = 0; vy < volH; vy += 1) {
      const ny = 1 - ((vy + 0.5) / volH) * 2;
      for (let vx = 0; vx < volW; vx += 1) {
        const nx = ((vx + 0.5) / volW) * 2 - 1;
        const idx = (vz * volH + vy) * volW + vx;
        const dVal = dust3d[idx];
        const gVal = gas3d[idx];

        if (dVal <= 0.005 && gVal <= 0.005) {
          volRgba[idx * 4] = 0;
          volRgba[idx * 4 + 1] = 0;
          volRgba[idx * 4 + 2] = 0;
          volRgba[idx * 4 + 3] = 0;
          continue;
        }

        // 3D central-difference density gradient for photo-evaporating ionization skin normals.
        const xp = vx + 1 < volW ? dust3d[idx + 1] : 0;
        const xm = vx > 0 ? dust3d[idx - 1] : 0;
        const yp = vy > 0 ? dust3d[idx - volW] : 0;
        const ym = vy + 1 < volH ? dust3d[idx + volW] : 0;
        const zp = vz + 1 < volD ? dust3d[idx + sliceStride] : 0;
        const zm = vz > 0 ? dust3d[idx - sliceStride] : 0;
        let gnx = xm - xp;
        let gny = ym - yp;
        let gnz = zm - zp;
        const gLen = Math.hypot(gnx, gny, gnz);
        if (gLen > 1e-5) {
          gnx /= gLen;
          gny /= gLen;
          gnz /= gLen;
        } else {
          gnx = 0;
          gny = 1;
          gnz = 0;
        }

        const rimMask = smoothstep(0.08, 0.28, dVal) * (1 - smoothstep(0.32, 0.62, dVal)) * smoothstep(0.04, 0.22, gLen);
        let irrSum = 0;
        let rimSum = 0;
        const jitSeed = hash3(vx, vy, vz);
        const shadowSteps = 28;

        for (let li = 0; li < lights.length; li += 1) {
          const lPos = lights[li].pos;
          const lInt = lights[li].intensity;
          const dx = lPos[0] - nx;
          const dy = lPos[1] - ny;
          const dz = lPos[2] - nz;
          const dist = Math.hypot(dx, dy, dz);
          const invD = 1 / Math.max(dist, 0.04);
          const lx = dx * invD;
          const ly = dy * invD;
          const lz = dz * invD;

          const marchDist = Math.min(dist, 1.75);
          const ds = marchDist / shadowSteps;
          let tau = 0;
          const jit = ((jitSeed + li * 0.37) % 1) - 0.5;
          for (let s = 1; s <= shadowSteps; s += 1) {
            const frac = clamp((s - 0.5 + jit * 0.75) / shadowSteps, 0.01, 0.99);
            const sx = nx + dx * frac;
            const sy = ny + dy * frac;
            const sz = nz + dz * frac;
            if (Math.abs(sx) > 1 || Math.abs(sy) > 1 || Math.abs(sz) > 1) break;
            const sIdx = sampleDensity(sx, sy, sz);
            tau += (dust3d[sIdx] * 4.8 + gas3d[sIdx] * 0.40) * ds;
            if (tau > 6.5) break;
          }

          const trans = 0.65 * Math.exp(-tau) + 0.35 * Math.exp(-tau * 0.24);
          const atten = lInt / (0.35 + dist * dist * 1.45);
          const rad = trans * atten;
          irrSum += rad;

          const ndotl = clamp((gnx * lx + gny * ly + gnz * lz) * 0.72 + 0.28, 0, 1);
          rimSum += rad * ndotl * rimMask;
        }

        const lightNorm = clamp(irrSum * 0.42, 0, 1);
        const rimNorm = clamp(rimSum * 1.05, 0, 1);
        lightFloat[idx] = lightNorm;
        rimFloat[idx] = rimNorm;
      }
    }
  }

  // Smooth shadow & rim buffers slightly across 3D neighbors to eliminate quantized voxel shadow stripes.
  const smoothLight = boxBlur3DScalar(lightFloat, volW, volH, volD, 1);
  const smoothRim = boxBlur3DScalar(rimFloat, volW, volH, volD, 1);
  for (let i = 0; i < n; i += 1) {
    const dVal = dust3d[i];
    const gVal = gas3d[i];
    if (dVal <= 0.005 && gVal <= 0.005) {
      volRgba[i * 4] = 0;
      volRgba[i * 4 + 1] = 0;
      volRgba[i * 4 + 2] = 0;
      volRgba[i * 4 + 3] = 0;
    } else {
      volRgba[i * 4] = Math.round(clamp(dVal, 0, 1) * 255);
      volRgba[i * 4 + 1] = Math.round(clamp(gVal, 0, 1) * 255);
      volRgba[i * 4 + 2] = Math.round(clamp(smoothLight[i], 0, 1) * 255);
      volRgba[i * 4 + 3] = Math.round(clamp(smoothRim[i], 0, 1) * 255);
    }
  }

  return { volRgba, lightFloat: smoothLight };
}

function boxBlur3DScalar(src, w, h, d, radius = 3) {
  const n = w * h * d;
  const tmpA = new Float32Array(n);
  const tmpB = new Float32Array(n);
  const dst = new Float32Array(n);
  const inv = 1 / (radius * 2 + 1);
  const slice = w * h;

  for (let z = 0; z < d; z += 1) {
    for (let y = 0; y < h; y += 1) {
      const base = (z * h + y) * w;
      let acc = src[base] * (radius + 1);
      for (let k = 1; k <= radius; k += 1) acc += src[base + Math.min(w - 1, k)];
      for (let x = 0; x < w; x += 1) {
        tmpA[base + x] = acc * inv;
        acc += src[base + Math.min(w - 1, x + radius + 1)] - src[base + Math.max(0, x - radius)];
      }
    }
  }

  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      const zOff = z * slice + x;
      let acc = tmpA[zOff] * (radius + 1);
      for (let k = 1; k <= radius; k += 1) acc += tmpA[z * slice + Math.min(h - 1, k) * w + x];
      for (let y = 0; y < h; y += 1) {
        tmpB[z * slice + y * w + x] = acc * inv;
        acc +=
          tmpA[z * slice + Math.min(h - 1, y + radius + 1) * w + x] -
          tmpA[z * slice + Math.max(0, y - radius) * w + x];
      }
    }
  }

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const xyOff = y * w + x;
      let acc = tmpB[xyOff] * (radius + 1);
      for (let k = 1; k <= radius; k += 1) acc += tmpB[Math.min(d - 1, k) * slice + xyOff];
      for (let z = 0; z < d; z += 1) {
        dst[z * slice + xyOff] = acc * inv;
        acc +=
          tmpB[Math.min(d - 1, z + radius + 1) * slice + xyOff] -
          tmpB[Math.max(0, z - radius) * slice + xyOff];
      }
    }
  }

  return dst;
}

function buildTintVolume3D(prep, dust3d, gas3d, lightFloat, volW, volH, volD, tintW, tintH, tintD, fallbackTint) {
  const { emitLin } = prep;
  const tn = tintW * tintH * tintD;
  const bounceRaw = new Float32Array(tn);
  const tintRgba = new Uint8Array(tn * 4);
  const invGamma = 1 / 1.85;

  for (let tz = 0; tz < tintD; tz += 1) {
    const nz = ((tz + 0.5) / tintD) * 2 - 1;
    const vz = clamp(Math.floor(((tz + 0.5) / tintD) * volD), 0, volD - 1);
    for (let ty = 0; ty < tintH; ty += 1) {
      const vy = clamp(Math.floor(((ty + 0.5) / tintH) * volH), 0, volH - 1);
      const vImg = (ty + 0.5) / tintH;
      for (let tx = 0; tx < tintW; tx += 1) {
        const vx = clamp(Math.floor(((tx + 0.5) / tintW) * volW), 0, volW - 1);
        const uImg = (tx + 0.5) / tintW;

        const vIdx = (vz * volH + vy) * volW + vx;
        const tIdx = (tz * tintH + ty) * tintW + tx;

        const r = sampleField2D(emitLin, 3, PREP_RES, PREP_RES, uImg, vImg, 0);
        const g = sampleField2D(emitLin, 3, PREP_RES, PREP_RES, uImg, vImg, 1);
        const b = sampleField2D(emitLin, 3, PREP_RES, PREP_RES, uImg, vImg, 2);
        const peak = Math.max(r, g, b);

        // Preserve saturated photo hue while keeping white/pale cores chromatically rich.
        const hueMix = smoothstep(0.015, 0.14, peak) * smoothstep(-0.88, 0.05, nz);
        let normR = peak > 0.008 ? r / peak : fallbackTint[0];
        let normG = peak > 0.008 ? g / peak : fallbackTint[1];
        let normB = peak > 0.008 ? b / peak : fallbackTint[2];
        const minC = Math.min(normR, normG, normB);
        if (minC > 0.45) {
          // Boost chroma gently on bright neutral peaks so Orion/Eagle don't wash to pastel white.
          normR = clamp((normR - minC * 0.45) / (1 - minC * 0.45), 0, 1);
          normG = clamp((normG - minC * 0.45) / (1 - minC * 0.45), 0, 1);
          normB = clamp((normB - minC * 0.45) / (1 - minC * 0.45), 0, 1);
        }

        const tr = normR * hueMix + fallbackTint[0] * (1 - hueMix);
        const tg = normG * hueMix + fallbackTint[1] * (1 - hueMix);
        const tb = normB * hueMix + fallbackTint[2] * (1 - hueMix);

        tintRgba[tIdx * 4] = Math.round(Math.pow(clamp(tr, 0, 1), invGamma) * 255);
        tintRgba[tIdx * 4 + 1] = Math.round(Math.pow(clamp(tg, 0, 1), invGamma) * 255);
        tintRgba[tIdx * 4 + 2] = Math.round(Math.pow(clamp(tb, 0, 1), invGamma) * 255);

        bounceRaw[tIdx] = (dust3d[vIdx] * 0.35 + gas3d[vIdx] * 0.90) * (0.25 + 0.75 * lightFloat[vIdx]);
      }
    }
  }

  const bounceBlur = boxBlur3DScalar(bounceRaw, tintW, tintH, tintD, 3);
  for (let i = 0; i < tn; i += 1) {
    tintRgba[i * 4 + 3] = Math.round(clamp(bounceBlur[i] * 1.45, 0, 1) * 255);
  }
  return tintRgba;
}

function packCvolFile(header, volumeData, tintData) {
  const hasTint = header.tintW > 0 && header.tintH > 0 && header.tintD > 0 && tintData !== null;
  const tintBytes = hasTint ? tintData.byteLength : 0;
  const rawPayload = new Uint8Array(volumeData.byteLength + tintBytes);
  rawPayload.set(volumeData, 0);
  if (hasTint) rawPayload.set(tintData, volumeData.byteLength);
  const gzPayload = new Uint8Array(gzipSync(rawPayload, { level: 9 }));

  const out = new Uint8Array(CVOL_HEADER_BYTES + gzPayload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, CVOL_HEADER_BYTES);
  view.setUint32(0, CVOL_MAGIC, true);
  view.setUint32(4, CVOL_VERSION, true);
  view.setUint32(8, header.volW >>> 0, true);
  view.setUint32(12, header.volH >>> 0, true);
  view.setUint32(16, header.volD >>> 0, true);
  view.setUint32(20, (hasTint ? header.tintW : 0) >>> 0, true);
  view.setUint32(24, (hasTint ? header.tintH : 0) >>> 0, true);
  view.setUint32(28, (hasTint ? header.tintD : 0) >>> 0, true);
  view.setUint32(32, (hasTint ? CVOL_FLAG_TINT_VOLUME : 0) | CVOL_FLAG_GZIP_PAYLOAD, true);
  view.setFloat32(36, header.aspectX, true);
  view.setFloat32(40, header.aspectY, true);
  view.setFloat32(44, header.aspectZ, true);
  view.setFloat32(48, header.emissionGain, true);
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
      const [tintW, tintH, tintD] = entry.tintSize ?? [64, 64, 64];
      const [aspectX, aspectY, aspectZ] = entry.aspect;
      const fallbackTint = entry.fallbackTint ?? [0.78, 0.38, 0.48];
      const lights = entry.lights ?? [{ pos: [0.05, 0.90, 0.30], intensity: 2.6 }];
      const srcPath = await resolveSourceFile(entry, opts.redownload);

      const t0 = performance.now();
      const lin = await decodeImageLinear(browser, srcPath, PREP_RES, PREP_RES, entry);
      const starFree = entry.starSuppression !== false ? suppressPointStars(lin, PREP_RES, PREP_RES) : lin;
      const profile = entry.depthProfile || 'cavity-shell';
      const prep = buildPrepFields(starFree, PREP_RES, PREP_RES, profile);
      const { dust3d, gas3d } = sculptPhysicalFields3D(prep, volW, volH, volD, profile);
      const { volRgba, lightFloat } = bakeLightTransport3D(dust3d, gas3d, volW, volH, volD, lights);
      const tintRgba = buildTintVolume3D(prep, dust3d, gas3d, lightFloat, volW, volH, volD, tintW, tintH, tintD, fallbackTint);

      const outPath = path.resolve(entry.output);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const packed = packCvolFile(
        {
          volW,
          volH,
          volD,
          tintW,
          tintH,
          tintD,
          aspectX,
          aspectY,
          aspectZ,
          emissionGain: entry.emissionGain ?? 2.2,
        },
        volRgba,
        tintRgba,
      );
      await fs.writeFile(outPath, packed);
      const elapsedMs = (performance.now() - t0).toFixed(0);
      console.log(
        `[bake] ${entry.id}: wrote ${(packed.byteLength / 1024).toFixed(1)} KB -> ${entry.output} ` +
        `(phys ${volW}x${volH}x${volD}, tint ${tintW}x${tintH}x${tintD}, ${elapsedMs} ms)`,
      );
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('[bake] failed:', err);
  process.exitCode = 1;
});
