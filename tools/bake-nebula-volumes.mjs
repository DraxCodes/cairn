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
const CVOL_VERSION_V3 = 3;
const CVOL_VERSION_V4 = 4;
const CVOL_HEADER_BYTES = 52;
const CVOL_HEADER_BYTES_V3 = 140;
const CVOL_HEADER_BYTES_V4 = 152;
const CVOL_HERO_STRIDE_BYTES = 36;
const CVOL_FLAG_TINT_VOLUME = 1;
const CVOL_FLAG_HERO_ATLAS = 2;
const CVOL_FLAG_GZIP_PAYLOAD = 4;
const CVOL_FLAG_HERO_TINT = 8;
const CVOL_FLAG_SPLATS = 16;
const CVOL_SPLAT_FLOATS = 12;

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

function buildPeriodicNoiseLuts(period = 32) {
  const fbmLut = new Float32Array(period * period * period);
  const ridgedLut = new Float32Array(period * period * period);

  const periodicVal = (x, y, z, cellP, salt) => {
    const px = x * cellP;
    const py = y * cellP;
    const pz = z * cellP;
    const ix = Math.floor(px);
    const iy = Math.floor(py);
    const iz = Math.floor(pz);
    const fx = px - ix;
    const fy = py - iy;
    const fz = pz - iz;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const uz = fz * fz * (3 - 2 * fz);
    const h = (cx, cy, cz) => {
      const wx = ((cx % cellP) + cellP) % cellP;
      const wy = ((cy % cellP) + cellP) % cellP;
      const wz = ((cz % cellP) + cellP) % cellP;
      return hash3(wx + salt * 19, wy + salt * 37, wz + salt * 53);
    };
    const n000 = h(ix, iy, iz);
    const n100 = h(ix + 1, iy, iz);
    const n010 = h(ix, iy + 1, iz);
    const n110 = h(ix + 1, iy + 1, iz);
    const n001 = h(ix, iy, iz + 1);
    const n101 = h(ix + 1, iy, iz + 1);
    const n011 = h(ix, iy + 1, iz + 1);
    const n111 = h(ix + 1, iy + 1, iz + 1);
    const nx00 = n000 + (n100 - n000) * ux;
    const nx10 = n010 + (n110 - n010) * ux;
    const nx01 = n001 + (n101 - n001) * ux;
    const nx11 = n011 + (n111 - n011) * ux;
    return (nx00 + (nx10 - nx00) * uy) * (1 - uz) + (nx01 + (nx11 - nx01) * uy) * uz;
  };

  const invP = 1 / period;
  for (let z = 0; z < period; z += 1) {
    for (let y = 0; y < period; y += 1) {
      for (let x = 0; x < period; x += 1) {
        const u = x * invP;
        const v = y * invP;
        const w = z * invP;
        const f0 = periodicVal(u, v, w, 4, 1);
        const f1 = periodicVal(u + 0.17, v + 0.31, w + 0.13, 8, 2);
        const f2 = periodicVal(u + 0.41, v + 0.09, w + 0.29, 16, 3);
        const idx = (z * period + y) * period + x;
        fbmLut[idx] = clamp(f0 * 0.54 + f1 * 0.30 + f2 * 0.16, 0, 1);

        const warpU = (f0 - 0.5) * 0.14;
        const warpV = (f1 - 0.5) * 0.14;
        const r0 = 1 - Math.abs(2 * periodicVal(u + warpU, v + warpV, w, 5, 5) - 1);
        const r1 = 1 - Math.abs(2 * periodicVal(u + 0.23, v + warpU, w + warpV, 10, 7) - 1);
        ridgedLut[idx] = clamp((r0 * r0 * 0.62 + r1 * r1 * 0.38) * 1.15, 0, 1);
      }
    }
  }

  const makeSampler = (lut) => (nx, ny, nz) => {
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
    return (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
  };

  return {
    sampleFbmLUT: makeSampler(fbmLut),
    sampleRidgedLUT: makeSampler(ridgedLut),
  };
}

const { sampleFbmLUT, sampleRidgedLUT } = buildPeriodicNoiseLuts(32);

function smin(a, b, k) {
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return b * (1 - h) + a * h - k * h * (1 - h);
}

function smax(a, b, k) {
  return -smin(-a, -b, k);
}

function sdCapsuleTapered(px, py, pz, ax, ay, az, bx, by, bz, rA, rB) {
  const pax = px - ax;
  const pay = py - ay;
  const paz = pz - az;
  const bax = bx - ax;
  const bay = by - ay;
  const baz = bz - az;
  const ba2 = bax * bax + bay * bay + baz * baz;
  const h = clamp((pax * bax + pay * bay + paz * baz) / Math.max(ba2, 1e-8), 0, 1);
  const dx = pax - bax * h;
  const dy = pay - bay * h;
  const dz = paz - baz * h;
  return Math.hypot(dx, dy, dz) - (rA + (rB - rA) * h);
}

function sdEllipsoid(px, py, pz, cx, cy, cz, rx, ry, rz) {
  const qx = (px - cx) / rx;
  const qy = (py - cy) / ry;
  const qz = (pz - cz) / rz;
  const k0 = Math.hypot(qx, qy, qz);
  if (k0 < 1e-6) return -Math.min(rx, ry, rz);
  const k1 = Math.hypot(qx / rx, qy / ry, qz / rz);
  return (k0 * (k0 - 1)) / Math.max(k1, 1e-6);
}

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
function bakeLightTransport3D(dust3d, gas3d, volW, volH, volD, lights, shadowSteps = 28) {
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

          const rawDot = clamp(gnx * lx + gny * ly + gnz * lz, 0, 1);
          if (rawDot > 0.26 && rimMask > 0.001) {
            rimSum += rad * Math.pow(rawDot, 2.2) * rimMask;
          }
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

function packCvolFile(header, volumeData, tintData, heroData = null, heroTintData = null, splatData = null) {
  const hasTint = header.tintW > 0 && header.tintH > 0 && header.tintD > 0 && tintData !== null;
  const heroes = header.heroes ?? [];
  const hasHero =
    (header.version === CVOL_VERSION_V3 || header.version === CVOL_VERSION_V4) &&
    (header.heroW ?? 0) > 0 &&
    (header.heroH ?? 0) > 0 &&
    (header.heroD ?? 0) > 0 &&
    heroes.length > 0 &&
    heroData !== null;
  const hasHeroTint = hasHero && header.version === CVOL_VERSION_V4 && heroTintData !== null;
  const splatCount = splatData ? Math.floor(splatData.length / CVOL_SPLAT_FLOATS) : 0;
  const hasSplats = header.version === CVOL_VERSION_V4 && splatCount > 0 && splatData !== null;
  const version =
    header.version === CVOL_VERSION_V4
      ? CVOL_VERSION_V4
      : header.version === CVOL_VERSION_V3 || hasHero
        ? CVOL_VERSION_V3
        : CVOL_VERSION;
  const headerBytes =
    version === CVOL_VERSION_V4
      ? CVOL_HEADER_BYTES_V4
      : version === CVOL_VERSION_V3
        ? CVOL_HEADER_BYTES_V3
        : CVOL_HEADER_BYTES;

  const tintBytes = hasTint ? tintData.byteLength : 0;
  const heroBytes = hasHero ? heroData.byteLength : 0;
  const heroTintBytes = hasHeroTint ? heroTintData.byteLength : 0;
  const splatByteLen = hasSplats ? splatData.byteLength : 0;
  const rawPayload = new Uint8Array(volumeData.byteLength + tintBytes + heroBytes + heroTintBytes + splatByteLen);
  let offset = 0;
  rawPayload.set(volumeData, offset);
  offset += volumeData.byteLength;
  if (hasTint) {
    rawPayload.set(tintData, offset);
    offset += tintBytes;
  }
  if (hasHero) {
    rawPayload.set(heroData, offset);
    offset += heroBytes;
  }
  if (hasHeroTint) {
    rawPayload.set(heroTintData, offset);
    offset += heroTintBytes;
  }
  if (hasSplats) {
    const splatBytes = new Uint8Array(splatData.buffer, splatData.byteOffset, splatData.byteLength);
    rawPayload.set(splatBytes, offset);
  }
  const gzPayload = new Uint8Array(gzipSync(rawPayload, { level: version === CVOL_VERSION_V4 ? 6 : 9 }));

  let flags = CVOL_FLAG_GZIP_PAYLOAD;
  if (hasTint) flags |= CVOL_FLAG_TINT_VOLUME;
  if (hasHero) flags |= CVOL_FLAG_HERO_ATLAS;
  if (hasHeroTint) flags |= CVOL_FLAG_HERO_TINT;
  if (hasSplats) flags |= CVOL_FLAG_SPLATS;

  const out = new Uint8Array(headerBytes + gzPayload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, headerBytes);
  view.setUint32(0, CVOL_MAGIC, true);
  view.setUint32(4, version, true);
  view.setUint32(8, header.volW >>> 0, true);
  view.setUint32(12, header.volH >>> 0, true);
  view.setUint32(16, header.volD >>> 0, true);
  view.setUint32(20, (hasTint ? header.tintW : 0) >>> 0, true);
  view.setUint32(24, (hasTint ? header.tintH : 0) >>> 0, true);
  view.setUint32(28, (hasTint ? header.tintD : 0) >>> 0, true);
  view.setUint32(32, flags >>> 0, true);
  view.setFloat32(36, header.aspectX, true);
  view.setFloat32(40, header.aspectY, true);
  view.setFloat32(44, header.aspectZ, true);
  view.setFloat32(48, header.emissionGain, true);

  if (version === CVOL_VERSION_V3 || version === CVOL_VERSION_V4) {
    view.setUint32(52, (hasHero ? header.heroW : 0) >>> 0, true);
    view.setUint32(56, (hasHero ? header.heroH : 0) >>> 0, true);
    view.setUint32(60, (hasHero ? header.heroD : 0) >>> 0, true);
    view.setUint32(64, (hasHero ? heroes.length : 0) >>> 0, true);
    for (let i = 0; i < 2; i += 1) {
      const base = 68 + i * CVOL_HERO_STRIDE_BYTES;
      const h = hasHero ? heroes[i] : null;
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
      view.setUint32(140, splatCount >>> 0, true);
      view.setUint32(144, 0, true);
      view.setUint32(148, 0, true);
    }
  }
  out.set(gzPayload, headerBytes);
  return out;
}

function evalRidgeY(px, pz, blk, f0, worl, ridg) {
  return (
    blk.ridgeBaseY +
    blk.ridgeSlopeX * px +
    0.08 * Math.sin(px * 2.1 + 0.4) +
    0.038 * Math.sin(px * 5.3 - 0.7) +
    0.045 * Math.cos(pz * 2.4 - 0.3) +
    (f0 - 0.5) * 0.11 +
    (worl - 0.5) * 0.075 +
    (ridg - 0.5) * 0.04
  );
}

/**
 * Evaluate composable manifest-driven 3D macro primitives at world-normalized `p_l` = (px, py, pz).
 */
function evaluateMacroBlocks(px, py, pz, blocks, aspect) {
  const f0 = sampleFbmLUT(px * 0.48 + 0.13, py * 0.48 - 0.21, pz * 0.48 + 0.37);
  const f1 = sampleFbmLUT(px * 1.15 - 0.31, py * 1.15 + 0.19, pz * 1.15 - 0.27);
  const worl = sampleWorleyLUT(px * 0.72 + (f0 - 0.5) * 0.18, py * 0.72, pz * 0.72);
  const worlFine = sampleWorleyLUT(px * 1.85 + 0.23, py * 1.85 - 0.17, pz * 1.85 + 0.41);
  const ridg = sampleRidgedLUT(px * 0.85 + (f0 - 0.5) * 0.22, py * 0.85, pz * 0.85);
  const ridgFine = sampleRidgedLUT(px * 2.1 + 0.41, py * 2.1, pz * 2.1 - 0.19);
  const billow = clamp(worl * 0.50 + f0 * 0.32 + f1 * 0.18, 0, 1);

  // Strict inscribed organic spherical envelope: guaranteed 0.000 before reaching any box face/corner.
  const rBox = Math.max(
    Math.abs(px) / aspect[0],
    Math.abs(py) / aspect[1],
    Math.abs(pz) / aspect[2],
  );
  const rSph = Math.hypot(px / aspect[0], py / aspect[1], pz / aspect[2]);
  const envNoise = (f0 - 0.5) * 0.24 + (worl - 0.5) * 0.16;
  const outerEnv = smoothstep(0.93, 0.56, rSph + envNoise) * smoothstep(0.97, 0.82, rBox);
  if (outerEnv <= 0.002) {
    return { dust: 0, gas: 0, tintR: 0.85, tintG: 0.32, tintB: 0.44 };
  }

  let dust = 0;
  let gas = 0;
  let wTintSum = 0;
  let tR = 0;
  let tG = 0;
  let tB = 0;
  const addTint = (col, weight) => {
    if (weight <= 1e-4) return;
    tR += col[0] * weight;
    tG += col[1] * weight;
    tB += col[2] * weight;
    wTintSum += weight;
  };

  let reflClear = 0;

  for (let bi = 0; bi < blocks.length; bi += 1) {
    const blk = blocks[bi];
    if (blk.type === 'overarching-arch') {
      const [cx, cy, cz] = blk.center;
      const rx = blk.archRadiusX;
      const ry = blk.archRadiusY;
      const rz = blk.archRadiusZ ?? 1.05;
      const wx = px - cx + (f0 - 0.5) * 0.24 + (ridg - 0.5) * 0.14;
      const wy = py - cy + (f1 - 0.5) * 0.20;
      const wz = pz - cz + (f0 - 0.5) * 0.22;

      const rShell3D = Math.hypot(wx / rx, wy / ry, wz / rz);
      const shellBand = Math.exp(-Math.pow((rShell3D - 0.95) / blk.archThickness, 2));
      const upperVault = smoothstep(-0.18, 0.34, wy / ry);
      const lateral = smoothstep(0.18, 0.95, Math.abs(wx / rx));
      const wrapFwd = blk.wrapForwardZ ?? 0.52;
      const zOffsetCurve = wrapFwd * (0.35 * lateral + 0.15 * upperVault) - 0.12;
      const zThick = blk.zThickness ?? 0.56;
      const zVault =
        Math.exp(-Math.pow((wz - zOffsetCurve) / zThick, 2)) * 0.85 +
        Math.exp(-Math.pow((wz + 0.42) / (zThick * 0.95), 2)) * 0.60;

      // Asymmetric sweeping right spire curling overhead & forward in 3D space.
      const plumeX = wx - (0.24 - 0.28 * smoothstep(0.1, 1.05, wy));
      const plumeZ = wz - wrapFwd * 0.22 * smoothstep(0.15, 0.95, wy);
      const rightPillar =
        Math.exp(-(plumeX * plumeX) / 0.10 - (plumeZ * plumeZ) / 0.42) *
        smoothstep(-0.08, 0.35, wy) *
        smoothstep(1.22, 0.60, wy);
      // Left diagonal flare sweeping up-left and forward in 3D.
      const diagD = (wx + 0.38) * 0.68 + (wy - 0.34) * 0.72;
      const diagZ = wz - wrapFwd * 0.28 * smoothstep(-0.2, 0.9, -wx / rx);
      const leftPlume =
        Math.exp(-(diagD * diagD) / 0.075 - (diagZ * diagZ) / 0.46) *
        smoothstep(-0.15, 0.35, wy) *
        smoothstep(1.08, 0.45, wy);

      // Localized sightline guard directly in front of Barnard 33 so close-ups stay crystal clear.
      const [scX, scY, scR, scZ] = blk.sightlineClear ?? [0.0, 0.02, 0.26, 0.05];
      const archSightClear =
        1 -
        smoothstep(scR, scR * 0.45, Math.hypot(px - scX, py - scY)) *
          smoothstep(scZ, scZ + 0.14, pz);

      let archBayClear = 1;
      if (blk.bayCarve) {
        const bc = blk.bayCarve.center;
        const br = blk.bayCarve.radii;
        const bDist =
          Math.hypot((px - bc[0]) / br[0], (py - bc[1]) / br[1], (pz - bc[2]) / br[2]) +
          (f0 - 0.5) * 0.28;
        archBayClear = 1 - smoothstep(1.06, 0.36, bDist) * (blk.bayCarve.strength ?? 0.90);
      }

      const str = 0.16 + 0.92 * Math.pow(smoothstep(0.36, 0.86, ridg * 0.62 + billow * 0.38), 1.65);
      const archShape =
        Math.max(shellBand * upperVault * 1.15 * (0.45 + 0.55 * zVault), Math.max(rightPillar * 0.92, leftPlume * 0.78)) *
        str *
        archSightClear *
        archBayClear;
      const gVal = archShape * (blk.gasGain ?? 0.58);
      const dVal = archShape * smoothstep(0.44, 0.82, f1 * 0.55 + worlFine * 0.45) * (blk.dustGain ?? 0.08);
      gas = Math.max(gas, gVal);
      dust = Math.max(dust, dVal);
      const crownMix = smoothstep(0.25, 0.95, wy);
      const cCore = blk.tintCore ?? [0.92, 0.30, 0.44];
      const cOuter = blk.tintOuter ?? [0.58, 0.24, 0.32];
      addTint(
        [
          cCore[0] * (1 - crownMix) + cOuter[0] * crownMix,
          cCore[1] * (1 - crownMix) + cOuter[1] * crownMix,
          cCore[2] * (1 - crownMix) + cOuter[2] * crownMix,
        ],
        (gVal + dVal * 0.6) * 0.9,
      );
    } else if (blk.type === 'ionization-wall') {
      const ridgeY = evalRidgeY(px, pz, blk, f0, worl, ridg);
      const dy = py - ridgeY;
      const above = smoothstep(-0.04, 0.09, dy) * smoothstep(blk.wallHeight, 0.18, dy);
      const crestBand = Math.exp(-Math.pow((dy - 0.04) / 0.055, 2));
      const zSurf =
        blk.zCenter +
        (blk.bowlCurveX ?? 0.38) * ((px * px) / (aspect[0] * aspect[0])) * 1.45 +
        (blk.bowlCurveY ?? 0.22) * smoothstep(0.0, 0.9, dy);
      const wz = pz - zSurf + (f0 - 0.5) * 0.14;
      // Localized sightline clear in front of Barnard 33 only, instead of slicing the whole nebula at one Z plane.
      const [scX, scY, scR, scZ] = blk.sightlineClear ?? [0.0, 0.02, 0.28, 0.02];
      const wallSightClear =
        1 -
        smoothstep(scR, scR * 0.45, Math.hypot(px - scX, py - scY)) *
          smoothstep(scZ, scZ + 0.12, pz);
      const zCurtain =
        (Math.exp(-(wz * wz) / (blk.zThickness * blk.zThickness)) +
          0.62 * Math.exp(-Math.pow((wz + 0.48) / (blk.zThickness * 1.15), 2))) *
        wallSightClear;
      const latFade = smoothstep(aspect[0] * 1.02, 0.35, Math.abs(px));
      const stream = 0.38 + 0.88 * Math.pow(smoothstep(0.28, 0.86, ridg * 0.55 + ridgFine * 0.45), 1.35);
      const gWall =
        (above * 0.56 + crestBand * (blk.crestBoost ?? 1.38)) *
        zCurtain *
        latFade *
        stream *
        (blk.gasGain ?? 0.86);
      gas = Math.max(gas, gWall);

      const cCrest = blk.tintCrest ?? [1.0, 0.30, 0.42];
      const cWall = blk.tintWall ?? [0.88, 0.10, 0.30];
      const crestT = clamp(crestBand * 1.1, 0, 1);
      addTint(
        [
          cWall[0] * (1 - crestT) + cCrest[0] * crestT,
          cWall[1] * (1 - crestT) + cCrest[1] * crestT,
          cWall[2] * (1 - crestT) + cCrest[2] * crestT,
        ],
        gWall * 1.45,
      );
    } else if (blk.type === 'molecular-ridge') {
      const ridgeY = evalRidgeY(px, pz, blk, f0, worl, ridg);
      const spineDepth =
        smoothstep(ridgeY + 0.06, ridgeY - 0.16, py) *
        smoothstep(
          ridgeY - (blk.continentThicknessY ?? 0.68) - (f0 - 0.5) * 0.45 - (worl - 0.5) * 0.35,
          ridgeY - 0.22,
          py,
        );
      const horseheadBay = Math.hypot(px * 0.95, Math.min(0, py + 0.10));
      const asymZBias = smoothstep(-0.35, 0.85, px) * 0.24 - smoothstep(-0.35, -1.05, px) * 0.26;
      const wingForwardZ = Math.max(0, (blk.wingForwardZ ?? 0.62) * smoothstep(0.24, 0.92, horseheadBay) + asymZBias);
      const zFrontLocal = (blk.zFront ?? 0.04) + wingForwardZ + (f0 - 0.5) * 0.18 + (worl - 0.5) * 0.12;
      const zBackLocal = (blk.zBack ?? -1.12) - asymZBias * 0.4 + (f0 - 0.5) * 0.28 + (ridg - 0.5) * 0.18;
      const zShelf =
        smoothstep(zBackLocal - 0.24, zBackLocal + 0.20, pz) *
        smoothstep(zFrontLocal + 0.10, zFrontLocal - 0.08, pz);
      const crestKeep = smoothstep(ridgeY - 0.28, ridgeY - 0.08, py);
      const cavityCarve = mixVal(smoothstep(0.24, 0.62, f0 * 0.55 + worl * 0.45), 1.0, crestKeep);
      const shelfBillow = smoothstep(0.18, 0.74, billow * 0.65 + worlFine * 0.35);
      let ridgeDust = spineDepth * zShelf * cavityCarve * mixVal(0.62, 1.0, shelfBillow) * (blk.dustGain ?? 0.96);

      // Asymmetric 3D continent lobes wrapping into +Z, deep -Z, and outer wings.
      if (Array.isArray(blk.lobes)) {
        for (let li = 0; li < blk.lobes.length; li += 1) {
          const lb = blk.lobes[li];
          const [cx, cy, cz] = lb.center;
          const [rx, ry, rz] = lb.radii;
          const dLb = sdEllipsoid(
            px + (f0 - 0.5) * 0.24 + (worl - 0.5) * 0.14,
            py + (f1 - 0.5) * 0.20 + (ridg - 0.5) * 0.12,
            pz + (f0 - 0.5) * 0.22 + (worlFine - 0.5) * 0.12,
            cx,
            cy,
            cz,
            rx,
            ry,
            rz,
          );
          const erodeAmt = lb.erode ?? 0.45;
          const lbTex = smoothstep(0.14 + erodeAmt * 0.35, 0.84, worl * 0.55 + ridg * 0.45);
          const lbDensity = smoothstep(0.22, -0.20, dLb) * mixVal(0.45, 1.0, lbTex) * (lb.dustGain ?? 0.88);
          ridgeDust = Math.max(ridgeDust, lbDensity);
        }
      }

      // Secondary coastal peaks & mini-pillars along the ionization cliff.
      if (Array.isArray(blk.peaks)) {
        for (let pi = 0; pi < blk.peaks.length; pi += 1) {
          const pk = blk.peaks[pi];
          const dPk = sdEllipsoid(
            px + (f1 - 0.5) * 0.06,
            py + (worlFine - 0.5) * 0.05,
            pz + (f0 - 0.5) * 0.06,
            pk.x,
            pk.y,
            pk.z,
            pk.rx,
            pk.ry,
            pk.rz,
          );
          const pkDensity = smoothstep(0.28, -0.18, dPk) * mixVal(0.75, 1.0, worlFine) * (pk.dustGain ?? 0.95);
          ridgeDust = Math.max(ridgeDust, pkDensity);
        }
      }

      // Sweeping translucent brown/ochre foreground dust veils in the lower flanks only (clear of Barnard 33 & Flame).
      const veilZ = Math.exp(-Math.pow((pz - 0.12 + (f0 - 0.5) * 0.14) / 0.26, 2)) * smoothstep(0.55, 0.02, pz);
      const veilY = smoothstep(-0.18, -0.45, py) * smoothstep(-1.45, -0.50, py);
      let veilClear = 1;
      if (Array.isArray(blk.veilClearZones)) {
        for (let zi = 0; zi < blk.veilClearZones.length; zi += 1) {
          const [cx, cy, rInner, rOuter] = blk.veilClearZones[zi];
          veilClear *= smoothstep(rInner, rOuter, Math.hypot(px - cx, py - cy));
        }
      }
      const veilTex = Math.pow(smoothstep(0.32, 0.84, ridg * 0.52 + worl * 0.48), 1.35);
      const fgVeil = veilZ * veilY * veilClear * veilTex * (blk.foregroundVeilGain ?? 0.14);
      const dTotal = Math.max(ridgeDust, fgVeil);
      dust = Math.max(dust, dTotal);

      const cRidge = blk.tintRidge ?? [0.56, 0.32, 0.24];
      const cVeil = blk.tintVeil ?? [0.76, 0.48, 0.30];
      const vMix = clamp(fgVeil / Math.max(dTotal, 0.05), 0, 1);
      addTint(
        [
          cRidge[0] * (1 - vMix) + cVeil[0] * vMix,
          cRidge[1] * (1 - vMix) + cVeil[1] * vMix,
          cRidge[2] * (1 - vMix) + cVeil[2] * vMix,
        ],
        dTotal * 0.95,
      );
    } else if (blk.type === 'outer-filament-halo') {
      const rxN = px / aspect[0];
      const ryN = py / aspect[1];
      const rzN = pz / aspect[2];
      // Asymmetric turbulent radial field so top-down & side views have ragged cosmic bays instead of a column.
      const rNorm =
        Math.hypot(rxN * 1.05, ryN * 0.95, rzN * (0.98 + 0.22 * Math.sin(rxN * 2.2))) +
        (f0 - 0.5) * 0.26 +
        (worl - 0.5) * 0.14;
      const haloBand = smoothstep(0.28, 0.60, rNorm) * smoothstep(1.02, 0.68, rNorm);
      if (haloBand > 0.002) {
        let clearW = 1;
        if (Array.isArray(blk.clearZones)) {
          for (let zi = 0; zi < blk.clearZones.length; zi += 1) {
            const [cx, cy, czRad, zThresh] = blk.clearZones[zi];
            const dXY = Math.hypot(px - cx, py - cy);
            clearW *=
              1 -
              smoothstep(czRad * 1.15, czRad * 0.55, dXY) *
                smoothstep(zThresh - 0.12, zThresh + 0.14, pz);
          }
        }
        const filGas =
          Math.pow(smoothstep(0.54, 0.90, ridg * 0.58 + ridgFine * 0.42), 1.95) *
          smoothstep(0.38, 0.80, f0 * 0.6 + worl * 0.4);
        const filDust =
          Math.pow(smoothstep(0.56, 0.92, worl * 0.52 + f1 * 0.48), 2.15) *
          smoothstep(0.46, 0.86, rNorm);
        const gHalo = haloBand * clearW * filGas * (blk.gasGain ?? 0.24);
        const dHalo = haloBand * clearW * filDust * (blk.dustGain ?? 0.14);
        gas = Math.max(gas, gHalo);
        dust = Math.max(dust, dHalo);
        const tWarm = blk.tintWarm ?? [0.88, 0.24, 0.38];
        const tCool = blk.tintCool ?? [0.46, 0.22, 0.38];
        const tDust = blk.tintDust ?? [0.30, 0.14, 0.10];
        const wcMix = smoothstep(0.35, 0.85, rNorm);
        addTint(
          [
            tWarm[0] * (1 - wcMix) + tCool[0] * wcMix,
            tWarm[1] * (1 - wcMix) + tCool[1] * wcMix,
            tWarm[2] * (1 - wcMix) + tCool[2] * wcMix,
          ],
          gHalo * 1.15,
        );
        addTint(tDust, dHalo * 0.85);
      }
    } else if (blk.type === 'reflection-cavity') {
      const [cx, cy, cz] = blk.center;
      const dx = px - cx;
      const dy = py - cy;
      const dz = pz - cz;
      const r = Math.hypot(dx * 0.95, dy * 1.05, dz * 1.15);
      const rad = blk.radius ?? 0.21;
      const nr = r / rad;
      if (nr < 1.65) {
        const wisp = 0.42 + 0.90 * Math.pow(smoothstep(0.28, 0.84, ridgFine * 0.60 + worl * 0.40), 1.3);
        const core = Math.exp(-nr * nr * 2.6) * wisp * (blk.gasGain ?? 1.15);
        gas = Math.max(gas, core);
        // Carve a pocket in the surrounding dark molecular shelf so NGC 2023 glows vividly!
        reflClear = Math.max(reflClear, smoothstep(1.15, 0.25, nr) * 0.82);
        const cCore = blk.tintCore ?? [0.72, 0.88, 1.0];
        const cEdge = blk.tintEdge ?? [0.24, 0.56, 0.98];
        const et = smoothstep(0.15, 0.95, nr);
        addTint(
          [
            cCore[0] * (1 - et) + cEdge[0] * et,
            cCore[1] * (1 - et) + cEdge[1] * et,
            cCore[2] * (1 - et) + cEdge[2] * et,
          ],
          core * 2.2,
        );
      }
    } else if (blk.type === 'star-halo-cloud') {
      const [cx, cy, cz] = blk.center;
      const r = Math.hypot((px - cx) * 0.9, (py - cy) * 0.9, (pz - cz) * 1.1);
      const rad = blk.radius ?? 0.34;
      const nr = r / rad;
      if (nr < 1.6) {
        const halo = Math.exp(-nr * nr * 2.2) * (0.58 + 0.48 * billow) * (blk.gasGain ?? 0.52);
        gas = Math.max(gas, halo);
        addTint(blk.tint ?? [0.46, 0.68, 1.0], halo * 1.65);
      }
    } else if (blk.type === 'branching-dust-tree-macro') {
      const [cx, cy, cz] = blk.center;
      const dx = px - cx;
      const dy = py - cy;
      const dz = pz - cz;
      const r = Math.hypot(dx * 0.92, dy * 0.86, dz * 0.94);
      const rad = blk.radius ?? 0.48;
      const nrRaw = r / rad;
      const nrWarped = nrRaw + (f0 - 0.5) * 0.52 + (worl - 0.5) * 0.34 + (ridg - 0.5) * 0.20;
      if (nrRaw < 1.52) {
        const cCore = blk.tintCore ?? [1.0, 0.62, 0.18];
        const cOut = blk.tintOuter ?? [0.95, 0.24, 0.08];
        const rt = smoothstep(0.14, 0.92, nrWarped);
        // Dominant fiery golden-orange tint across the entire 3D Flame zone so Alnitak's blue halo never bleeds in.
        const tintW = Math.exp(-nrRaw * nrRaw * 1.35) * 6.5;
        addTint(
          [
            cCore[0] * (1 - rt) + cOut[0] * rt,
            cCore[1] * (1 - rt) + cOut[1] * rt,
            cCore[2] * (1 - rt) + cOut[2] * rt,
          ],
          tintW,
        );
        const ragged = Math.pow(smoothstep(0.40, 0.88, worl * 0.52 + ridg * 0.48), 1.45);
        const haloFade = smoothstep(1.22, 0.48, nrWarped) * smoothstep(1.48, 0.88, nrRaw);
        const glow = Math.exp(-nrWarped * nrWarped * 2.1) * (0.20 + 0.95 * ragged) * haloFade * (blk.gasGain ?? 0.48);
        gas = Math.max(gas, glow);
      }
    } else if (blk.type === 'amphitheater-cavern') {
      const [cx, cy, cz] = blk.center ?? [0, 0, 0];
      const wx = px - cx + (f0 - 0.5) * 0.34 + (worl - 0.5) * 0.22 + (ridg - 0.5) * 0.14;
      const wy = py - cy + (f1 - 0.5) * 0.28 + (ridg - 0.5) * 0.14;
      const wz = pz - cz + (f0 - 0.5) * 0.34 + (worl - 0.5) * 0.22;
      // Asymmetric swept canyon walls (NO circular doughnut!) opening forward & up into NGC 6611 bay
      const armL = Math.exp(-Math.pow(Math.hypot((wx + 0.62) * 0.86, (wy + 0.08) * 0.72, (wz + 0.14) * 0.84) / 0.62, 2));
      const armR = Math.exp(-Math.pow(Math.hypot((wx - 0.72) * 0.82, (wy - 0.12) * 0.74, (wz + 0.24) * 0.86) / 0.66, 2));
      const backCliffs = Math.exp(-Math.pow(Math.hypot(wx * 0.72, (wy - 0.08) * 0.82, (wz + 0.54) * 0.94) / 0.74, 2));
      const skyMouth =
        smoothstep(0.68, 0.14, Math.hypot((wx + 0.04) * 1.05, (wy - 0.18) * 0.90)) *
        smoothstep(-0.28, 0.24, wz);
      const texContrast = Math.pow(smoothstep(0.32, 0.84, ridg * 0.52 + worl * 0.32 + f1 * 0.16), 1.65);
      // Continuous ragged dark bedrock floor beneath [-0.08, -0.45..-1.05, 0.08] so pillars never float
      const baseFloor =
        smoothstep(-0.28, -0.78, wy + (f0 - 0.5) * 0.20) *
        smoothstep(1.38, 0.32, Math.hypot((wx + 0.08) * 0.85, (wz - 0.06) * 0.95));
      const cliffBody = Math.max(armL, Math.max(armR, backCliffs)) * texContrast * (1 - skyMouth * 0.86);
      const cavGas =
        Math.exp(-Math.pow(Math.hypot((wx - 0.04) * 0.92, (wy - 0.28) * 0.88, (wz + 0.10) * 0.92) / 0.68, 2)) *
        Math.pow(smoothstep(0.30, 0.82, ridg * 0.58 + f1 * 0.42), 1.45) *
        (blk.gasGain ?? 0.74);
      const dWall = Math.max(cliffBody * 0.78, baseFloor * 0.96) * (0.45 + 0.55 * worl) * (blk.dustGain ?? 0.90);
      const gWall = Math.max(cavGas * (1 - dWall * 0.62), cliffBody * 0.56);
      gas = Math.max(gas, gWall);
      dust = Math.max(dust, dWall);
      const ionT = smoothstep(-0.22, 0.52, wy - Math.hypot(wx, wz) * 0.20);
      addTint(blk.tintCavity ?? [0.16, 0.78, 0.94], cavGas * ionT * 1.65);
      addTint(blk.tintWall ?? [0.98, 0.56, 0.18], (gWall * (1 - ionT * 0.6) + dWall * 0.45) * 1.25);
      addTint(blk.tintOuter ?? [0.44, 0.14, 0.09], (baseFloor + cliffBody * 0.45) * 0.85);
    } else if (blk.type === 'blister-cavity') {
      const [cx, cy, cz] = blk.center ?? [0, 0, 0];
      const wx = px - cx + (f0 - 0.5) * 0.34 + (worl - 0.5) * 0.24 + (ridg - 0.5) * 0.14;
      const wy = py - cy + (f1 - 0.5) * 0.30 + (ridg - 0.5) * 0.16;
      const wz = pz - cz + (f0 - 0.5) * 0.34 + (worl - 0.5) * 0.22;
      // Sweeping asymmetric Orion butterfly-wing nebula with craggy dark rifts & crisp localized Trapezium cavity (ZERO cotton ball!)
      const pWingE = Math.hypot((wx - 0.44) * 0.80, (wy - 0.08) * 0.96, (wz + 0.08) * 0.95);
      const pWingW = Math.hypot((wx + 0.48) * 0.78, (wy - 0.14) * 0.92, (wz + 0.14) * 0.96);
      const pSouth = Math.hypot((wx - 0.10) * 0.92, (wy + 0.46) * 0.88, (wz + 0.18) * 0.95);
      const pM43 = Math.hypot((wx + 0.32) * 1.35, (wy - 0.62) * 1.25, (wz - 0.08) * 1.25);
      const wingLobe =
        Math.exp(-pWingE * pWingE * 2.2) * 0.85 +
        Math.exp(-pWingW * pWingW * 2.0) * 0.88 +
        Math.exp(-pSouth * pSouth * 2.4) * 0.80 +
        Math.exp(-pM43 * pM43 * 3.8) * 0.62;
      const cavCut = smoothstep(0.32, 0.08, Math.hypot(wx * 1.15, wy * 1.15, (wz - 0.08) * 1.05));
      const filament = Math.pow(smoothstep(0.38, 0.88, ridg * 0.56 + worl * 0.26 + f1 * 0.18), 1.85);
      const darkRift = Math.pow(smoothstep(0.46, 0.86, worl * 0.58 + f0 * 0.42), 1.65);
      const frontOpen = 1 - smoothstep(-0.14, 0.38, wz) * smoothstep(0.50, 0.12, Math.hypot(wx, wy)) * 0.58;
      const gBl = wingLobe * filament * (1 - cavCut * 0.68) * frontOpen * (blk.gasGain ?? 0.64);
      const backDust = smoothstep(0.10, -0.52, wz) * Math.exp(-(wx * wx + wy * wy) * 0.85);
      const dBl = Math.max(backDust * 0.72, wingLobe * darkRift * 0.62) * (0.45 + 0.55 * worlFine) * (blk.dustGain ?? 0.82);
      gas = Math.max(gas, gBl);
      dust = Math.max(dust, dBl);
      const coreCyan = Math.exp(-Math.hypot(wx, wy, wz) * 2.4);
      addTint(blk.tintInner ?? [0.22, 0.84, 0.96], gBl * coreCyan * 2.2);
      addTint(blk.tintMid ?? [0.96, 0.24, 0.56], gBl * (1 - coreCyan * 0.55) * 1.8);
      addTint(blk.tintOuter ?? [0.58, 0.08, 0.24], (wingLobe * (1 - coreCyan) + dBl * 0.6) * 1.2);
    } else if (blk.type === 'carina-cliffs-complex') {
      const wx = px + (f0 - 0.5) * 0.34 + (worl - 0.5) * 0.22 + (ridg - 0.5) * 0.12;
      const wy = py + (f1 - 0.5) * 0.28 + (ridg - 0.5) * 0.14;
      const wz = pz + (f0 - 0.5) * 0.34 + (worl - 0.5) * 0.20;
      const rCar = Math.hypot(wx * 0.76, wy * 0.86, wz * 0.84);
      // Undulating diagonal Cosmic Cliffs cutting irregularly through teal/amber canyon bays (NO 50/50 dome!)
      const cliffLine = -0.14 + 0.28 * wx - 0.18 * wz + 0.16 * Math.sin(wx * 2.6 + wz * 1.4) + (f0 - 0.5) * 0.26;
      const cliffDelta = wy - cliffLine;
      const underCliff = smoothstep(0.14, -0.34, cliffDelta) * smoothstep(1.32, 0.26, Math.hypot(wx, wz));
      const cliffCrest = Math.exp(-Math.pow(cliffDelta / 0.16, 2)) * Math.pow(smoothstep(0.32, 0.86, ridg * 0.6 + worl * 0.4), 1.45);
      const cavBlue =
        (Math.exp(-Math.pow(Math.hypot((wx - 0.20) * 0.9, (wy - 0.26) * 0.9, (wz + 0.12) * 0.9) / 0.70, 2)) +
          Math.exp(-Math.pow(Math.hypot((wx + 0.28) * 1.0, (wy - 0.10) * 0.9, (wz + 0.22) * 0.9) / 0.64, 2)) * 0.72) *
        Math.pow(smoothstep(0.30, 0.84, ridg * 0.55 + f1 * 0.45), 1.55);
      const canyonFloor = Math.exp(-rCar * rCar * 1.35) * Math.pow(smoothstep(0.36, 0.86, worl * 0.5 + ridg * 0.5), 1.5) * 0.58;
      const keyHoleGap = smoothstep(0.30, 0.08, Math.hypot(wx, wy, wz));
      const gCar = Math.max(cavBlue * 0.88, cliffCrest * 1.05, canyonFloor) * (1 - keyHoleGap * 0.42) * (blk.gasGain ?? 0.76);
      const dCar = Math.max(underCliff * 0.92, canyonFloor * smoothstep(0.45, 0.95, worlFine) * 0.75) * (0.45 + 0.55 * worl) * (blk.dustGain ?? 0.88);
      gas = Math.max(gas, gCar);
      dust = Math.max(dust, dCar);
      addTint(blk.tintCavity ?? [0.20, 0.78, 0.96], cavBlue * 1.8);
      addTint(blk.tintGold ?? [1.0, 0.48, 0.16], (cliffCrest * 1.75 + underCliff * 0.52));
      addTint(blk.tintOuter ?? [0.58, 0.14, 0.10], (canyonFloor + dCar * 0.55) * 0.95);
    } else if (blk.type === 'trifid-macro') {
      const [cx, cy, cz] = blk.center ?? [0, -0.14, 0];
      const [rcx, rcy, rcz] = blk.reflCenter ?? [-0.08, 0.56, 0.08];
      const ex = px - cx + (f0 - 0.5) * 0.22 + (worl - 0.5) * 0.14;
      const ey = py - cy + (f1 - 0.5) * 0.20 + (ridg - 0.5) * 0.10;
      const ez = pz - cz + (f0 - 0.5) * 0.22 + (worl - 0.5) * 0.14;
      const rEm = Math.hypot(ex * 1.12, ey * 1.10, ez * 1.14);
      const ang = Math.atan2(ey, ex);
      const laneW = Math.max(
        Math.exp(-Math.pow(Math.sin((ang - 0.28) * 0.5) * rEm / 0.10, 2)),
        Math.max(
          Math.exp(-Math.pow(Math.sin((ang - 2.38) * 0.5) * rEm / 0.10, 2)),
          Math.exp(-Math.pow(Math.sin((ang - 4.45) * 0.5) * rEm / 0.10, 2)),
        ),
      ) * smoothstep(0.05, 0.24, rEm) * smoothstep(0.95, 0.45, Math.abs(ez));
      const cloudTex = Math.pow(smoothstep(0.30, 0.84, ridg * 0.5 + billow * 0.5), 1.45);
      const emCloud = Math.exp(-rEm * rEm * 2.5) * (0.28 + 0.86 * cloudTex) * (1 - laneW * 0.88) * (blk.gasGain ?? 0.80);
      const dLane = laneW * smoothstep(0.92, 0.25, rEm) * (0.50 + 0.50 * worlFine) * (blk.dustGain ?? 0.86);

      const rx = px - rcx + (f0 - 0.5) * 0.24;
      const ry = py - rcy + (f1 - 0.5) * 0.22;
      const rz = pz - rcz + (f0 - 0.5) * 0.24;
      const rRef = Math.hypot(rx * 1.18, ry * 1.12, rz * 1.18);
      const refCloud = Math.exp(-rRef * rRef * 2.8) * (0.30 + 0.86 * (ridg * 0.6 + f1 * 0.4)) * (blk.gasGain ?? 0.80);

      gas = Math.max(gas, emCloud, refCloud * 0.86);
      dust = Math.max(dust, dLane);
      addTint(blk.tintEmission ?? [1.0, 0.22, 0.44], emCloud * 2.1);
      addTint(blk.tintReflection ?? [0.28, 0.72, 1.0], refCloud * 2.2);
      addTint(blk.tintOuter ?? [0.56, 0.12, 0.28], (emCloud * smoothstep(0.35, 0.95, rEm) + dLane * 0.4));
    } else if (blk.type === 'rosette-wreath') {
      const [cx, cy, cz] = blk.center ?? [0, 0, 0];
      const wx = px - cx + (f0 - 0.5) * 0.26 + (worl - 0.5) * 0.16;
      const wy = py - cy + (f1 - 0.5) * 0.26 + (ridg - 0.5) * 0.14;
      const wz = pz - cz + (f0 - 0.5) * 0.26 + (worl - 0.5) * 0.16;
      const r3 = Math.hypot(wx * 0.92, wy * 0.96, wz * 0.96);
      const cavR = blk.cavityRadius ?? 0.50;
      const cavClear = smoothstep(cavR * 0.86, cavR * 1.38, r3 + (worl - 0.5) * 0.14);
      const petalMod = 0.68 + 0.32 * Math.sin(Math.atan2(wy, wx) * 5.0 + wz * 1.6) * Math.cos(Math.atan2(wz, wx) * 3.0);
      const texPetal = Math.pow(smoothstep(0.36, 0.86, ridg * 0.56 + f1 * 0.44), 1.68);
      const wreathBand = Math.exp(-Math.pow((r3 - 0.84) / 0.34, 2)) * petalMod * cavClear * texPetal;
      const gRos = wreathBand * (blk.gasGain ?? 0.72);
      const dRos = wreathBand * smoothstep(cavR * 1.02, 0.98, r3) * (0.45 + 0.55 * worl) * (blk.dustGain ?? 0.84);
      gas = Math.max(gas, gRos);
      dust = Math.max(dust, dRos);
      const rimT = smoothstep(cavR + 0.26, cavR + 0.02, r3);
      addTint(blk.tintInner ?? [0.26, 0.82, 0.98], gRos * rimT * 1.9);
      addTint(blk.tintPetal ?? [1.0, 0.18, 0.34], gRos * (1 - rimT * 0.55) * 1.75);
      addTint(blk.tintOuter ?? [0.56, 0.10, 0.20], dRos * 0.85);
    }
  }

  // Apply NGC 2023 / reflection cavity carving on macro dust.
  if (reflClear > 0) {
    dust *= 1 - reflClear;
  }

  const invW = wTintSum > 1e-4 ? 1 / wTintSum : 0;
  return {
    dust: clamp(dust * outerEnv, 0, 1),
    gas: clamp(gas * outerEnv, 0, 1),
    tintR: invW > 0 ? clamp(tR * invW, 0, 1) : 0.85,
    tintG: invW > 0 ? clamp(tG * invW, 0, 1) : 0.32,
    tintB: invW > 0 ? clamp(tB * invW, 0, 1) : 0.44,
  };
}

function mixVal(a, b, t) {
  return a + (b - a) * clamp(t, 0, 1);
}

/**
 * Evaluate a composable high-resolution 128³ Hero tile at local normalized `[-1, 1]³` coordinates.
 */
function evaluateHeroSample(lx, ly, lz, heroSpec) {
  const rLocal = Math.hypot(lx, ly, lz);
  const feather =
    heroSpec.type === 'branching-dust-tree'
      ? smoothstep(0.96, 0.56, rLocal)
      : smoothstep(0.96, 0.62, rLocal);
  if (feather <= 0.001) return { dust: 0, gas: 0, tintR: 0.1, tintG: 0.05, tintB: 0.04 };

  const f0 = sampleFbmLUT(lx * 1.1 + 0.19, ly * 1.1 - 0.31, lz * 1.1 + 0.43);
  const f1 = sampleFbmLUT(lx * 2.5 - 0.13, ly * 2.5 + 0.27, lz * 2.5 - 0.19);
  const worl = sampleWorleyLUT(lx * 1.55 + 0.07, ly * 1.55 + 0.21, lz * 1.55 - 0.11);
  const worlFine = sampleWorleyLUT(lx * 3.4 - 0.29, ly * 3.4 + 0.11, lz * 3.4 + 0.37);
  const ridg = sampleRidgedLUT(lx * 1.85 + (f0 - 0.5) * 0.18, ly * 1.85, lz * 1.85);

  if (heroSpec.type === 'hero-pillar-sculpture') {
    const wx = lx + (f0 - 0.5) * 0.055 + (worl - 0.5) * 0.042 + (worlFine - 0.5) * 0.032 + (ridg - 0.5) * 0.024;
    const wy = ly + (f0 - 0.5) * 0.050 + (worlFine - 0.5) * 0.036 + (ridg - 0.5) * 0.022;
    const wz = lz + (f1 - 0.5) * 0.055 + (worl - 0.5) * 0.042 + (worlFine - 0.5) * 0.030;

    // 1. Flared muscular equine neck & mane rising directly out of the macro ridge (NO horizontal saucer slab!)
    let d = sdCapsuleTapered(wx, wy, wz, 0.08, -0.92, -0.02, 0.16, -0.22, 0.00, 0.40, 0.23);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.16, -0.22, 0.00, 0.07, 0.21, 0.00, 0.23, 0.185), 0.07);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.21, 0.12, -0.04, 0.30, -0.58, -0.06, 0.15, 0.26), 0.085);
    // 2. Crown, sculpted ear crest, overhanging downward-angled left-facing muzzle & jaw
    d = smin(d, sdEllipsoid(wx, wy, wz, -0.01, 0.28, 0.01, 0.185, 0.175, 0.185), 0.055);
    d = smin(d, sdEllipsoid(wx, wy, wz, 0.09, 0.45, -0.02, 0.078, 0.12, 0.092), 0.034);
    d = smin(d, sdEllipsoid(wx, wy, wz, -0.05, 0.40, 0.02, 0.076, 0.098, 0.088), 0.034);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.01, 0.28, 0.02, -0.31, 0.17, 0.04, 0.162, 0.126), 0.045);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.31, 0.17, 0.04, -0.53, -0.03, 0.04, 0.126, 0.088), 0.038);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.39, -0.07, 0.03, -0.18, 0.01, 0.02, 0.076, 0.092), 0.032);
    // 3. Organic 3D shoulder buttresses blending smoothly downward into the dark continent
    d = smin(d, sdEllipsoid(wx, wy, wz, 0.24, -0.68, -0.14, 0.28, 0.28, 0.24), 0.10);
    d = smin(d, sdEllipsoid(wx, wy, wz, -0.18, -0.78, 0.08, 0.26, 0.26, 0.22), 0.10);

    // 4. Deep crisp concave equine throat bay undercut & nostril/cheek sculptural cleft
    d = smax(d, -sdEllipsoid(wx, wy, wz, -0.23, -0.21, 0.02, 0.215, 0.195, 0.28), 0.032);
    d = smax(d, -sdEllipsoid(wx, wy, wz, -0.30, 0.02, 0.14, 0.080, 0.070, 0.09), 0.028);

    // 5. Sculpt billowing Hubble-IR Worley mountain crags directly into the outer dust surface
    const crag = (0.5 - worl) * 0.072 + (0.5 - worlFine) * 0.048 + (0.5 - ridg) * 0.032;
    const dSculpt = d + crag;

    // Silky translucent outer wisp transition + seamless vertical bottom feather into macro ridge
    const coreMask = smoothstep(0.056, -0.052, dSculpt);
    const skinBillow = mixVal(0.74, 1.0, smoothstep(0.16, 0.72, worl * 0.54 + worlFine * 0.46));
    const coreKeep = smoothstep(-0.05, -0.18, dSculpt);
    const bottomMerge = smoothstep(-0.94, -0.50, ly);
    const dust = clamp(coreMask * mixVal(skinBillow, 1.0, coreKeep) * feather * bottomMerge, 0, 1);

    return { dust, gas: 0, tintR: 0.04, tintG: 0.02, tintB: 0.015 };
  }

  if (heroSpec.type === 'branching-dust-tree') {
    const heroFeather = smoothstep(0.90, 0.48, rLocal);
    if (heroFeather <= 0.001) return { dust: 0, gas: 0, tintR: 0.1, tintG: 0.05, tintB: 0.04 };
    const wx = lx + (f0 - 0.5) * 0.24 + (worl - 0.5) * 0.16 + (ridg - 0.5) * 0.10;
    const wy = ly + (f1 - 0.5) * 0.24 + (worlFine - 0.5) * 0.14 + (ridg - 0.5) * 0.09;
    const wz = lz + (f0 - 0.5) * 0.24 + (worl - 0.5) * 0.16 + (ridg - 0.5) * 0.08;

    // 1. Blazing, deeply asymmetric ragged fiery golden-orange 3D nebula lobes (ZERO spherical halo rim!).
    const rWarp = Math.hypot(wx * 1.05, wy * 0.92, wz * 1.05) + (f0 - 0.5) * 0.48 + (worl - 0.5) * 0.34 + (ridg - 0.5) * 0.20;
    const lobeNE = Math.exp(-Math.pow(Math.hypot((wx - 0.26) * 0.90, (wy - 0.24) * 0.95, (wz - 0.16) * 1.05) / 0.40, 2));
    const lobeNW = Math.exp(-Math.pow(Math.hypot((wx + 0.32) * 0.88, (wy - 0.18) * 1.0, (wz + 0.16) * 0.95) / 0.42, 2));
    const lobeSW = Math.exp(-Math.pow(Math.hypot((wx + 0.26) * 0.95, (wy + 0.28) * 0.90, (wz - 0.20) * 1.0) / 0.42, 2));
    const lobeSE = Math.exp(-Math.pow(Math.hypot((wx - 0.18) * 1.05, (wy + 0.26) * 0.95, (wz + 0.20) * 0.95) / 0.38, 2));
    const lobeBack = Math.exp(-Math.pow(Math.hypot((wx - 0.06) * 1.0, (wy - 0.06) * 1.05, (wz + 0.30) * 0.85) / 0.38, 2));
    const lobeFront = Math.exp(-Math.pow(Math.hypot((wx + 0.12) * 1.0, (wy - 0.04) * 1.05, (wz - 0.28) * 0.85) / 0.38, 2));
    const cloudTex = Math.pow(smoothstep(0.28, 0.86, ridg * 0.52 + worl * 0.30 + f1 * 0.18), 1.45);
    const outerRagged = smoothstep(0.76, 0.24, rWarp + (worl - 0.5) * 0.26);
    const rawGas =
      (Math.exp(-rWarp * rWarp * 2.8) * 0.72 +
        (lobeNE * 0.78 + lobeNW * 0.86 + lobeSW * 0.78 + lobeSE * 0.66 + lobeBack * 0.72 + lobeFront * 0.68)) *
      (0.30 + 0.98 * cloudTex) *
      outerRagged;

    // 2. Gracefully tapered S-curved central 3D dark canyon + organic branching veins spanning full 3D lobes.
    let dt = sdCapsuleTapered(wx, wy, wz, 0.16, 0.58, -0.14, 0.07, 0.18, 0.06, 0.034, 0.125);
    dt = smin(dt, sdCapsuleTapered(wx, wy, wz, 0.07, 0.18, 0.06, -0.04, -0.16, 0.02, 0.125, 0.118), 0.055);
    dt = smin(dt, sdCapsuleTapered(wx, wy, wz, -0.04, -0.16, 0.02, -0.16, -0.58, -0.10, 0.118, 0.038), 0.055);
    // Deep Z-core rib & polar X/Z cross-arms so top-down & side views show deep ragged canyons across the entire cloud.
    dt = smin(dt, sdCapsuleTapered(wx, wy, wz, 0.04, 0.08, -0.54, -0.04, -0.06, 0.54, 0.045, 0.052), 0.060);
    dt = smin(dt, sdCapsuleTapered(wx, wy, wz, 0.64, -0.12, -0.12, 0.04, -0.04, 0.02, 0.095, 0.108), 0.055);
    const veins = [
      [0.06, 0.16, 0.05, -0.34, 0.44, 0.30, 0.082, 0.026],
      [-0.34, 0.44, 0.30, -0.52, 0.54, 0.42, 0.028, 0.012],
      [0.02, 0.02, -0.04, -0.40, 0.10, -0.34, 0.084, 0.028],
      [-0.40, 0.10, -0.34, -0.58, -0.02, -0.44, 0.030, 0.012],
      [-0.04, -0.18, 0.06, -0.42, -0.36, 0.34, 0.080, 0.026],
      [0.08, 0.22, -0.05, 0.40, 0.34, -0.34, 0.070, 0.024],
      [0.02, -0.14, 0.05, 0.38, -0.40, 0.34, 0.074, 0.026],
      [0.04, 0.14, 0.06, -0.22, 0.34, -0.48, 0.072, 0.022],
      [-0.02, -0.10, -0.06, 0.24, -0.30, 0.48, 0.072, 0.022],
    ];
    for (let i = 0; i < veins.length; i += 1) {
      const b = veins[i];
      dt = smin(dt, sdCapsuleTapered(wx, wy, wz, b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]), 0.042);
    }

    const dtCrag = dt + (0.5 - worlFine) * 0.058 + (0.5 - ridg) * 0.038;
    const branchCarve = smoothstep(0.048, -0.026, dtCrag);
    const dustContain = smoothstep(0.84, 0.42, rLocal + (f0 - 0.5) * 0.28);
    const filamentDust = branchCarve * mixVal(0.86, 1.0, worlFine * 0.65 + ridg * 0.35) * dustContain;
    const dust = clamp(filamentDust * heroFeather, 0, 1);
    const gas = clamp(rawGas * (1 - smoothstep(0.05, 0.22, dust)) * heroFeather, 0, 1.35);

    return { dust, gas, tintR: 1.0, tintG: 0.78, tintB: 0.52 };
  }

  if (heroSpec.type === 'hero-pillars-trio') {
    const wx = lx + (f0 - 0.5) * 0.08 + (worl - 0.5) * 0.055 + (ridg - 0.5) * 0.032;
    const wy = ly + (f1 - 0.5) * 0.07 + (worlFine - 0.5) * 0.042 + (ridg - 0.5) * 0.025;
    const wz = lz + (f0 - 0.5) * 0.08 + (worl - 0.5) * 0.055 + (worlFine - 0.5) * 0.038;

    // Pillar I (left/tallest, 7 ly) + forked knobby EGG fingers + 3D Z offset
    let d1 = sdCapsuleTapered(wx, wy, wz, -0.44, -0.92, -0.08, -0.30, 0.14, 0.04, 0.23, 0.13);
    d1 = smin(d1, sdCapsuleTapered(wx, wy, wz, -0.30, 0.14, 0.04, -0.24, 0.62, 0.10, 0.13, 0.105), 0.055);
    d1 = smin(d1, sdEllipsoid(wx, wy, wz, -0.24, 0.60, 0.10, 0.135, 0.125, 0.125), 0.045);
    d1 = smin(d1, sdCapsuleTapered(wx, wy, wz, -0.29, 0.58, 0.12, -0.37, 0.77, 0.15, 0.052, 0.024), 0.028);
    d1 = smin(d1, sdCapsuleTapered(wx, wy, wz, -0.19, 0.56, 0.08, -0.13, 0.74, 0.05, 0.048, 0.022), 0.028);

    // Pillar II (middle spire)
    let d2 = sdCapsuleTapered(wx, wy, wz, 0.02, -0.92, 0.00, 0.08, 0.04, 0.06, 0.18, 0.095);
    d2 = smin(d2, sdCapsuleTapered(wx, wy, wz, 0.08, 0.04, 0.06, 0.12, 0.36, 0.08, 0.095, 0.082), 0.045);
    d2 = smin(d2, sdEllipsoid(wx, wy, wz, 0.13, 0.36, 0.08, 0.115, 0.105, 0.105), 0.038);
    d2 = smin(d2, sdCapsuleTapered(wx, wy, wz, 0.10, 0.38, 0.09, 0.07, 0.52, 0.10, 0.042, 0.018), 0.024);

    // Pillar III (right/compact eastern column)
    let d3 = sdCapsuleTapered(wx, wy, wz, 0.36, -0.92, 0.04, 0.41, -0.12, 0.11, 0.16, 0.085);
    d3 = smin(d3, sdCapsuleTapered(wx, wy, wz, 0.41, -0.12, 0.11, 0.42, 0.14, 0.14, 0.085, 0.076), 0.038);
    d3 = smin(d3, sdEllipsoid(wx, wy, wz, 0.42, 0.13, 0.14, 0.098, 0.095, 0.095), 0.032);

    // Shared sculptural base bridge blending smoothly into the dark M16 cavity wall
    const baseFoot = sdEllipsoid(wx, wy, wz, 0.0, -0.82, -0.02, 0.62, 0.24, 0.32);
    let d = Math.min(d1, Math.min(d2, d3));
    d = smin(d, baseFoot, 0.10);
    // Undercut concave erosions around mid-waists for dramatic 3D relief
    d = smax(d, -sdEllipsoid(wx, wy, wz, -0.14, 0.18, 0.12, 0.12, 0.16, 0.20), 0.04);
    d = smax(d, -sdEllipsoid(wx, wy, wz, 0.26, -0.02, 0.12, 0.11, 0.14, 0.18), 0.04);

    const crag = (0.5 - worl) * 0.095 + (0.5 - worlFine) * 0.068 + (0.5 - ridg) * 0.044;
    const dSculpt = d + crag;
    const dustMask = smoothstep(0.036, -0.032, dSculpt);
    const rimEvap = Math.exp(-Math.pow(dSculpt / 0.048, 2)) * (0.48 + 0.52 * ridg) * smoothstep(-0.62, 0.22, wy);
    const skinBillow = mixVal(0.82, 1.0, smoothstep(0.18, 0.76, worl * 0.55 + worlFine * 0.45));
    const dust = clamp(dustMask * mixVal(skinBillow, 1.0, smoothstep(-0.02, -0.14, dSculpt)) * feather, 0, 1);
    const gas = clamp(rimEvap * 0.88 * feather * (1 - smoothstep(0.30, 0.80, dust)), 0, 1);
    const evapT = clamp(gas * 1.4 * smoothstep(-0.2, 0.65, wy), 0, 1);
    return {
      dust,
      gas,
      tintR: mixVal(0.04, 1.0, evapT),
      tintG: mixVal(0.02, mixVal(0.68, 0.86, clamp(wy * 0.6 + 0.4, 0, 1)), evapT),
      tintB: mixVal(0.015, mixVal(0.30, 0.96, clamp(wy * 0.6 + 0.4, 0, 1)), evapT),
    };
  }

  if (heroSpec.type === 'hero-eagle-spire') {
    const wx = lx + (f0 - 0.5) * 0.09 + (worl - 0.5) * 0.06;
    const wy = ly + (f1 - 0.5) * 0.08 + (worlFine - 0.5) * 0.04;
    const wz = lz + (f0 - 0.5) * 0.09 + (worl - 0.5) * 0.06;
    let d = sdCapsuleTapered(wx, wy, wz, 0.04, -0.88, 0.02, -0.12, -0.18, -0.06, 0.34, 0.16);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.12, -0.18, -0.06, 0.06, 0.38, 0.04, 0.16, 0.11), 0.06);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.06, 0.38, 0.04, -0.04, 0.72, 0.08, 0.11, 0.048), 0.04);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.06, 0.12, -0.02, -0.34, 0.26, 0.10, 0.08, 0.03), 0.04);
    const crag = (0.5 - worl) * 0.095 + (0.5 - worlFine) * 0.062;
    const dSculpt = d + crag;
    const dust = clamp(smoothstep(0.038, -0.032, dSculpt) * feather, 0, 1);
    const rimEvap = Math.exp(-Math.pow(dSculpt / 0.052, 2)) * (0.4 + 0.6 * ridg);
    const gas = clamp(rimEvap * 0.90 * feather * (1 - smoothstep(0.30, 0.80, dust)), 0, 1);
    const evapT = clamp(gas * 1.4, 0, 1);
    return {
      dust,
      gas,
      tintR: mixVal(0.04, 0.92, evapT),
      tintG: mixVal(0.02, 0.68, evapT),
      tintB: mixVal(0.015, 0.34, evapT),
    };
  }

  if (heroSpec.type === 'hero-orion-core') {
    const wx = lx + (f0 - 0.5) * 0.16 + (worl - 0.5) * 0.11;
    const wy = ly + (f1 - 0.5) * 0.16 + (ridg - 0.5) * 0.08;
    const wz = lz + (f0 - 0.5) * 0.16 + (worl - 0.5) * 0.11;

    // Orion Bar: crisp inclined ionization front diagonal shelf in +X/-Y
    const barDist = (wx - 0.28) * 0.66 - (wy + 0.36) * 0.75;
    const barMask =
      Math.exp(-Math.pow(barDist / 0.11, 2)) *
      smoothstep(0.75, 0.15, Math.hypot((wx - 0.28) * 0.7, (wy + 0.36) * 0.7, (wz - 0.10) * 0.85));
    const barDust =
      Math.exp(-Math.pow((barDist + 0.09) / 0.08, 2)) *
      smoothstep(0.72, 0.22, Math.hypot(wx - 0.28, wy + 0.36, wz - 0.08)) *
      (0.45 + 0.55 * worlFine);

    // Fish's Mouth: narrow winding branching dark molecular fissure (NOT a floating round potato!)
    let dMouth = sdCapsuleTapered(wx, wy, wz, 0.74, 0.44, 0.20, 0.32, 0.32, 0.24, 0.11, 0.055);
    dMouth = smin(dMouth, sdCapsuleTapered(wx, wy, wz, 0.32, 0.32, 0.24, -0.02, 0.20, 0.26, 0.055, 0.024), 0.035);
    dMouth = smin(dMouth, sdCapsuleTapered(wx, wy, wz, 0.48, 0.38, 0.22, 0.22, 0.54, 0.14, 0.065, 0.022), 0.03);
    const mouthSculpt = dMouth + (0.5 - worlFine) * 0.075 + (0.5 - ridg) * 0.045;
    const mouthDust = smoothstep(0.042, -0.028, mouthSculpt) * smoothstep(0.84, 0.38, rLocal);

    const trapClear = smoothstep(0.16, 0.38, Math.hypot(wx + 0.25, wy - 0.09, wz + 0.12));
    const barRim = barMask * (0.45 + 0.55 * (ridg * 0.6 + worlFine * 0.4)) * 1.15;
    const dust = clamp(Math.max(mouthDust * 0.92, barDust * 0.42) * feather * trapClear, 0, 1);
    const gas = clamp(barRim * feather * (1 - dust * 0.55) * trapClear, 0, 1.05);
    const barT = clamp(gas * 1.25 * (1 - mouthDust), 0, 1);
    const cyanT = clamp(smoothstep(0.45, 0.12, Math.hypot(wx + 0.22, wy - 0.08, wz + 0.08)), 0, 1);
    return {
      dust,
      gas,
      tintR: mixVal(0.035, mixVal(1.0, 0.32, cyanT), barT),
      tintG: mixVal(0.018, mixVal(0.42, 0.86, cyanT), barT),
      tintB: mixVal(0.016, mixVal(0.66, 1.0, cyanT), barT),
    };
  }

  if (heroSpec.type === 'hero-keyhole') {
    const wx = lx + (f0 - 0.5) * 0.14 + (worl - 0.5) * 0.095;
    const wy = ly + (f1 - 0.5) * 0.14 + (worlFine - 0.5) * 0.075;
    const wz = lz + (f0 - 0.5) * 0.14 + (worl - 0.5) * 0.095;
    // Keyhole craggy branching dark molecular silhouette (lacy filament walls, no smooth pebble!)
    let dKey = sdCapsuleTapered(wx, wy, wz, -0.18, 0.28, 0.14, -0.26, -0.14, 0.18, 0.12, 0.09);
    dKey = smin(dKey, sdCapsuleTapered(wx, wy, wz, -0.26, -0.14, 0.18, -0.42, -0.68, 0.22, 0.09, 0.16), 0.05);
    dKey = smin(dKey, sdCapsuleTapered(wx, wy, wz, -0.24, -0.04, 0.16, -0.54, 0.16, 0.08, 0.075, 0.025), 0.035);
    const dKeySculpt = dKey + (0.5 - worl) * 0.105 + (0.5 - worlFine) * 0.068 + (0.5 - ridg) * 0.035;
    const keyDust = smoothstep(0.042, -0.034, dKeySculpt) * smoothstep(0.86, 0.40, rLocal);
    const rHom1 = Math.hypot((wx - 0.04) * 1.35, (wy - 0.08) * 1.15, (wz - 0.02) * 1.35);
    const rHom2 = Math.hypot((wx + 0.04) * 1.35, (wy + 0.08) * 1.15, (wz + 0.02) * 1.35);
    const homShell = Math.max(Math.exp(-Math.pow((rHom1 - 0.12) / 0.045, 2)), Math.exp(-Math.pow((rHom2 - 0.12) / 0.045, 2)));
    const dust = clamp(keyDust * 0.94 * feather, 0, 1);
    const gas = clamp((homShell * 1.0 + Math.exp(-Math.pow(dKeySculpt / 0.05, 2)) * 0.58) * feather * (1 - dust * 0.45), 0, 1.05);
    const homT = clamp(homShell * 1.3, 0, 1);
    const gasT = clamp(gas * 1.2, 0, 1);
    return {
      dust,
      gas,
      tintR: mixVal(0.035, mixVal(1.0, 0.42, homT), gasT),
      tintG: mixVal(0.016, mixVal(0.62, 0.90, homT), gasT),
      tintB: mixVal(0.014, mixVal(0.24, 1.0, homT), gasT),
    };
  }

  if (heroSpec.type === 'hero-mystic-mountain') {
    const wx = lx + (f0 - 0.5) * 0.12 + (worl - 0.5) * 0.085;
    const wy = ly + (f1 - 0.5) * 0.12 + (worlFine - 0.5) * 0.065;
    const wz = lz + (f0 - 0.5) * 0.12 + (worl - 0.5) * 0.085;
    let d = sdCapsuleTapered(wx, wy, wz, -0.06, -0.92, -0.02, -0.02, 0.06, 0.04, 0.40, 0.17);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.02, 0.06, 0.04, 0.02, 0.62, 0.06, 0.17, 0.052), 0.055);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.02, 0.18, 0.04, 0.36, 0.34, -0.08, 0.12, 0.032), 0.045);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.04, -0.12, 0.02, -0.38, 0.14, 0.10, 0.13, 0.036), 0.045);
    const dSculpt = d + (0.5 - worl) * 0.11 + (0.5 - worlFine) * 0.072 + (0.5 - ridg) * 0.042;
    const bottomMerge = smoothstep(-0.96, -0.45, ly);
    const dust = clamp(smoothstep(0.040, -0.036, dSculpt) * feather * bottomMerge, 0, 1);
    const jetD = sdCapsuleTapered(wx, wy, wz, -0.26, 0.72, -0.02, 0.32, 0.52, 0.14, 0.028, 0.028);
    const jetGas = smoothstep(0.042, -0.015, jetD) * (0.4 + 0.6 * f1) * 1.15;
    const rimGas = Math.exp(-Math.pow(dSculpt / 0.048, 2)) * (0.4 + 0.6 * ridg) * 0.88;
    const gas = clamp((rimGas + jetGas) * feather * (1 - dust * 0.55), 0, 1.15);
    const jetT = clamp(jetGas * 1.4, 0, 1);
    const gasT = clamp(gas * 1.3, 0, 1);
    return {
      dust,
      gas,
      tintR: mixVal(0.035, mixVal(1.0, 0.55, jetT), gasT),
      tintG: mixVal(0.018, mixVal(0.62, 0.92, jetT), gasT),
      tintB: mixVal(0.014, mixVal(0.26, 1.0, jetT), gasT),
    };
  }

  if (heroSpec.type === 'hero-trifid-canyon') {
    const wx = lx + (f0 - 0.5) * 0.10 + (worl - 0.5) * 0.06;
    const wy = ly + (f1 - 0.5) * 0.10 + (worlFine - 0.5) * 0.05;
    const wz = lz + (f0 - 0.5) * 0.10 + (worl - 0.5) * 0.06;
    let d = sdCapsuleTapered(wx, wy, wz, 0.0, 0.0, 0.0, 0.68, 0.22, 0.16, 0.095, 0.038);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.0, 0.0, 0.0, -0.52, 0.58, -0.18, 0.095, 0.034), 0.05);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.0, 0.0, 0.0, -0.26, -0.72, 0.14, 0.10, 0.038), 0.05);
    // Secondary dark root branches through depth Z so side/top-down views preserve the canyon web
    d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.04, 0.02, -0.58, -0.04, -0.04, 0.58, 0.068, 0.068), 0.05);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.34, 0.12, 0.08, 0.56, -0.24, -0.26, 0.052, 0.022), 0.035);
    d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.28, 0.30, -0.10, -0.58, 0.08, 0.26, 0.052, 0.022), 0.035);
    const dSculpt = d + (0.5 - worlFine) * 0.065 + (0.5 - ridg) * 0.04;
    const dust = clamp(smoothstep(0.048, -0.028, dSculpt) * feather, 0, 1);
    const rimGas = Math.exp(-Math.pow(dSculpt / 0.065, 2)) * (0.35 + 0.65 * (worl * 0.55 + f0 * 0.45)) * 0.65;
    const gas = clamp(rimGas * feather * (1 - dust * 0.7), 0, 1);
    const gasT = clamp(gas * 1.5, 0, 1);
    return {
      dust,
      gas,
      tintR: mixVal(0.03, 1.0, gasT),
      tintG: mixVal(0.014, 0.30, gasT),
      tintB: mixVal(0.016, 0.50, gasT),
    };
  }

  if (heroSpec.type === 'hero-rosette-trunks') {
    const isWest = heroSpec.variant === 1;
    const wx = lx + (f0 - 0.5) * 0.14 + (worl - 0.5) * 0.085;
    const wy = ly + (f1 - 0.5) * 0.14 + (worlFine - 0.5) * 0.065;
    const wz = lz + (f0 - 0.5) * 0.14 + (worl - 0.5) * 0.085;
    // Asymmetric sinuous elephant trunks & trailing wind-sculpted comet globules (zero mirror-image hands!)
    let d;
    if (!isWest) {
      d = sdCapsuleTapered(wx, wy, wz, 0.54, 0.32, 0.06, -0.24, 0.14, -0.08, 0.14, 0.036);
      d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.48, -0.22, -0.06, -0.18, -0.34, 0.10, 0.12, 0.030), 0.04);
      d = smin(d, sdCapsuleTapered(wx, wy, wz, 0.16, 0.06, 0.02, -0.08, -0.06, 0.14, 0.065, 0.022), 0.03);
      d = Math.min(d, sdEllipsoid(wx, wy, wz, -0.28, 0.38, 0.14, 0.075, 0.070, 0.065));
    } else {
      d = sdCapsuleTapered(wx, wy, wz, -0.52, -0.16, -0.06, 0.26, -0.04, 0.08, 0.15, 0.038);
      d = smin(d, sdCapsuleTapered(wx, wy, wz, -0.44, 0.28, 0.10, 0.12, 0.42, -0.12, 0.11, 0.028), 0.04);
      d = Math.min(d, sdEllipsoid(wx, wy, wz, 0.22, -0.36, -0.16, 0.072, 0.068, 0.065));
      d = Math.min(d, sdEllipsoid(wx, wy, wz, -0.04, 0.08, 0.20, 0.065, 0.060, 0.058));
    }
    const dSculpt = d + (0.5 - worl) * 0.09 + (0.5 - worlFine) * 0.058;
    const dust = clamp(smoothstep(0.042, -0.030, dSculpt) * feather, 0, 1);
    const evap = Math.exp(-Math.pow(dSculpt / 0.052, 2)) * (0.45 + 0.55 * ridg) * 0.85;
    const gas = clamp(evap * feather * (1 - dust * 0.55), 0, 1.0);
    const gasT = clamp(gas * 1.4, 0, 1);
    return {
      dust,
      gas,
      tintR: mixVal(0.038, 1.0, gasT),
      tintG: mixVal(0.016, 0.34, gasT),
      tintB: mixVal(0.016, 0.44, gasT),
    };
  }

  return { dust: 0, gas: 0, tintR: 0.1, tintG: 0.05, tintB: 0.04 };
}

function generateMacroSplats(gas3d, dust3d, tintR, tintG, tintB, volW, volH, volD, aspect, heroes, count = 480) {
  const out = new Float32Array(count * CVOL_SPLAT_FLOATS);
  let idx = 0;
  let attempts = 0;

  while (idx < count && attempts < count * 18) {
    const k = attempts++;
    const h0 = hash3(k, 17, 43);
    const h1 = hash3(k, 61, 89);
    const h2 = hash3(k, 113, 151);
    const h3 = hash3(k, 193, 241);
    const h4 = hash3(k, 281, 331);
    const h5 = hash3(k, 389, 439);

    const px = (h0 * 2 - 1) * aspect[0] * 0.82;
    const py = (h1 * 2 - 1) * aspect[1] * 0.82;
    const pz = (h2 * 2 - 1) * aspect[2] * 0.82;
    const rSph = Math.hypot(px / aspect[0], py / aspect[1], pz / aspect[2]);
    if (rSph > 0.84) continue;

    let insideHero = false;
    for (let hi = 0; hi < heroes.length; hi += 1) {
      const h = heroes[hi];
      const hr = Math.hypot(
        (px - h.centerX) / Math.max(h.halfExtentX, 0.05),
        (py - h.centerY) / Math.max(h.halfExtentY, 0.05),
        (pz - h.centerZ) / Math.max(h.halfExtentZ, 0.05),
      );
      if (hr < 1.05) {
        insideHero = true;
        break;
      }
    }
    if (insideHero) continue;

    const vx = clamp(Math.floor(((px / aspect[0]) * 0.5 + 0.5) * volW), 0, volW - 1);
    const vy = clamp(Math.floor((0.5 - (py / aspect[1]) * 0.5) * volH), 0, volH - 1);
    const vz = clamp(Math.floor(((pz / aspect[2]) * 0.5 + 0.5) * volD), 0, volD - 1);
    const vIdx = (vz * volH + vy) * volW + vx;
    const g = gas3d[vIdx];
    const d = dust3d[vIdx];
    if (g < 0.22 || d > 0.35) continue;

    const r = clamp(tintR[vIdx], 0.12, 1.0);
    const gr = clamp(tintG[vIdx], 0.10, 1.0);
    const b = clamp(tintB[vIdx], 0.10, 1.0);

    const s = mixVal(0.13, 0.28, h4);
    const base = idx * CVOL_SPLAT_FLOATS;
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    out[base + 3] = s * mixVal(0.7, 1.3, h3);
    out[base + 4] = s * mixVal(0.8, 1.45, h5);
    out[base + 5] = s * 0.9;
    out[base + 6] = (h5 - 0.5) * 1.8;
    out[base + 7] = r;
    out[base + 8] = gr;
    out[base + 9] = b;
    out[base + 10] = clamp(mixVal(0.045, 0.105, g * 0.7), 0.045, 0.105);
    out[base + 11] = (k % 16) + 0.10;
    idx += 1;
  }
  return out.subarray(0, idx * CVOL_SPLAT_FLOATS);
}

function buildMacroSceneVolumes(entry) {
  const [volW, volH, volD] = entry.volSize;
  const [tintW, tintH, tintD] = entry.tintSize ?? [volW, volH, volD];
  const aspect = entry.aspect;
  const blocks = entry.macroBlocks ?? [];
  const heroes = (entry.heroes ?? []).map((h, i, arr) => ({
    ...h,
    centerX: h.center[0],
    centerY: h.center[1],
    centerZ: h.center[2],
    halfExtentX: h.halfExtents[0],
    halfExtentY: h.halfExtents[1],
    halfExtentZ: h.halfExtents[2],
    tileUMin: i / arr.length,
    tileUMax: (i + 1) / arr.length,
  }));

  const n = volW * volH * volD;
  const dust3d = new Float32Array(n);
  const gas3d = new Float32Array(n);
  const tintR = new Float32Array(n);
  const tintG = new Float32Array(n);
  const tintB = new Float32Array(n);
  for (let vz = 0; vz < volD; vz += 1) {
    const nz = ((vz + 0.5) / volD) * 2 - 1;
    const pz = nz * aspect[2];
    for (let vy = 0; vy < volH; vy += 1) {
      const ny = 1 - ((vy + 0.5) / volH) * 2;
      const py = ny * aspect[1];
      for (let vx = 0; vx < volW; vx += 1) {
        const nx = ((vx + 0.5) / volW) * 2 - 1;
        const px = nx * aspect[0];
        const s = evaluateMacroBlocks(px, py, pz, blocks, aspect);
        const idx = (vz * volH + vy) * volW + vx;
        dust3d[idx] = s.dust;
        gas3d[idx] = s.gas;
        tintR[idx] = s.tintR;
        tintG[idx] = s.tintG;
        tintB[idx] = s.tintB;
      }
    }
  }

  const lights = entry.lights ?? [{ pos: [0.05, 0.90, 0.30], intensity: 2.6 }];
  const { volRgba, lightFloat } = bakeLightTransport3D(dust3d, gas3d, volW, volH, volD, lights);

  const sameTintDims = tintW === volW && tintH === volH && tintD === volD;
  const tn = tintW * tintH * tintD;
  const bounceRaw = new Float32Array(tn);
  const tintRgba = new Uint8Array(tn * 4);
  const invGamma = 1 / 1.85;
  for (let tz = 0; tz < tintD; tz += 1) {
    const nz = ((tz + 0.5) / tintD) * 2 - 1;
    const pz = nz * aspect[2];
    const vz = clamp(Math.floor(((tz + 0.5) / tintD) * volD), 0, volD - 1);
    for (let ty = 0; ty < tintH; ty += 1) {
      const ny = 1 - ((ty + 0.5) / tintH) * 2;
      const py = ny * aspect[1];
      const vy = clamp(Math.floor(((ty + 0.5) / tintH) * volH), 0, volH - 1);
      for (let tx = 0; tx < tintW; tx += 1) {
        const nx = ((tx + 0.5) / tintW) * 2 - 1;
        const px = nx * aspect[0];
        const vx = clamp(Math.floor(((tx + 0.5) / tintW) * volW), 0, volW - 1);
        const tIdx = (tz * tintH + ty) * tintW + tx;
        const vIdx = (vz * volH + vy) * volW + vx;
        const r = sameTintDims ? tintR[tIdx] : evaluateMacroBlocks(px, py, pz, blocks, aspect).tintR;
        const g = sameTintDims ? tintG[tIdx] : evaluateMacroBlocks(px, py, pz, blocks, aspect).tintG;
        const b = sameTintDims ? tintB[tIdx] : evaluateMacroBlocks(px, py, pz, blocks, aspect).tintB;
        tintRgba[tIdx * 4] = Math.round(Math.pow(clamp(r, 0, 1), invGamma) * 255);
        tintRgba[tIdx * 4 + 1] = Math.round(Math.pow(clamp(g, 0, 1), invGamma) * 255);
        tintRgba[tIdx * 4 + 2] = Math.round(Math.pow(clamp(b, 0, 1), invGamma) * 255);
        bounceRaw[tIdx] = (dust3d[vIdx] * 0.18 + gas3d[vIdx] * 0.94) * (0.20 + 0.80 * lightFloat[vIdx]);
      }
    }
  }
  const bounceBlur = boxBlur3DScalar(bounceRaw, tintW, tintH, tintD, 3);
  for (let i = 0; i < tn; i += 1) {
    tintRgba[i * 4 + 3] = Math.round(clamp(bounceBlur[i] * 1.45, 0, 1) * 255);
  }

  // Bake each 128^3 Hero tile (physical + spectral tint atlas).
  const tileSize = entry.heroTileSize ?? 128;
  const heroCount = heroes.length;
  const heroW = tileSize * heroCount;
  const heroH = tileSize;
  const heroD = tileSize;
  const heroAtlas = heroCount > 0 ? new Uint8Array(heroW * heroH * heroD * 4) : null;
  const heroTintAtlas = heroCount > 0 ? new Uint8Array(heroW * heroH * heroD * 4) : null;

  for (let hi = 0; hi < heroCount; hi += 1) {
    const hSpec = heroes[hi];
    const tnHero = tileSize * tileSize * tileSize;
    const hDust = new Float32Array(tnHero);
    const hGas = new Float32Array(tnHero);
    const hTR = new Float32Array(tnHero);
    const hTG = new Float32Array(tnHero);
    const hTB = new Float32Array(tnHero);
    for (let vz = 0; vz < tileSize; vz += 1) {
      const lz = ((vz + 0.5) / tileSize) * 2 - 1;
      for (let vy = 0; vy < tileSize; vy += 1) {
        const ly = 1 - ((vy + 0.5) / tileSize) * 2;
        for (let vx = 0; vx < tileSize; vx += 1) {
          const lx = ((vx + 0.5) / tileSize) * 2 - 1;
          const hs = evaluateHeroSample(lx, ly, lz, hSpec);
          const idx = (vz * tileSize + vy) * tileSize + vx;
          hDust[idx] = hs.dust;
          hGas[idx] = hs.gas;
          hTR[idx] = hs.tintR ?? 0.5;
          hTG[idx] = hs.tintG ?? 0.28;
          hTB[idx] = hs.tintB ?? 0.24;
        }
      }
    }
    const heroLights = hSpec.lights ?? [{ pos: [-0.15, 0.92, 0.15], intensity: 2.8 }];
    const { volRgba: tileRgba, lightFloat: hLight } = bakeLightTransport3D(
      hDust,
      hGas,
      tileSize,
      tileSize,
      tileSize,
      heroLights,
      14,
    );
    const hBounceRaw = new Float32Array(tnHero);
    for (let i = 0; i < tnHero; i += 1) {
      hBounceRaw[i] = (hDust[i] * 0.18 + hGas[i] * 0.94) * (0.20 + 0.80 * hLight[i]);
    }
    const hBounce = boxBlur3DScalar(hBounceRaw, tileSize, tileSize, tileSize, 3);
    const tileTint = new Uint8Array(tnHero * 4);
    for (let i = 0; i < tnHero; i += 1) {
      tileTint[i * 4] = Math.round(Math.pow(clamp(hTR[i], 0, 1), invGamma) * 255);
      tileTint[i * 4 + 1] = Math.round(Math.pow(clamp(hTG[i], 0, 1), invGamma) * 255);
      tileTint[i * 4 + 2] = Math.round(Math.pow(clamp(hTB[i], 0, 1), invGamma) * 255);
      tileTint[i * 4 + 3] = Math.round(clamp(hBounce[i] * 1.40, 0, 1) * 255);
    }

    const xOffset = hi * tileSize;
    for (let vz = 0; vz < tileSize; vz += 1) {
      for (let vy = 0; vy < tileSize; vy += 1) {
        const srcRow = (vz * tileSize + vy) * tileSize * 4;
        const dstRow = ((vz * heroH + vy) * heroW + xOffset) * 4;
        heroAtlas.set(tileRgba.subarray(srcRow, srcRow + tileSize * 4), dstRow);
        heroTintAtlas.set(tileTint.subarray(srcRow, srcRow + tileSize * 4), dstRow);
      }
    }
  }

  const splatData = generateMacroSplats(gas3d, dust3d, tintR, tintG, tintB, volW, volH, volD, aspect, heroes, 480);
  return { volRgba, tintRgba, heroAtlas, heroTintAtlas, heroW, heroH, heroD, heroes, splatData };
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

  const needsBrowser = entries.some((e) => e.version !== 3 && !e.macroBlocks);
  const browser = needsBrowser
    ? await chromium.launch({
        channel: 'chrome',
        headless: true,
      })
    : null;

  try {
    for (const entry of entries) {
      if (entry.id === 'b33-horsehead' && opts.only !== 'b33-horsehead') {
        console.log('[bake] Skipping b33-horsehead (authored by tools/bake-nebula-v4.mjs)');
        continue;
      }
      const [volW, volH, volD] = entry.volSize;
      const [tintW, tintH, tintD] = entry.tintSize ?? [volW, volH, volD];
      const [aspectX, aspectY, aspectZ] = entry.aspect;
      const outPath = path.resolve(entry.output);
      await fs.mkdir(path.dirname(outPath), { recursive: true });

      const t0 = performance.now();
      if (entry.version === 4 || entry.version === 3 || entry.macroBlocks) {
        const isV4 = entry.version === 4;
        const {
          volRgba,
          tintRgba,
          heroAtlas,
          heroTintAtlas,
          heroW,
          heroH,
          heroD,
          heroes,
          splatData,
        } = buildMacroSceneVolumes(entry);
        const packed = packCvolFile(
          {
            version: isV4 ? CVOL_VERSION_V4 : CVOL_VERSION_V3,
            volW,
            volH,
            volD,
            tintW,
            tintH,
            tintD,
            aspectX,
            aspectY,
            aspectZ,
            emissionGain: entry.emissionGain ?? 2.4,
            heroW,
            heroH,
            heroD,
            heroes,
          },
          volRgba,
          tintRgba,
          heroAtlas,
          isV4 ? heroTintAtlas : null,
          isV4 ? splatData : null,
        );
        await fs.writeFile(outPath, packed);
        const elapsedMs = (performance.now() - t0).toFixed(0);
        const splatCount = isV4 && splatData ? Math.floor(splatData.length / CVOL_SPLAT_FLOATS) : 0;
        console.log(
          `[bake] ${entry.id} (${isV4 ? 'v4' : 'v3'}): wrote ${(packed.byteLength / 1024 / 1024).toFixed(2)} MB -> ${entry.output} ` +
          `(macro ${volW}x${volH}x${volD}, tint ${tintW}x${tintH}x${tintD}, hero ${heroW}x${heroH}x${heroD} [${heroes.length} tiles], splats ${splatCount}, ${elapsedMs} ms)`,
        );
        continue;
      }

      const fallbackTint = entry.fallbackTint ?? [0.78, 0.38, 0.48];
      const lights = entry.lights ?? [{ pos: [0.05, 0.90, 0.30], intensity: 2.6 }];
      const srcPath = await resolveSourceFile(entry, opts.redownload);

      const lin = await decodeImageLinear(browser, srcPath, PREP_RES, PREP_RES, entry);
      const starFree = entry.starSuppression !== false ? suppressPointStars(lin, PREP_RES, PREP_RES) : lin;
      const profile = entry.depthProfile || 'cavity-shell';
      const prep = buildPrepFields(starFree, PREP_RES, PREP_RES, profile);
      const { dust3d, gas3d } = sculptPhysicalFields3D(prep, volW, volH, volD, profile);
      const { volRgba, lightFloat } = bakeLightTransport3D(dust3d, gas3d, volW, volH, volD, lights);
      const tintRgba = buildTintVolume3D(prep, dust3d, gas3d, lightFloat, volW, volH, volD, tintW, tintH, tintD, fallbackTint);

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
    if (browser) await browser.close();
  }
}

main().catch((err) => {
  console.error('[bake] failed:', err);
  process.exitCode = 1;
});
