#!/usr/bin/env node
/**
 * Photo-guided `.cvol` v4 offline baker for high-resolution hybrid volumetric nebulae.
 *
 * Usage:
 *   node tools/bake-nebula-v4.mjs [--only b33-horsehead]
 *
 * Architecture (v4):
 *   1. Decodes wide-field & hero reference imagery to linear RGB, suppresses point stars, removes
 *      sky floor, and extracts physical emission, dark dust absorption, and 2D EDT thickness fields.
 *   2. Inflates a true 3D multi-layered curved wave & dark mountain complex (no flat plane, no round
 *      potato blobs, strict spherical zero-density envelope so bounding-box seams cannot appear).
 *   3. Traces directional 3D self-shadowing + crest-only ionization rims from ionizing stars.
 *   4. Packs 192^3 macro phys+tint, 256x128x128 hero phys+tint (Barnard 33 + NGC 2024 Flame), and
 *      720 delicate arch-aligned 3D filament splats into `.cvol` v4.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const CVOL_MAGIC = 0x4c4f5643;
const CVOL_VERSION_V4 = 4;
const CVOL_HEADER_BYTES_V4 = 152;
const CVOL_HERO_STRIDE_BYTES = 36;
const CVOL_SPLAT_FLOATS = 12;

const CVOL_FLAG_TINT_VOLUME = 1;
const CVOL_FLAG_HERO_ATLAS = 2;
const CVOL_FLAG_GZIP_PAYLOAD = 4;
const CVOL_FLAG_HERO_TINT = 8;
const CVOL_FLAG_SPLATS = 16;

const SOURCE_CACHE_DIR = path.resolve('.scratch/nebula-sources');

function parseArgs(argv) {
  const opts = { only: 'b33-horsehead' };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--only' && argv[i + 1]) {
      opts.only = argv[++i];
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

function mixVal(a, b, t) {
  return a + (b - a) * clamp(t, 0, 1);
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

function buildPeriodicNoiseLuts(period = 32) {
  const worleyLut = new Float32Array(period * period * period);
  const fbmLut = new Float32Array(period * period * period);
  const ridgedLut = new Float32Array(period * period * period);
  const cellPeriod = 8;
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

  for (let z = 0; z < period; z += 1) {
    for (let y = 0; y < period; y += 1) {
      for (let x = 0; x < period; x += 1) {
        const u = x * invP;
        const v = y * invP;
        const w = z * invP;
        const idx = (z * period + y) * period + x;

        const px = u * cellPeriod;
        const py = v * cellPeriod;
        const pz = w * cellPeriod;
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
        worleyLut[idx] = 1 - clamp(Math.sqrt(minD2), 0, 1);

        const f0 = periodicVal(u, v, w, 4, 1);
        const f1 = periodicVal(u + 0.17, v + 0.31, w + 0.13, 8, 2);
        const f2 = periodicVal(u + 0.41, v + 0.09, w + 0.29, 16, 3);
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
    const c0 = c00 * (1 - ty) + c10 * ty;
    const c1 = c01 * (1 - ty) + c11 * ty;
    return c0 * (1 - tz) + c1 * tz;
  };

  return {
    sampleWorley: makeSampler(worleyLut),
    sampleFbm: makeSampler(fbmLut),
    sampleRidged: makeSampler(ridgedLut),
  };
}

const { sampleWorley, sampleFbm, sampleRidged } = buildPeriodicNoiseLuts(32);

function smin(a, b, k) {
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return b * (1 - h) + a * h - k * h * (1 - h);
}

function smax(a, b, k) {
  return -smin(-a, -b, k);
}

function sdCapsuleTapered(px, py, pz, ax, ay, az, bx, by, bz, ra, rb) {
  const bax = bx - ax;
  const bay = by - ay;
  const baz = bz - az;
  const pax = px - ax;
  const pay = py - ay;
  const paz = pz - az;
  const baLen2 = Math.max(1e-6, bax * bax + bay * bay + baz * baz);
  const t = clamp((pax * bax + pay * bay + paz * baz) / baLen2, 0, 1);
  const dx = pax - bax * t;
  const dy = pay - bay * t;
  const dz = paz - baz * t;
  return Math.hypot(dx, dy, dz) - (ra + (rb - ra) * t);
}

function sdEllipsoid(px, py, pz, cx, cy, cz, rx, ry, rz) {
  const x = (px - cx) / rx;
  const y = (py - cy) / ry;
  const z = (pz - cz) / rz;
  const k0 = Math.hypot(x, y, z);
  if (k0 < 1e-6) return -Math.min(rx, ry, rz);
  const k1 = Math.hypot(x / rx, y / ry, z / rz);
  return (k0 * (k0 - 1)) / Math.max(k1, 1e-6);
}

function boxBlurScalar2D(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  const inv = 1 / (radius * 2 + 1);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    let acc = src[row] * (radius + 1);
    for (let dx = 1; dx <= radius; dx += 1) acc += src[row + Math.min(dx, w - 1)];
    for (let x = 0; x < w; x += 1) {
      tmp[row + x] = acc * inv;
      acc += src[row + Math.min(w - 1, x + radius + 1)] - src[row + Math.max(0, x - radius)];
    }
  }
  for (let x = 0; x < w; x += 1) {
    let acc = tmp[x] * (radius + 1);
    for (let dy = 1; dy <= radius; dy += 1) acc += tmp[Math.min(dy, h - 1) * w + x];
    for (let y = 0; y < h; y += 1) {
      dst[y * w + x] = acc * inv;
      acc += tmp[Math.min(h - 1, y + radius + 1) * w + x] - tmp[Math.max(0, y - radius) * w + x];
    }
  }
  return dst;
}

function edt1d(f, n, v, z, d) {
  let k = 0;
  v[0] = 0;
  z[0] = -1e18;
  z[1] = 1e18;
  for (let q = 1; q < n; q += 1) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k -= 1;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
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

function computeEdt2D(mask, w, h, thresh = 0.25) {
  const INF = 1e9;
  const grid = new Float64Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    grid[i] = mask[i] > thresh ? INF : 0;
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
  const envBlur = boxBlurScalar2D(distNorm, w, h, 8);
  const halfThick = new Float32Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    const d0 = distNorm[i];
    if (d0 <= 0) continue;
    const R = Math.max(d0, envBlur[i] * 1.4, 0.05);
    halfThick[i] = clamp(Math.sqrt(Math.max(0, 2 * R * d0 - d0 * d0)) * 1.35, 0.06, 0.42);
  }
  return halfThick;
}

function boxBlur3DScalar(src, w, h, d, radius = 2) {
  const n = w * h * d;
  const tmpA = new Float32Array(n);
  const tmpB = new Float32Array(n);
  const inv = 1 / (radius * 2 + 1);
  for (let z = 0; z < d; z += 1) {
    for (let y = 0; y < h; y += 1) {
      const row = (z * h + y) * w;
      let acc = src[row] * (radius + 1);
      for (let dx = 1; dx <= radius; dx += 1) acc += src[row + Math.min(dx, w - 1)];
      for (let x = 0; x < w; x += 1) {
        tmpA[row + x] = acc * inv;
        acc += src[row + Math.min(w - 1, x + radius + 1)] - src[row + Math.max(0, x - radius)];
      }
    }
  }
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      const base = z * h * w + x;
      let acc = tmpA[base] * (radius + 1);
      for (let dy = 1; dy <= radius; dy += 1) acc += tmpA[(z * h + Math.min(dy, h - 1)) * w + x];
      for (let y = 0; y < h; y += 1) {
        tmpB[(z * h + y) * w + x] = acc * inv;
        acc +=
          tmpA[(z * h + Math.min(h - 1, y + radius + 1)) * w + x] -
          tmpA[(z * h + Math.max(0, y - radius)) * w + x];
      }
    }
  }
  const dst = new Float32Array(n);
  const slice = w * h;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const col = y * w + x;
      let acc = tmpB[col] * (radius + 1);
      for (let dz = 1; dz <= radius; dz += 1) acc += tmpB[Math.min(dz, d - 1) * slice + col];
      for (let z = 0; z < d; z += 1) {
        dst[z * slice + col] = acc * inv;
        acc +=
          tmpB[Math.min(d - 1, z + radius + 1) * slice + col] -
          tmpB[Math.max(0, z - radius) * slice + col];
      }
    }
  }
  return dst;
}

async function decodeImagePlate(browser, filePath, w, h, crop = [0, 0, 1, 1]) {
  const buf = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
  const page = await browser.newPage({ viewport: { width: 64, height: 64 } });
  try {
    const rgba = await page.evaluate(
      async ({ url, w, h, crop }) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const sw = img.naturalWidth;
        const sh = img.naturalHeight;
        const [cx0, cy0, cx1, cy1] = crop;
        const sx = Math.round(cx0 * sw);
        const sy = Math.round(cy0 * sh);
        const sW = Math.max(1, Math.round((cx1 - cx0) * sw));
        const sH = Math.max(1, Math.round((cy1 - cy0) * sh));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, sx, sy, sW, sH, 0, 0, w, h);
        return Array.from(ctx.getImageData(0, 0, w, h).data);
      },
      { url: dataUrl, w, h, crop },
    );

    const n = w * h;
    const lin = new Float32Array(n * 3);
    for (let i = 0; i < n; i += 1) {
      lin[i * 3] = srgbToLinear(rgba[i * 4] / 255);
      lin[i * 3 + 1] = srgbToLinear(rgba[i * 4 + 1] / 255);
      lin[i * 3 + 2] = srgbToLinear(rgba[i * 4 + 2] / 255);
    }

    const dirs = [
      [1, 0], [0.707, 0.707], [0, 1], [-0.707, 0.707],
      [-1, 0], [-0.707, -0.707], [0, -1], [0.707, -0.707],
    ];
    let work = lin;
    for (const [rad, ratioT, addT] of [[5, 1.85, 0.05], [3, 1.55, 0.03], [1.5, 1.4, 0.02]]) {
      const next = new Float32Array(work);
      const lums = new Float64Array(8);
      const idxs = new Int32Array(8);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          for (let d = 0; d < 8; d += 1) {
            const sx = clamp(Math.round(x + dirs[d][0] * rad), 0, w - 1);
            const sy = clamp(Math.round(y + dirs[d][1] * rad), 0, h - 1);
            const si = (sy * w + sx) * 3;
            lums[d] = 0.2126 * work[si] + 0.7152 * work[si + 1] + 0.0722 * work[si + 2];
            idxs[d] = si;
          }
          const order = [0, 1, 2, 3, 4, 5, 6, 7].sort((a, b) => lums[a] - lums[b]);
          const ci = (y * w + x) * 3;
          const cLum = 0.2126 * work[ci] + 0.7152 * work[ci + 1] + 0.0722 * work[ci + 2];
          if (cLum > lums[order[5]] * ratioT + addT) {
            const med = (lums[order[2]] + lums[order[3]] + lums[order[4]]) / 3;
            const blend = clamp((cLum - (med * ratioT + addT)) / Math.max(cLum, 0.05), 0, 1);
            let sr = 0;
            let sg = 0;
            let sb = 0;
            for (let k = 1; k <= 4; k += 1) {
              const si = idxs[order[k]];
              sr += work[si];
              sg += work[si + 1];
              sb += work[si + 2];
            }
            next[ci] = work[ci] * (1 - blend) + sr * 0.25 * blend;
            next[ci + 1] = work[ci + 1] * (1 - blend) + sg * 0.25 * blend;
            next[ci + 2] = work[ci + 2] * (1 - blend) + sb * 0.25 * blend;
          }
        }
      }
      work = next;
    }
    return { w, h, rgb: work };
  } finally {
    await page.close();
  }
}

/**
 * Extract physical emission RGB, dark dust silhouette mask, and EDT thickness field directly from
 * the wide reference plate so sweeping wave curtains, dark starry bays, and jagged peaks match.
 */
function prepareWidePlateFields(plate) {
  const { w, h, rgb } = plate;
  const n = w * h;

  const corners = [];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (x > 10 && x < w - 11 && y > 10 && y < h - 11) continue;
      const i = (y * w + x) * 3;
      corners.push([rgb[i], rgb[i + 1], rgb[i + 2]]);
    }
  }
  const chFloor = [0, 1, 2].map((c) => {
    const arr = corners.map((p) => p[c]).sort((a, b) => a - b);
    return arr[Math.floor(arr.length * 0.20)] ?? 0;
  });

  const emitLin = new Float32Array(n * 3);
  const maxChan = new Float32Array(n);
  for (let p = 0; p < n; p += 1) {
    const i = p * 3;
    // Gentle floor subtraction keeps the warm chocolate-umber smoky clouds across the lower half
    // alive instead of clipping the lower half of the nebula to black void.
    const r = Math.max(0, rgb[i] - chFloor[0] * 1.15);
    const g = Math.max(0, rgb[i + 1] - chFloor[1] * 1.15);
    const b = Math.max(0, rgb[i + 2] - chFloor[2] * 1.15);
    emitLin[i] = r;
    emitLin[i + 1] = g;
    emitLin[i + 2] = b;
    maxChan[p] = Math.max(r, g, b);
  }

  const envTight = boxBlurScalar2D(maxChan, w, h, 10);
  const envWide = boxBlurScalar2D(envTight, w, h, 22);
  const dustMask = new Float32Array(n);
  const gasMask = new Float32Array(n);

  for (let y = 0; y < h; y += 1) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x += 1) {
      const p = y * w + x;
      const L = maxChan[p];
      const env = Math.max(envTight[p], envWide[p] * 0.85);
      const deficit = clamp((env - L) / Math.max(env, 0.04), 0, 1);

      // Restrict dark dust silhouette extraction strictly below the upper wave so open sky bays
      // inside the arch never turn into opaque dark chunks.
      const dustAllowed = smoothstep(0.45, 0.55, v);
      const lowAbs = smoothstep(0.11, 0.014, L) * dustAllowed;
      const flameDarkVein = smoothstep(0.24, 0.65, deficit) * smoothstep(0.08, 0.25, env) * dustAllowed;
      dustMask[p] = clamp(Math.max(lowAbs * 0.94, flameDarkVein * 0.96), 0, 1);

      // Keep crisp dark sky bays in the upper arch while unifying the faint overarching crest
      // (`v < 0.30`), and preserve the warm smoky molecular glow across the lower half (`v >= 0.50`).
      const crestSoft = smoothstep(0.30, 0.10, v);
      const skyThreshLo = mixVal(mixVal(0.046, 0.026, crestSoft), 0.018, smoothstep(0.42, 0.60, v));
      const skyThreshHi = mixVal(mixVal(0.165, 0.115, crestSoft), 0.088, smoothstep(0.42, 0.60, v));
      const upperWaveGas =
        smoothstep(skyThreshLo, skyThreshHi, L) * Math.pow(clamp(L * 1.48, 0, 1.6), 0.76);
      const lowerSmokeGas =
        smoothstep(0.015, 0.22, L) *
        smoothstep(0.46, 0.60, v) *
        (0.48 + 0.52 * (1 - dustMask[p] * 0.45));
      gasMask[p] = clamp(Math.max(upperWaveGas, lowerSmokeGas * 0.68), 0, 1.45);
    }
  }

  const dustThick = computeEdt2D(dustMask, w, h, 0.28);
  const gasThick = computeEdt2D(gasMask, w, h, 0.18);
  return { w, h, emitLin, maxChan, dustMask, gasMask, dustThick, gasThick };
}

// Exact Horsehead (Barnard 33) silhouette profile traced from reference Image 1:
// narrow rising neck, smooth arched right mane, small pointed ear, left-facing muzzle,
// and WIDE open brightly backlit under-jaw throat notch above the sloping dark ridge.
const HORSEHEAD_PROFILE_2D = [
  [-0.95, -0.95], // bottom-left ridge anchor
  [-0.95, -0.50], // sloping left coastline ridge (well below muzzle!)
  [-0.48, -0.44], // gently rising left ridge shoulder
  [-0.22, -0.40], // left foot of throat bay
  [-0.08, -0.22], // front chest curve rising steeply
  [0.02, -0.02],  // deep clean inner throat notch (WIDE open bright gap under chin!)
  [-0.03, 0.09],  // underside of jaw
  [-0.22, 0.08],  // chin / lower lip
  [-0.36, 0.16],  // tip of nose / muzzle pointing left
  [-0.32, 0.28],  // bridge of nose
  [-0.16, 0.38],  // forehead
  [-0.04, 0.56],  // pointed ear / top crest
  [0.07, 0.46],   // crown behind ear
  [0.22, 0.42],   // smooth rounded poll / upper mane
  [0.31, 0.24],   // arched back of upper neck
  [0.27, 0.02],   // curving back of neck
  [0.21, -0.24],  // slender lower neck back
  [0.30, -0.50],  // right coastline shoulder
  [0.95, -0.64],  // sloping right coastline ridge
  [0.95, -0.95],  // bottom-right ridge anchor
];

function sdPolygon2D(px, py, pts) {
  let d2 = Infinity;
  let inside = false;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const ax = pts[j][0];
    const ay = pts[j][1];
    const bx = pts[i][0];
    const by = pts[i][1];
    const ex = bx - ax;
    const ey = by - ay;
    const wx = px - ax;
    const wy = py - ay;
    const t = clamp((wx * ex + wy * ey) / Math.max(1e-12, ex * ex + ey * ey), 0, 1);
    const dx = wx - ex * t;
    const dy = wy - ey * t;
    const distSq = dx * dx + dy * dy;
    if (distSq < d2) d2 = distSq;

    if ((ay > py) !== (by > py)) {
      const xCross = ax + ((py - ay) * (bx - ax)) / (by - ay);
      if (px < xCross) inside = !inside;
    }
  }
  const d = Math.sqrt(d2);
  return inside ? -d : d;
}

function logHorseheadProfilePreview() {
  console.log('[bake-v4] Barnard 33 exact 2D polygon-SDF mask (24x24):');
  for (let row = 0; row < 24; row += 1) {
    const ly = 0.92 - (row / 23) * 1.84;
    let line = '  ';
    for (let col = 0; col < 24; col += 1) {
      const lx = -0.92 + (col / 23) * 1.84;
      line += sdPolygon2D(lx, ly, HORSEHEAD_PROFILE_2D) < 0 ? '#' : '.';
    }
    console.log(line);
  }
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

function samplePlateRgb(plate, u, v) {
  return [
    sampleField2D(plate.rgb, 3, plate.w, plate.h, u, v, 0),
    sampleField2D(plate.rgb, 3, plate.w, plate.h, u, v, 1),
    sampleField2D(plate.rgb, 3, plate.w, plate.h, u, v, 2),
  ];
}

/**
 * 3D multi-source raytraced self-shadowing + upward-facing crest ionization rim.
 * Suppresses undersides so shadowed southern dust continents never gain a bright tan rind.
 */
function bakeLightTransport3D(dust3d, gas3d, volW, volH, volD, lights, shadowSteps = 26, allowUnderRim = true) {
  const n = volW * volH * volD;
  const volRgba = new Uint8Array(n * 4);
  const lightFloat = new Float32Array(n);
  const sliceStride = volW * volH;

  const sampleIdx = (nx, ny, nz) => {
    const ix = Math.round(clamp(nx * 0.5 + 0.5, 0, 1) * (volW - 1));
    const iy = Math.round(clamp(0.5 - ny * 0.5, 0, 1) * (volH - 1));
    const iz = Math.round(clamp(nz * 0.5 + 0.5, 0, 1) * (volD - 1));
    return (iz * volH + iy) * volW + ix;
  };

  for (let vz = 0; vz < volD; vz += 1) {
    const nz = ((vz + 0.5) / volD) * 2 - 1;
    for (let vy = 0; vy < volH; vy += 1) {
      const ny = 1 - ((vy + 0.5) / volH) * 2;
      for (let vx = 0; vx < volW; vx += 1) {
        const nx = ((vx + 0.5) / volW) * 2 - 1;
        const idx = (vz * volH + vy) * volW + vx;
        const dVal = dust3d[idx];
        const gVal = gas3d[idx];
        if (dVal <= 0.005 && gVal <= 0.005) continue;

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

        const heightGate = allowUnderRim ? 1 : smoothstep(-0.14, 0.12, ny);
        const rimMask =
          smoothstep(0.06, 0.20, dVal) *
          (1 - smoothstep(0.22, 0.44, dVal)) *
          smoothstep(0.05, 0.24, gLen) *
          heightGate;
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
          const marchDist = Math.min(dist, 1.80);
          const ds = marchDist / shadowSteps;
          let tau = 0;
          const jit = ((jitSeed + li * 0.37) % 1) - 0.5;
          for (let s = 1; s <= shadowSteps; s += 1) {
            const frac = clamp((s - 0.5 + jit * 0.75) / shadowSteps, 0.01, 0.99);
            const sx = nx + dx * frac;
            const sy = ny + dy * frac;
            const sz = nz + dz * frac;
            if (Math.abs(sx) > 1 || Math.abs(sy) > 1 || Math.abs(sz) > 1) break;
            const sIdx = sampleIdx(sx, sy, sz);
            tau += (dust3d[sIdx] * 5.6 + gas3d[sIdx] * 0.36) * ds;
            if (tau > 6.5) break;
          }
          const irr = (Math.exp(-tau) / (1 + dist * dist * 0.30)) * lInt;
          irrSum += irr;
          const nDotL = clamp(gnx * lx + gny * ly + gnz * lz, 0, 1);
          if (nDotL > 0.34 && rimMask > 0.001) {
            rimSum += irr * rimMask * Math.pow(nDotL, 2.8);
          }
        }

        const light = clamp(1 - Math.exp(-irrSum * 0.85), 0, 1);
        const rim = clamp(1 - Math.exp(-rimSum * 1.65), 0, 1);
        lightFloat[idx] = light;
        volRgba[idx * 4] = Math.round(clamp(dVal, 0, 1) * 255);
        volRgba[idx * 4 + 1] = Math.round(clamp(gVal, 0, 1) * 255);
        volRgba[idx * 4 + 2] = Math.round(light * 255);
        volRgba[idx * 4 + 3] = Math.round(rim * 255);
      }
    }
  }
  return { volRgba, lightFloat };
}

function buildBounceTintRgba(dust3d, gas3d, lightFloat, tintR, tintG, tintB, w, h, d) {
  const n = w * h * d;
  const bounceRaw = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    bounceRaw[i] = (dust3d[i] * 0.14 + gas3d[i] * 0.96) * (0.20 + 0.80 * lightFloat[i]);
  }
  const bounceBlur = boxBlur3DScalar(bounceRaw, w, h, d, 3);
  const rgba = new Uint8Array(n * 4);
  const invGamma = 1 / 1.85;
  for (let i = 0; i < n; i += 1) {
    rgba[i * 4] = Math.round(Math.pow(clamp(tintR[i], 0, 1), invGamma) * 255);
    rgba[i * 4 + 1] = Math.round(Math.pow(clamp(tintG[i], 0, 1), invGamma) * 255);
    rgba[i * 4 + 2] = Math.round(Math.pow(clamp(tintB[i], 0, 1), invGamma) * 255);
    rgba[i * 4 + 3] = Math.round(clamp(bounceBlur[i] * 1.40, 0, 1) * 255);
  }
  return rgba;
}

/**
 * Evaluate macro 3D Horsehead complex from the wide photographic plate + multi-layer 3D wave &
 * mountain terrain sculpting, strictly bounded inside an inscribed sphere so no box edges ever show.
 */
function evaluateHorseheadMacroSample(px, py, pz, aspect, wf) {
  const nx = px / aspect[0];
  const ny = py / aspect[1];
  const nz = pz / aspect[2];
  const rBox = Math.max(Math.abs(nx), Math.abs(ny), Math.abs(nz));
  const rSph = Math.hypot(nx, ny, nz);

  const f0 = sampleFbm(px * 0.42 + 0.13, py * 0.42 - 0.21, pz * 0.42 + 0.37);
  const f1 = sampleFbm(px * 1.05 - 0.31, py * 1.05 + 0.19, pz * 1.05 - 0.27);
  const worl = sampleWorley(px * 0.68 + (f0 - 0.5) * 0.18, py * 0.68, pz * 0.68);
  const ridg = sampleRidged(px * 0.82 + (f0 - 0.5) * 0.22, py * 0.82, pz * 0.82);
  const ridgFine = sampleRidged(px * 2.15 + 0.41, py * 2.15, pz * 2.15 - 0.19);

  // Strict inscribed organic sphere envelope: guaranteed 0.000 before reaching any box face or corner!
  const envNoise = (f0 - 0.5) * 0.24 + (worl - 0.5) * 0.16;
  const outerEnv = smoothstep(0.93, 0.56, rSph + envNoise) * smoothstep(0.97, 0.82, rBox);
  if (outerEnv <= 0.002) {
    return { dust: 0, gas: 0, tintR: 0.86, tintG: 0.36, tintB: 0.42 };
  }

  // True portrait wide-field plate alignment: preserves monumental scale and keeps POIs locked:
  // B33 (0, 0) -> (0.568, 0.555), Flame (-0.74, -0.08) -> (0.305, 0.575), Alnitak (-0.52, 0.24) -> (0.383, 0.494)
  const curlMag = Math.min(1, Math.abs(pz)) * 0.085;
  const curlU = (f1 - 0.5) * curlMag + (ridg - 0.5) * curlMag * 0.45;
  const curlV = (worl - 0.5) * curlMag * 0.85 + (f0 - 0.5) * curlMag * 0.38;
  const uPlate = 0.568 + px * 0.355 + curlU;
  const vPlate = 0.555 - py * 0.255 + curlV;
  const uSample = clamp(uPlate, 0.01, 0.99);
  const vSample = clamp(vPlate, 0.01, 0.99);

  // Keep 100% of the interior portrait plate intact while smoothly blending photo boundaries out
  // into 3D procedural smoky/filament extensions clipped organically only by `outerEnv`.
  const plateCoreW =
    smoothstep(-0.08, 0.05, uPlate) *
    smoothstep(1.08, 0.95, uPlate) *
    smoothstep(-0.06, 0.04, vPlate) *
    smoothstep(1.10, 0.92, vPlate);

  let gas = 0;
  let dust = 0;
  let tR = 0;
  let tG = 0;
  let tB = 0;
  let wSum = 0;
  const addTint = (col, weight) => {
    if (weight <= 1e-4) return;
    tR += col[0] * weight;
    tG += col[1] * weight;
    tB += col[2] * weight;
    wSum += weight;
  };

  const pr = sampleField2D(wf.emitLin, 3, wf.w, wf.h, uSample, vSample, 0);
  const pg = sampleField2D(wf.emitLin, 3, wf.w, wf.h, uSample, vSample, 1);
  const pb = sampleField2D(wf.emitLin, 3, wf.w, wf.h, uSample, vSample, 2);
  const g2dPhoto = sampleField2D(wf.gasMask, 1, wf.w, wf.h, uSample, vSample, 0);
  const d2dPhoto = sampleField2D(wf.dustMask, 1, wf.w, wf.h, uSample, vSample, 0);
  const gThick = Math.max(sampleField2D(wf.gasThick, 1, wf.w, wf.h, uSample, vSample, 0), 0.14);
  const dThick = Math.max(sampleField2D(wf.dustThick, 1, wf.w, wf.h, uSample, vSample, 0), 0.10);

  // Extend right/top outer gas ribbons and deep bottom smoke seamlessly out to outerEnv
  const extGas =
    g2dPhoto *
    (0.32 + 0.68 * smoothstep(0.18, 0.78, f0 * 0.55 + ridg * 0.45)) *
    smoothstep(1.55, 0.95, Math.abs(uPlate - 0.5) * 2.0);
  const g2d = mixVal(extGas, g2dPhoto, plateCoreW);
  const d2d = d2dPhoto * mixVal(0.45, 1.0, plateCoreW);

  // 1. Towering cosmic breaking wave: originates deep behind the ridge (-Z), sweeps UP (+Y)
  // and strongly FORWARD (+Z) overhead with a subtle left crest tilt at the top!
  const waveY = clamp((py + 0.12) / 2.25, 0, 1);
  const crestLeftTilt = -0.22 * smoothstep(0.62, 1.0, waveY);
  const leftShoulderZ = -0.26 * smoothstep(-0.08, -0.88, px) * (1 - smoothstep(0.55, 0.92, waveY));
  const zWaveFront =
    -0.95 +
    1.72 * Math.pow(waveY, 1.28) -
    0.22 * smoothstep(0.84, 1.0, waveY) +
    leftShoulderZ +
    (f0 - 0.5) * 0.24;
  const zWaveRear = zWaveFront - 0.58 + (worl - 0.5) * 0.24;
  const waveSig = clamp(gThick * 1.38, 0.18, 0.46);
  const frontShell = Math.exp(-Math.pow((pz - zWaveFront) / waveSig, 2));
  const rearShell = 0.55 * Math.exp(-Math.pow((pz - zWaveRear) / (waveSig * 1.18), 2));

  // Keep a slightly tilted corridor behind B33 clear in front of the horse silhouette
  const b33Clear = 1 - smoothstep(0.20, 0.09, Math.hypot(px, py - 0.02)) * smoothstep(-0.14, 0.04, pz);
  const archXSkew = 1 - 0.15 * smoothstep(0.75, 1.0, waveY) * smoothstep(0.35, 1.15, px - crestLeftTilt);
  const waveTex = 0.42 + 0.88 * Math.pow(smoothstep(0.22, 0.85, ridg * 0.54 + ridgFine * 0.46), 1.28);
  const upperGate = smoothstep(-0.14, 0.22, py);
  const gWave = g2d * (frontShell + rearShell) * waveTex * b33Clear * archXSkew * upperGate * 1.32;
  gas = Math.max(gas, gWave);

  const pMax = Math.max(pr, pg, pb, 0.04);
  const shoreBoost = smoothstep(0.34, 0.03, Math.abs(py + 0.02 + 0.14 * px));
  const colWave = [
    clamp(mixVal(pr / pMax, 1.0, shoreBoost * 0.50), 0.08, 1.0),
    clamp(mixVal(pg / pMax, 0.62, shoreBoost * 0.50), 0.06, 1.0),
    clamp(mixVal(pb / pMax, 0.34, shoreBoost * 0.28), 0.06, 1.0),
  ];
  addTint(colWave, gWave * 1.85);

  // 2. Curved glowing coral/orange horizon behind B33 + vast smoky chocolate-umber molecular ocean
  const ridgeLine =
    -0.04 -
    0.18 * px -
    0.10 * Math.max(0, px) * Math.max(0, px) +
    (f0 - 0.5) * 0.14 +
    (worl - 0.5) * 0.09;

  // Dark silhouette peaks right under the ridge line
  const zPeakSpine = 0.02 + (f0 - 0.5) * 0.14 + 0.16 * smoothstep(0.2, 0.9, Math.abs(nx));
  const peakThick = Math.max(dThick * 1.15, 0.12);
  const peakCol = Math.exp(-Math.pow((pz - zPeakSpine) / peakThick, 2));
  const jag = 0.58 + 0.64 * Math.pow(smoothstep(0.20, 0.82, ridg * 0.55 + ridgFine * 0.45), 1.20);
  const dPeak = d2d * peakCol * jag * smoothstep(-0.04, -0.32, py - (ridgeLine + 0.16));

  // Vast lower molecular continent extending down into rich charcoal-chocolate smoke plumes
  const underRidge =
    smoothstep(ridgeLine + 0.03, ridgeLine - 0.16, py) *
    smoothstep(-2.45 - (f0 - 0.5) * 0.65 - (worl - 0.5) * 0.45, -0.75, py);
  const zOceanCenter = -0.05 + 0.22 * smoothstep(0.0, -1.6, py) + (f0 - 0.5) * 0.28;
  const mtnZ =
    smoothstep(-1.12 - (worl - 0.5) * 0.28, -0.45, pz - zOceanCenter) *
    smoothstep(0.68 + 0.28 * (nx * nx), -0.05, pz - zOceanCenter);
  const billow = Math.pow(smoothstep(0.22, 0.84, f0 * 0.45 + ridg * 0.35 + worl * 0.20), 1.45);
  const streak = 0.55 + 0.45 * smoothstep(0.25, 0.80, sampleRidged(px * 1.4, py * 0.55, pz * 1.1));
  const smokePlume = (0.35 + 0.65 * billow) * streak;
  const flameClear = smoothstep(0.26, 0.50, Math.hypot(px + 0.74, py + 0.08, pz - 0.02));
  const dContinent = underRidge * mtnZ * smokePlume * flameClear * 0.88;

  const dCombined = Math.max(dPeak, dContinent);
  dust = Math.max(dust, dCombined);
  addTint([0.045, 0.022, 0.017], dCombined * 1.15);

  // Subtle dark smoky chocolate / warm umber dust veil (desaturated coffee-charcoal, no red sphere)
  const depthFade = 0.05 + 0.16 * smoothstep(-2.15, 0.0, py);
  const oceanVeilZ = Math.exp(-Math.pow((pz - (zOceanCenter + 0.22)) / 0.56, 2));
  const oceanSmoke = underRidge * oceanVeilZ * smokePlume * flameClear * depthFade;
  gas = Math.max(gas, oceanSmoke);
  const ridgeProx = smoothstep(-0.75, 0.02, py - ridgeLine);
  const pMaxSafe = Math.max(pMax, 0.08);
  const photoSoft = [
    mixVal(0.14, clamp(pr / pMaxSafe, 0.18, 0.55), 0.38),
    mixVal(0.08, clamp(pg / pMaxSafe, 0.08, 0.28), 0.38),
    mixVal(0.07, clamp(pb / pMaxSafe, 0.06, 0.20), 0.38),
  ];
  const colOcean = [
    mixVal(0.11, mixVal(0.28, photoSoft[0], plateCoreW * 0.45), ridgeProx),
    mixVal(0.072, mixVal(0.14, photoSoft[1], plateCoreW * 0.45), ridgeProx),
    mixVal(0.062, mixVal(0.10, photoSoft[2], plateCoreW * 0.45), ridgeProx),
  ];
  addTint(colOcean, oceanSmoke * 1.9);

  // 3. Dedicated luminous NGC 2023 azure reflection pocket ([-0.26, -0.24, 0.06]) + dust carving
  {
    const nr = Math.hypot((px + 0.26) * 0.95, (py + 0.24) * 1.05, (pz - 0.06) * 1.15) / 0.19;
    if (nr < 1.65) {
      const wisp = 0.46 + 0.88 * Math.pow(smoothstep(0.28, 0.84, ridgFine * 0.60 + worl * 0.40), 1.25);
      const core = Math.exp(-nr * nr * 2.4) * wisp * 1.32;
      gas = Math.max(gas, core);
      dust *= 1 - smoothstep(1.10, 0.22, nr) * 0.84;
      const et = smoothstep(0.15, 0.95, nr);
      addTint([mixVal(0.80, 0.22, et), mixVal(0.92, 0.58, et), 1.0], core * 2.6);
    }
  }

  // 4. Alnitak ([-0.52, 0.24, 0.12]) cool blue scatter halo
  {
    const nr = Math.hypot((px + 0.52) * 0.9, (py - 0.24) * 0.9, (pz - 0.12) * 1.1) / 0.22;
    if (nr < 1.6) {
      const halo = Math.exp(-nr * nr * 2.2) * (0.58 + 0.45 * (worl * 0.5 + f0 * 0.5)) * 0.42;
      gas = Math.max(gas, halo);
      addTint([0.52, 0.78, 1.0], halo * 2.0);
    }
  }

  // 5. NGC 2024 Flame Macro Ivory-White / Peach Aura ([-0.74, -0.08, 0.02]) — scaled proportionally
  {
    const nrRaw = Math.hypot((px + 0.74) * 0.92, (py + 0.08) * 0.86, (pz - 0.02) * 0.94) / 0.36;
    const nrWarped = nrRaw + (f0 - 0.5) * 0.42 + (worl - 0.5) * 0.26 + (ridg - 0.5) * 0.16;
    if (nrRaw < 1.48) {
      const rt = smoothstep(0.12, 0.88, nrWarped);
      addTint(
        [1.0, mixVal(0.95, 0.52, rt), mixVal(0.84, 0.34, rt)],
        Math.exp(-nrRaw * nrRaw * 1.45) * 6.5,
      );
      const ragged = Math.pow(smoothstep(0.36, 0.86, worl * 0.50 + ridg * 0.50), 1.38);
      const glow =
        Math.exp(-nrWarped * nrWarped * 2.0) *
        (0.28 + 0.95 * ragged) *
        smoothstep(1.22, 0.42, nrWarped) *
        smoothstep(1.46, 0.84, nrRaw) *
        0.64;
      gas = Math.max(gas, glow);
    }
  }

  const invW = wSum > 1e-4 ? 1 / wSum : 0;
  const finalDust = clamp(dust * outerEnv, 0, 1);
  const finalGas = clamp(gas * outerEnv * (1 - smoothstep(0.30, 0.78, finalDust)), 0, 1.25);
  return {
    dust: finalDust,
    gas: finalGas,
    tintR: invW > 0 ? clamp(tR * invW, 0, 1) : 0.88,
    tintG: invW > 0 ? clamp(tG * invW, 0, 1) : 0.38,
    tintB: invW > 0 ? clamp(tB * invW, 0, 1) : 0.44,
  };
}

/**
 * Hero Tile 0: Sharp jagged Barnard 33 equine headland + flanking coastal dark peaks.
 * Hero Tile 1: Brilliant white-gold NGC 2024 Flame cut by razor-sharp branching black dust rivers.
 */
function evaluateHorseheadHeroTile(lx, ly, lz, tileIdx, flamePlate) {
  const rLocal = Math.hypot(lx, ly, lz);
  if (tileIdx === 1 && smoothstep(0.92, 0.48, rLocal) <= 0.001) {
    return { dust: 0, gas: 0, tintR: 0.1, tintG: 0.05, tintB: 0.04 };
  }
  const feather = smoothstep(0.92, 0.48, rLocal);

  const f0 = sampleFbm(lx * 1.15 + 0.19, ly * 1.15 - 0.31, lz * 1.15 + 0.43);
  const f1 = sampleFbm(lx * 2.6 - 0.13, ly * 2.6 + 0.27, lz * 2.6 - 0.19);
  const worl = sampleWorley(lx * 1.65 + 0.07, ly * 1.65 + 0.21, lz * 1.65 - 0.11);
  const worlFine = sampleWorley(lx * 3.8 - 0.29, ly * 3.8 + 0.11, lz * 3.8 + 0.37);
  const ridg = sampleRidged(lx * 2.1 + (f0 - 0.5) * 0.18, ly * 2.1, lz * 2.1);

  if (tileIdx === 0) {
    const sideFeather =
      smoothstep(0.96, 0.72, Math.abs(lx)) *
      smoothstep(0.96, 0.72, Math.abs(lz)) *
      smoothstep(0.96, 0.78, ly);
    const bottomBlend = smoothstep(-0.98, -0.78, ly);
    if (sideFeather * bottomBlend <= 0.001) {
      return { dust: 0, gas: 0, tintR: 0.04, tintG: 0.02, tintB: 0.015 };
    }

    const sd = sdPolygon2D(lx, ly, HORSEHEAD_PROFILE_2D);
    const notchMask =
      smoothstep(0.08, -0.02, lx) *
      smoothstep(-0.18, -0.05, ly) *
      smoothstep(0.24, 0.14, ly);
    const edgeReliefScale = mixVal(0.022, 0.008, notchMask) * smoothstep(-0.56, -0.32, ly);
    const crag =
      ((0.5 - worl) * 0.42 + (0.5 - worlFine) * 0.28 + (0.5 - ridg) * 0.30) *
      (edgeReliefScale / 0.022) *
      0.024;
    const dEdge = sd + crag;
    const insideMask = smoothstep(0.022, -0.018, dEdge);
    const insideDepth = Math.max(0, -dEdge);
    const halfZ = clamp(0.11 + Math.sqrt(insideDepth) * 0.52, 0.09, 0.44);
    const zCenter = (f0 - 0.5) * 0.10 + (worl - 0.5) * 0.06;
    const zProfile = smoothstep(
      1.04,
      0.58,
      Math.abs(lz - zCenter) / halfZ + (0.5 - worlFine) * 0.14,
    );
    const dust = clamp(insideMask * zProfile * sideFeather * bottomBlend, 0, 1);

    // Crisp fiery backlit evaporation rim strictly along the upper Horsehead skyline & throat
    const rimEdge =
      Math.exp(-Math.pow((dEdge - 0.008) / 0.022, 2)) *
      zProfile *
      sideFeather *
      smoothstep(-0.34, 0.06, ly);
    const gas = clamp(rimEdge * 0.52 * (1 - smoothstep(0.18, 0.52, dust)), 0, 0.65);

    const rimTintT = clamp(rimEdge * 1.4, 0, 1);
    return {
      dust,
      gas,
      tintR: mixVal(0.02, 1.0, rimTintT),
      tintG: mixVal(0.008, 0.56, rimTintT),
      tintB: mixVal(0.007, 0.26, rimTintT),
    };
  }

  // Tile 1: NGC 2024 Flame Nebula — bright illuminated white-gold core sliced by branching dark rivers
  const wx = lx + (f0 - 0.5) * 0.20 + (worl - 0.5) * 0.14 + (ridg - 0.5) * 0.09;
  const wy = ly + (f1 - 0.5) * 0.20 + (worlFine - 0.5) * 0.12 + (ridg - 0.5) * 0.08;
  const wz = lz + (f0 - 0.5) * 0.20 + (worl - 0.5) * 0.14 + (ridg - 0.5) * 0.08;

  const uF = clamp(lx * 0.5 + 0.5 + (f1 - 0.5) * 0.06 * Math.abs(lz), 0.02, 0.98);
  const vF = clamp(0.5 - ly * 0.5 + (worl - 0.5) * 0.06 * Math.abs(lz), 0.02, 0.98);
  const [fR, fG, fB] = samplePlateRgb(flamePlate, uF, vF);
  const flameLum = Math.max(fR, fG, fB);

  const rWarp = Math.hypot(wx * 1.02, wy * 0.90, wz * 1.02) + (f0 - 0.5) * 0.42 + (worl - 0.5) * 0.30 + (ridg - 0.5) * 0.18;
  const lobeNE = Math.exp(-Math.pow(Math.hypot((wx - 0.26) * 0.90, (wy - 0.24) * 0.95, (wz - 0.16) * 1.05) / 0.42, 2));
  const lobeNW = Math.exp(-Math.pow(Math.hypot((wx + 0.32) * 0.88, (wy - 0.18) * 1.0, (wz + 0.16) * 0.95) / 0.42, 2));
  const lobeSW = Math.exp(-Math.pow(Math.hypot((wx + 0.26) * 0.95, (wy + 0.28) * 0.90, (wz - 0.20) * 1.0) / 0.42, 2));
  const lobeSE = Math.exp(-Math.pow(Math.hypot((wx - 0.18) * 1.05, (wy + 0.26) * 0.95, (wz + 0.20) * 0.95) / 0.38, 2));
  const lobeBack = Math.exp(-Math.pow(Math.hypot((wx - 0.06) * 1.0, (wy - 0.06) * 1.05, (wz + 0.30) * 0.85) / 0.38, 2));
  const lobeFront = Math.exp(-Math.pow(Math.hypot((wx + 0.12) * 1.0, (wy - 0.04) * 1.05, (wz - 0.28) * 0.85) / 0.38, 2));
  const cloudTex = Math.pow(smoothstep(0.24, 0.86, ridg * 0.52 + worl * 0.30 + f1 * 0.18), 1.35);
  const outerRagged = smoothstep(0.74, 0.20, rWarp + (worl - 0.5) * 0.20);
  const rawGas =
    (Math.exp(-rWarp * rWarp * 2.4) * 0.86 +
      (lobeNE * 0.80 + lobeNW * 0.86 + lobeSW * 0.78 + lobeSE * 0.68 + lobeBack * 0.74 + lobeFront * 0.70)) *
    (0.36 + 0.96 * cloudTex) *
    outerRagged *
    (0.78 + 0.65 * smoothstep(0.08, 0.65, flameLum));

  let dt = sdCapsuleTapered(wx, wy, wz, 0.16, 0.58, -0.14, 0.07, 0.18, 0.06, 0.032, 0.118);
  dt = smin(dt, sdCapsuleTapered(wx, wy, wz, 0.07, 0.18, 0.06, -0.04, -0.16, 0.02, 0.118, 0.112), 0.052);
  dt = smin(dt, sdCapsuleTapered(wx, wy, wz, -0.04, -0.16, 0.02, -0.16, -0.58, -0.10, 0.112, 0.036), 0.052);
  dt = smin(dt, sdCapsuleTapered(wx, wy, wz, 0.04, 0.08, -0.54, -0.04, -0.06, 0.54, 0.042, 0.048), 0.055);
  dt = smin(dt, sdCapsuleTapered(wx, wy, wz, 0.64, -0.12, -0.12, 0.04, -0.04, 0.02, 0.090, 0.102), 0.052);
  const veins = [
    [0.06, 0.16, 0.05, -0.34, 0.44, 0.30, 0.076, 0.024],
    [-0.34, 0.44, 0.30, -0.52, 0.54, 0.42, 0.026, 0.011],
    [0.02, 0.02, -0.04, -0.40, 0.10, -0.34, 0.078, 0.026],
    [-0.40, 0.10, -0.34, -0.58, -0.02, -0.44, 0.028, 0.011],
    [-0.04, -0.18, 0.06, -0.42, -0.36, 0.34, 0.074, 0.024],
    [0.08, 0.22, -0.05, 0.40, 0.34, -0.34, 0.066, 0.022],
    [0.02, -0.14, 0.05, 0.38, -0.40, 0.34, 0.068, 0.024],
    [0.04, 0.14, 0.06, -0.22, 0.34, -0.48, 0.066, 0.020],
    [-0.02, -0.10, -0.06, 0.24, -0.30, 0.48, 0.066, 0.020],
  ];
  for (const b of veins) {
    dt = smin(dt, sdCapsuleTapered(wx, wy, wz, b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]), 0.040);
  }
  const dtCrag = dt + (0.5 - worlFine) * 0.056 + (0.5 - ridg) * 0.044;
  const branchCarve = smoothstep(0.018, -0.014, dtCrag);
  const dustContain = smoothstep(0.84, 0.42, rLocal + (f0 - 0.5) * 0.20);
  const dust = clamp(branchCarve * mixVal(0.90, 1.0, worlFine * 0.65 + ridg * 0.35) * dustContain * feather, 0, 1);
  const gas = clamp(rawGas * 1.52 * (1 - smoothstep(0.035, 0.15, dust)) * feather, 0, 1.65);

  // High-luminance illuminated white/ivory-peach heart like Image 3 bottom-left, framed by rose/amber wisps
  const coreT = smoothstep(0.76, 0.14, rLocal);
  const gasR = 1.0;
  const gasG = mixVal(0.48, 0.95, coreT);
  const gasB = mixVal(0.32, 0.86, coreT);
  const dustMix = smoothstep(0.10, 0.40, dust);
  return {
    dust,
    gas,
    tintR: mixVal(gasR, 0.04, dustMix),
    tintG: mixVal(gasG, 0.016, dustMix),
    tintB: mixVal(gasB, 0.014, dustMix),
  };
}

/**
 * Generate 720 delicate, curve-aligned 3D filament splats strictly within the organic wave
 * volume (zero vertical stripes extending outside the arch, zero bounding box).
 */
function generateHorseheadSplats(wf, aspect, count = 480) {
  const out = new Float32Array(count * CVOL_SPLAT_FLOATS);
  let idx = 0;
  let attempts = 0;

  while (idx < count && attempts < count * 16) {
    const k = attempts++;
    const h0 = hash3(k, 17, 43);
    const h1 = hash3(k, 61, 89);
    const h2 = hash3(k, 113, 151);
    const h3 = hash3(k, 193, 241);
    const h4 = hash3(k, 281, 331);
    const h5 = hash3(k, 389, 439);

    const px = (h0 * 2 - 1) * aspect[0] * 0.78;
    const py = mixVal(0.05, aspect[1] * 0.80, h1);

    const uPlate = clamp(0.568 + px * 0.355, 0.02, 0.98);
    const vPlate = clamp(0.555 - py * 0.255, 0.02, 0.96);

    const g2d = sampleField2D(wf.gasMask, 1, wf.w, wf.h, uPlate, vPlate, 0);
    if (g2d < 0.18) continue;

    // Keep hero cores clear so B33 & Flame sharp sculpts aren't hazed by foreground splats
    if (Math.hypot(px, py - 0.02) < 0.22 || Math.hypot(px + 0.74, py + 0.08) < 0.36) continue;

    const waveY = clamp((py + 0.12) / 2.25, 0, 1);
    const leftShoulderZ = -0.26 * smoothstep(-0.08, -0.88, px) * (1 - smoothstep(0.55, 0.92, waveY));
    const zWave =
      -0.95 +
      1.72 * Math.pow(waveY, 1.28) -
      0.22 * smoothstep(0.84, 1.0, waveY) +
      leftShoulderZ +
      (h2 - 0.5) * 0.52;
    const rSph = Math.hypot(px / aspect[0], py / aspect[1], zWave / aspect[2]);
    if (rSph > 0.85) continue;

    const pr = sampleField2D(wf.emitLin, 3, wf.w, wf.h, uPlate, vPlate, 0);
    const pg = sampleField2D(wf.emitLin, 3, wf.w, wf.h, uPlate, vPlate, 1);
    const pb = sampleField2D(wf.emitLin, 3, wf.w, wf.h, uPlate, vPlate, 2);
    const pMax = Math.max(pr, pg, pb, 0.08);
    const r = clamp(pr / pMax, 0.15, 1.0);
    const g = clamp(pg / pMax, 0.10, 1.0);
    const b = clamp(pb / pMax, 0.10, 1.0);

    const s = mixVal(0.13, 0.28, h4);
    const base = idx * CVOL_SPLAT_FLOATS;
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = zWave;
    out[base + 3] = s * mixVal(0.7, 1.3, h3);
    out[base + 4] = s * mixVal(0.8, 1.45, h5);
    out[base + 5] = s * 0.9;
    out[base + 6] = (h5 - 0.5) * 1.8;
    out[base + 7] = r;
    out[base + 8] = g;
    out[base + 9] = b;
    out[base + 10] = mixVal(0.045, 0.105, g2d);
    out[base + 11] = (k % 16) + 0.10;
    idx += 1;
  }
  return out.subarray(0, idx * CVOL_SPLAT_FLOATS);
}

function packCvolV4(header, volumeRgba, tintRgba, heroAtlasRgba, heroTintRgba, splatFloats) {
  const payload = Buffer.concat([
    Buffer.from(volumeRgba.buffer, volumeRgba.byteOffset, volumeRgba.byteLength),
    Buffer.from(tintRgba.buffer, tintRgba.byteOffset, tintRgba.byteLength),
    Buffer.from(heroAtlasRgba.buffer, heroAtlasRgba.byteOffset, heroAtlasRgba.byteLength),
    Buffer.from(heroTintRgba.buffer, heroTintRgba.byteOffset, heroTintRgba.byteLength),
    Buffer.from(splatFloats.buffer, splatFloats.byteOffset, splatFloats.byteLength),
  ]);
  const gzPayload = gzipSync(payload, { level: 6 });

  const out = new Uint8Array(CVOL_HEADER_BYTES_V4 + gzPayload.byteLength);
  const view = new DataView(out.buffer);
  const flags =
    CVOL_FLAG_TINT_VOLUME |
    CVOL_FLAG_HERO_ATLAS |
    CVOL_FLAG_GZIP_PAYLOAD |
    CVOL_FLAG_HERO_TINT |
    CVOL_FLAG_SPLATS;

  view.setUint32(0, CVOL_MAGIC, true);
  view.setUint32(4, CVOL_VERSION_V4, true);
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
  view.setUint32(52, header.heroW >>> 0, true);
  view.setUint32(56, header.heroH >>> 0, true);
  view.setUint32(60, header.heroD >>> 0, true);
  view.setUint32(64, header.heroes.length >>> 0, true);

  for (let i = 0; i < 2; i += 1) {
    const base = 68 + i * CVOL_HERO_STRIDE_BYTES;
    const h = header.heroes[i];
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
    }
  }

  view.setUint32(140, header.splatCount >>> 0, true);
  view.setUint32(144, 0, true);
  view.setUint32(148, 0, true);
  out.set(gzPayload, CVOL_HEADER_BYTES_V4);
  return out;
}

async function bakeHorseheadV4(browser) {
  const t0 = performance.now();
  const widePath = path.join(SOURCE_CACHE_DIR, 'b33-wide-ref.jpg');
  const heroPath = path.join(SOURCE_CACHE_DIR, 'b33-horsehead.jpg');

  const widePlate = await decodeImagePlate(browser, widePath, 512, 512, [0.00, 0.02, 1.00, 0.98]);
  const wf = prepareWidePlateFields(widePlate);
  logHorseheadProfilePreview();
  const flamePlate = await decodeImagePlate(browser, widePath, 256, 256, [0.10, 0.44, 0.44, 0.76]);

  const volW = 192;
  const volH = 192;
  const volD = 192;
  const tintW = 192;
  const tintH = 192;
  const tintD = 192;
  const aspect = [2.45, 2.85, 2.30];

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
        const s = evaluateHorseheadMacroSample(px, py, pz, aspect, wf);
        const idx = (vz * volH + vy) * volW + vx;
        dust3d[idx] = s.dust;
        gas3d[idx] = s.gas;
        tintR[idx] = s.tintR;
        tintG[idx] = s.tintG;
        tintB[idx] = s.tintB;
      }
    }
  }

  const macroLights = [
    { pos: [0.16, 0.88, 0.24], intensity: 3.1 },
    { pos: [-0.52, 0.24, 0.22], intensity: 1.7 },
    { pos: [-0.26, -0.24, 0.16], intensity: 1.4 },
  ];
  const { volRgba, lightFloat } = bakeLightTransport3D(dust3d, gas3d, volW, volH, volD, macroLights, 26, false);
  const tintRgba = buildBounceTintRgba(dust3d, gas3d, lightFloat, tintR, tintG, tintB, tintW, tintH, tintD);

  const heroes = [
    {
      centerX: 0.0,
      centerY: -0.02,
      centerZ: 0.01,
      halfExtentX: 0.115,
      halfExtentY: 0.125,
      halfExtentZ: 0.085,
      tileUMin: 0.0,
      tileUMax: 0.5,
      gain: 1.68,
      lights: [
        { pos: [-0.18, 0.94, 0.22], intensity: 3.0 },
        { pos: [0.15, 0.88, -0.36], intensity: 1.9 },
      ],
    },
    {
      centerX: -0.74,
      centerY: -0.08,
      centerZ: 0.02,
      halfExtentX: 0.30,
      halfExtentY: 0.34,
      halfExtentZ: 0.26,
      tileUMin: 0.5,
      tileUMax: 1.0,
      gain: 1.62,
      lights: [
        { pos: [0.02, 0.04, 0.02], intensity: 3.4 },
        { pos: [0.55, 0.82, 0.24], intensity: 1.9 },
      ],
    },
  ];

  const tileSize = 128;
  const heroW = tileSize * 2;
  const heroH = tileSize;
  const heroD = tileSize;
  const heroAtlas = new Uint8Array(heroW * heroH * heroD * 4);
  const heroTint = new Uint8Array(heroW * heroH * heroD * 4);

  for (let hi = 0; hi < 2; hi += 1) {
    const tn = tileSize * tileSize * tileSize;
    const hDust = new Float32Array(tn);
    const hGas = new Float32Array(tn);
    const hTR = new Float32Array(tn);
    const hTG = new Float32Array(tn);
    const hTB = new Float32Array(tn);

    for (let vz = 0; vz < tileSize; vz += 1) {
      const lz = ((vz + 0.5) / tileSize) * 2 - 1;
      for (let vy = 0; vy < tileSize; vy += 1) {
        const ly = 1 - ((vy + 0.5) / tileSize) * 2;
        for (let vx = 0; vx < tileSize; vx += 1) {
          const lx = ((vx + 0.5) / tileSize) * 2 - 1;
          const hs = evaluateHorseheadHeroTile(lx, ly, lz, hi, flamePlate);
          const idx = (vz * tileSize + vy) * tileSize + vx;
          hDust[idx] = hs.dust;
          hGas[idx] = hs.gas;
          hTR[idx] = hs.tintR;
          hTG[idx] = hs.tintG;
          hTB[idx] = hs.tintB;
        }
      }
    }

    const { volRgba: tilePhys, lightFloat: hLight } = bakeLightTransport3D(
      hDust,
      hGas,
      tileSize,
      tileSize,
      tileSize,
      heroes[hi].lights,
      14,
      hi === 1,
    );
    const tileTint = buildBounceTintRgba(hDust, hGas, hLight, hTR, hTG, hTB, tileSize, tileSize, tileSize);

    const xOffset = hi * tileSize;
    for (let vz = 0; vz < tileSize; vz += 1) {
      for (let vy = 0; vy < tileSize; vy += 1) {
        const srcRow = (vz * tileSize + vy) * tileSize * 4;
        const dstRow = ((vz * heroH + vy) * heroW + xOffset) * 4;
        heroAtlas.set(tilePhys.subarray(srcRow, srcRow + tileSize * 4), dstRow);
        heroTint.set(tileTint.subarray(srcRow, srcRow + tileSize * 4), dstRow);
      }
    }
  }

  const splatData = generateHorseheadSplats(wf, aspect, 480);
  const splatCount = Math.floor(splatData.length / CVOL_SPLAT_FLOATS);
  const packed = packCvolV4(
    {
      volW,
      volH,
      volD,
      tintW,
      tintH,
      tintD,
      aspectX: aspect[0],
      aspectY: aspect[1],
      aspectZ: aspect[2],
      emissionGain: 1.98,
      heroW,
      heroH,
      heroD,
      heroes,
      splatCount,
    },
    volRgba,
    tintRgba,
    heroAtlas,
    heroTint,
    splatData,
  );

  const outRel = 'public/assets/packs/cairn-real-world/nebulae/b33-horsehead.cvol';
  const outPath = path.resolve(outRel);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, packed);
  const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(
    `[bake-v4] b33-horsehead: ${(packed.byteLength / (1024 * 1024)).toFixed(2)} MB -> ${outRel} ` +
      `(macro ${volW}x${volH}x${volD}, hero ${heroW}x${heroH}x${heroD}+tint, splats ${splatCount}, ${elapsed}s)`,
  );
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.only !== 'b33-horsehead') {
    throw new Error(`bake-nebula-v4.mjs currently targets 'b33-horsehead', got '${opts.only}'.`);
  }
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    await bakeHorseheadV4(browser);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('[bake-v4] failed:', err);
  process.exitCode = 1;
});
