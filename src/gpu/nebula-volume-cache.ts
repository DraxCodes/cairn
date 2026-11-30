/**
 * Lazy LRU GPU cache for baked `.cvol` v2 / v3 / v4 physical dual-3D + nested hero atlas +
 * hero tint + 32³ GPU occupancy grid + splat cloud nebula assets.
 *
 * Allocates zero per-frame textures or bind groups: callers ask `getOrRequest(uri)` synchronously
 * during uniform packing, receiving either the cached `LoadedNebulaVolume` or `null` while an
 * asynchronous background fetch + `decodeCvolAsync` upload completes. Procedural nebulae (or
 * missing/loading URIs) bind the tiny shared `fallbackBindGroup`.
 *
 * Device-scoped instances (`getOrCreateNebulaVolumeCache`) survive renderer rebuilds so already
 * decoded and uploaded 3D textures remain warm across same-galaxy travel arrivals.
 */

import occupancySource from './nebula-occupancy.wgsl?raw';
import { readCachedCvol, writeCachedCvol } from './cvol-idb-cache';
import type { CvolDecodeResponse } from './cvol-decode.worker';
import {
  decodeCvol,
  type DecodedNebulaVolume,
  type NebulaVolumeHeader,
} from './nebula-volume-format';

export interface LoadedNebulaVolume {
  readonly uri: string;
  readonly header: NebulaVolumeHeader;
  readonly volumeTexture: GPUTexture;
  readonly tintTexture: GPUTexture;
  readonly heroTexture: GPUTexture;
  readonly heroTintTexture: GPUTexture;
  readonly occupancyTexture: GPUTexture;
  readonly splatData: Float32Array | null;
  readonly hasHeroTint: boolean;
  readonly bindGroup: GPUBindGroup;
}

export interface NebulaPreloadProgress {
  readonly uri: string;
  readonly phase: 'fetching' | 'decoding' | 'uploading' | 'ready' | 'error';
  readonly loadedBytes: number;
  readonly totalBytes: number;
}

export interface NebulaVolumeCache {
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
  readonly fallbackBindGroup: GPUBindGroup;
  getOrRequest(uri: string): LoadedNebulaVolume | null;
  preload(uri: string): Promise<LoadedNebulaVolume | null>;
  has(uri: string): boolean;
  onProgress(listener: (p: NebulaPreloadProgress) => void): () => void;
  dispose(): void;
}

const occupancyPipelineCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline | null>>();

function getOccupancyPipeline(device: GPUDevice): Promise<GPUComputePipeline | null> {
  const existing = occupancyPipelineCache.get(device);
  if (existing) return existing;

  if (
    typeof device.createComputePipelineAsync !== 'function' ||
    typeof device.createShaderModule !== 'function'
  ) {
    const empty = Promise.resolve(null);
    occupancyPipelineCache.set(device, empty);
    return empty;
  }

  const pending = (async () => {
    try {
      const module = device.createShaderModule({
        label: 'nebula occupancy compute',
        code: occupancySource,
      });
      return await device.createComputePipelineAsync({
        label: 'nebula occupancy grid',
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      });
    } catch {
      return null;
    }
  })();
  occupancyPipelineCache.set(device, pending);
  return pending;
}

function createSolid3dTex(
  device: GPUDevice,
  label: string,
  r: number,
  g: number,
  b: number,
  a: number,
): GPUTexture {
  const tex = device.createTexture({
    label,
    size: [1, 1, 1],
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: tex },
    new Uint8Array([r, g, b, a]),
    { bytesPerRow: 4, rowsPerImage: 1 },
    { width: 1, height: 1, depthOrArrayLayers: 1 },
  );
  return tex;
}

/**
 * Generate a 32³ dilated `rgba8unorm` empty-space occupancy texture from `physTex` on the GPU.
 * Falls back cleanly to a 1×1×1 conservative-full texture in mock/non-compute environments.
 */
export async function generateOccupancyGrid(
  device: GPUDevice,
  physTex: GPUTexture,
  label = 'nebula occupancy 3d',
): Promise<GPUTexture> {
  const pipeline = await getOccupancyPipeline(device);
  if (!pipeline || typeof device.createCommandEncoder !== 'function') {
    return createSolid3dTex(device, `${label} fallback`, 255, 255, 255, 255);
  }
  const occTex = device.createTexture({
    label,
    size: [32, 32, 32],
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const bg = device.createBindGroup({
    label: `${label} compute bind`,
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: physTex.createView({ dimension: '3d' }) },
      { binding: 1, resource: occTex.createView({ dimension: '3d' }) },
    ],
  });
  const encoder = device.createCommandEncoder({ label: `${label} gen` });
  const pass = encoder.beginComputePass({ label: `${label} pass` });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bg);
  pass.dispatchWorkgroups(8, 8, 8);
  pass.end();
  device.queue.submit([encoder.finish()]);
  return occTex;
}

let decodeWorker: Worker | null = null;
let workerUnavailable = false;
let nextDecodeId = 1;
const pendingDecodes = new Map<
  number,
  {
    resolve: (v: DecodedNebulaVolume) => void;
    reject: (err: unknown) => void;
  }
>();

function getDecodeWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === 'undefined') {
    return null;
  }
  if (decodeWorker) return decodeWorker;

  try {
    const worker = new Worker(new URL('./cvol-decode.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.addEventListener('message', (ev: MessageEvent<CvolDecodeResponse>) => {
      const { id, decoded, error } = ev.data;
      const pending = pendingDecodes.get(id);
      if (!pending) return;
      pendingDecodes.delete(id);
      if (error || !decoded) {
        pending.reject(new Error(error ?? 'Worker failed to decode .cvol payload'));
      } else {
        pending.resolve(decoded);
      }
    });
    worker.addEventListener('error', () => {
      workerUnavailable = true;
      decodeWorker = null;
      for (const [id, pending] of pendingDecodes) {
        pendingDecodes.delete(id);
        pending.reject(new Error('cvol decode worker error'));
      }
    });
    decodeWorker = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

/**
 * Decode a `.cvol` payload on a dedicated module Worker when available, falling back to
 * main-thread `decodeCvol` in Node/Vitest or environments without Worker support.
 */
export async function decodeCvolAsync(buffer: ArrayBuffer): Promise<DecodedNebulaVolume> {
  const worker = getDecodeWorker();
  if (!worker) {
    return decodeCvol(buffer);
  }
  const id = nextDecodeId++;
  return new Promise<DecodedNebulaVolume>((resolve, reject) => {
    pendingDecodes.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, buffer }, [buffer]);
    } catch (err) {
      pendingDecodes.delete(id);
      reject(err);
    }
  });
}

async function fetchWithProgress(
  uri: string,
  onChunk: (loadedBytes: number, totalBytes: number) => void,
): Promise<{ readonly buffer: ArrayBuffer; readonly lastModified: string }> {
  const res = await fetch(uri);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${uri}`);
  }
  const contentLengthHeader = res.headers.get('content-length');
  const totalBytes = contentLengthHeader ? Math.max(0, Number(contentLengthHeader) || 0) : 0;
  const lastModified = res.headers.get('last-modified') ?? '';

  const reader = res.body?.getReader?.();
  if (!reader) {
    const buf = await res.arrayBuffer();
    onChunk(buf.byteLength, totalBytes || buf.byteLength);
    return { buffer: buf, lastModified };
  }

  const chunks: Uint8Array[] = [];
  let loadedBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      loadedBytes += value.byteLength;
      onChunk(loadedBytes, totalBytes || loadedBytes);
    }
  }

  const merged = new Uint8Array(loadedBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const c = chunks[i]!;
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { buffer: merged.buffer, lastModified };
}

function isDevEnvironment(): boolean {
  try {
    return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  } catch {
    return false;
  }
}

async function validateDevCacheEntry(
  uri: string,
  cachedSize: number,
  cachedLastModified: string,
): Promise<boolean> {
  try {
    const head = await fetch(uri, { method: 'HEAD' });
    if (!head.ok) return true;
    const lenStr = head.headers.get('content-length');
    const lm = head.headers.get('last-modified') ?? '';
    if (lenStr && Number(lenStr) > 0 && Number(lenStr) !== cachedSize) {
      return false;
    }
    if (lm && cachedLastModified && lm !== cachedLastModified) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

const deviceVolumeCaches = new WeakMap<GPUDevice, NebulaVolumeCache>();

export function getOrCreateNebulaVolumeCache(
  device: GPUDevice,
  maxEntries = 12,
): NebulaVolumeCache {
  const existing = deviceVolumeCaches.get(device);
  if (existing) return existing;
  const created = createNebulaVolumeCache(device, maxEntries);
  deviceVolumeCaches.set(device, created);
  return created;
}

export function createNebulaVolumeCache(device: GPUDevice, maxEntries = 12): NebulaVolumeCache {
  const bindGroupLayout = device.createBindGroupLayout({
    label: 'baked nebula volume layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        sampler: { type: 'filtering' },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
    ],
  });

  const sampler = device.createSampler({
    label: 'baked nebula volume sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  });

  const upload3D = (
    label: string,
    w: number,
    h: number,
    d: number,
    bytes: Uint8Array | null,
  ): GPUTexture => {
    const tex = device.createTexture({
      label,
      size: [w, h, d],
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const copy = new Uint8Array(new ArrayBuffer(w * h * d * 4));
    if (bytes) copy.set(bytes);
    device.queue.writeTexture(
      { texture: tex },
      copy,
      { bytesPerRow: w * 4, rowsPerImage: h },
      { width: w, height: h, depthOrArrayLayers: d },
    );
    return tex;
  };

  const fallbackVolTex = upload3D('fallback baked nebula phys 3d', 1, 1, 1, null);
  const fallbackTintTex = upload3D('fallback baked nebula tint 3d', 1, 1, 1, null);
  const fallbackHeroTex = upload3D('fallback baked nebula hero 3d', 1, 1, 1, null);
  const fallbackHeroTintTex = upload3D('fallback baked nebula hero tint 3d', 1, 1, 1, null);
  const fallbackOccTex = createSolid3dTex(device, 'fallback baked nebula occ 3d', 255, 255, 255, 255);

  const fallbackBindGroup = device.createBindGroup({
    label: 'fallback baked nebula bind group',
    layout: bindGroupLayout,
    entries: [
      { binding: 0, resource: fallbackVolTex.createView({ dimension: '3d' }) },
      { binding: 1, resource: fallbackTintTex.createView({ dimension: '3d' }) },
      { binding: 2, resource: sampler },
      { binding: 3, resource: fallbackHeroTex.createView({ dimension: '3d' }) },
      { binding: 4, resource: fallbackHeroTintTex.createView({ dimension: '3d' }) },
      { binding: 5, resource: fallbackOccTex.createView({ dimension: '3d' }) },
    ],
  });

  const entries = new Map<string, LoadedNebulaVolume>();
  const inflightPromises = new Map<string, Promise<LoadedNebulaVolume | null>>();
  const failed = new Set<string>();
  const progressListeners = new Set<(p: NebulaPreloadProgress) => void>();
  let disposed = false;

  const emitProgress = (progress: NebulaPreloadProgress): void => {
    for (const listener of progressListeners) {
      try {
        listener(progress);
      } catch {
        // Listener errors must never abort asset streaming.
      }
    }
  };

  const uploadEntry = async (
    uri: string,
    decoded: DecodedNebulaVolume,
  ): Promise<LoadedNebulaVolume | null> => {
    if (disposed) return null;
    const { header, volumeData, tintData, heroData, heroTintData, splatData } = decoded;

    const volumeTexture = upload3D(
      `cvol phys 3d ${uri}`,
      header.volW,
      header.volH,
      header.volD,
      volumeData,
    );
    const tintW = tintData ? header.tintW : 1;
    const tintH = tintData ? header.tintH : 1;
    const tintD = tintData ? header.tintD : 1;
    const tintTexture = upload3D(`cvol tint 3d ${uri}`, tintW, tintH, tintD, tintData);

    const hasHero = Boolean(
      heroData && (header.heroW ?? 0) > 0 && (header.heroH ?? 0) > 0 && (header.heroD ?? 0) > 0,
    );
    const heroW = hasHero ? header.heroW! : 1;
    const heroH = hasHero ? header.heroH! : 1;
    const heroD = hasHero ? header.heroD! : 1;
    const heroTexture = upload3D(
      `cvol hero 3d ${uri}`,
      heroW,
      heroH,
      heroD,
      hasHero ? heroData : null,
    );

    const hasHeroTint = Boolean(hasHero && heroTintData);
    const heroTintTexture = upload3D(
      `cvol hero tint 3d ${uri}`,
      hasHeroTint ? heroW : 1,
      hasHeroTint ? heroH : 1,
      hasHeroTint ? heroD : 1,
      hasHeroTint ? heroTintData : null,
    );

    const occupancyTexture = await generateOccupancyGrid(device, volumeTexture, `cvol occ 3d ${uri}`);
    if (disposed) {
      volumeTexture.destroy();
      tintTexture.destroy();
      heroTexture.destroy();
      heroTintTexture.destroy();
      occupancyTexture.destroy();
      return null;
    }

    const bindGroup = device.createBindGroup({
      label: `cvol bind ${uri}`,
      layout: bindGroupLayout,
      entries: [
        { binding: 0, resource: volumeTexture.createView({ dimension: '3d' }) },
        { binding: 1, resource: tintTexture.createView({ dimension: '3d' }) },
        { binding: 2, resource: sampler },
        { binding: 3, resource: heroTexture.createView({ dimension: '3d' }) },
        { binding: 4, resource: heroTintTexture.createView({ dimension: '3d' }) },
        { binding: 5, resource: occupancyTexture.createView({ dimension: '3d' }) },
      ],
    });

    const loaded: LoadedNebulaVolume = {
      uri,
      header,
      volumeTexture,
      tintTexture,
      heroTexture,
      heroTintTexture,
      occupancyTexture,
      splatData,
      hasHeroTint,
      bindGroup,
    };
    entries.set(uri, loaded);
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (!oldestKey || oldestKey === uri) break;
      const evicted = entries.get(oldestKey);
      entries.delete(oldestKey);
      evicted?.volumeTexture.destroy();
      evicted?.tintTexture.destroy();
      evicted?.heroTexture.destroy();
      evicted?.heroTintTexture.destroy();
      evicted?.occupancyTexture.destroy();
    }
    return loaded;
  };

  const preload = (uri: string): Promise<LoadedNebulaVolume | null> => {
    if (disposed || !uri) return Promise.resolve(null);
    const hit = entries.get(uri);
    if (hit) {
      entries.delete(uri);
      entries.set(uri, hit);
      return Promise.resolve(hit);
    }
    const existingPromise = inflightPromises.get(uri);
    if (existingPromise) {
      return existingPromise;
    }

    failed.delete(uri);

    const job = (async (): Promise<LoadedNebulaVolume | null> => {
      let totalBytes = 0;
      try {
        let rawBuffer: ArrayBuffer | null = null;
        const cached = await readCachedCvol(uri);
        if (cached) {
          const valid = isDevEnvironment()
            ? await validateDevCacheEntry(uri, cached.size, cached.lastModified)
            : true;
          if (valid) {
            rawBuffer = cached.data;
            totalBytes = cached.size;
            emitProgress({ uri, phase: 'fetching', loadedBytes: totalBytes, totalBytes });
          }
        }

        if (!rawBuffer) {
          emitProgress({ uri, phase: 'fetching', loadedBytes: 0, totalBytes: 0 });
          const fetched = await fetchWithProgress(uri, (loaded, total) => {
            totalBytes = total;
            emitProgress({ uri, phase: 'fetching', loadedBytes: loaded, totalBytes: total });
          });
          rawBuffer = fetched.buffer;
          totalBytes = rawBuffer.byteLength;
          await writeCachedCvol(uri, rawBuffer, rawBuffer.byteLength, fetched.lastModified);
        }

        if (disposed) return null;
        emitProgress({ uri, phase: 'decoding', loadedBytes: totalBytes, totalBytes });
        const decoded = await decodeCvolAsync(rawBuffer);

        if (disposed) return null;
        emitProgress({ uri, phase: 'uploading', loadedBytes: totalBytes, totalBytes });
        const loaded = await uploadEntry(uri, decoded);
        if (loaded) {
          emitProgress({ uri, phase: 'ready', loadedBytes: totalBytes, totalBytes });
        }
        return loaded;
      } catch {
        failed.add(uri);
        emitProgress({ uri, phase: 'error', loadedBytes: 0, totalBytes });
        return null;
      } finally {
        inflightPromises.delete(uri);
      }
    })();

    inflightPromises.set(uri, job);
    return job;
  };

  return {
    bindGroupLayout,
    sampler,
    fallbackBindGroup,
    getOrRequest(uri: string): LoadedNebulaVolume | null {
      if (disposed || !uri) return null;
      const hit = entries.get(uri);
      if (hit) {
        entries.delete(uri);
        entries.set(uri, hit);
        return hit;
      }
      if (inflightPromises.has(uri) || failed.has(uri)) {
        return null;
      }
      void preload(uri);
      return null;
    },
    preload,
    has(uri: string): boolean {
      return !disposed && Boolean(uri) && entries.has(uri);
    },
    onProgress(listener: (p: NebulaPreloadProgress) => void): () => void {
      progressListeners.add(listener);
      return () => {
        progressListeners.delete(listener);
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const entry of entries.values()) {
        entry.volumeTexture.destroy();
        entry.tintTexture.destroy();
        entry.heroTexture.destroy();
        entry.heroTintTexture.destroy();
        entry.occupancyTexture.destroy();
      }
      entries.clear();
      progressListeners.clear();
      fallbackVolTex.destroy();
      fallbackTintTex.destroy();
      fallbackHeroTex.destroy();
      fallbackHeroTintTex.destroy();
      fallbackOccTex.destroy();
    },
  };
}
