/**
 * Lazy LRU GPU cache for baked `.cvol` v2 / v3 physical dual-3D + nested hero atlas nebula textures.
 *
 * Allocates zero per-frame textures or bind groups: callers ask `getOrRequest(uri)` synchronously
 * during uniform packing, receiving either the cached `LoadedNebulaVolume` or `null` while an
 * asynchronous background fetch + `decodeCvol` upload completes. Procedural nebulae (or missing/
 * loading URIs) bind the tiny shared `fallbackBindGroup`.
 */

import { decodeCvol, type NebulaVolumeHeader } from './nebula-volume-format';

export interface LoadedNebulaVolume {
  readonly uri: string;
  readonly header: NebulaVolumeHeader;
  readonly volumeTexture: GPUTexture;
  readonly tintTexture: GPUTexture;
  readonly heroTexture: GPUTexture;
  readonly bindGroup: GPUBindGroup;
}

export interface NebulaVolumeCache {
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly fallbackBindGroup: GPUBindGroup;
  getOrRequest(uri: string): LoadedNebulaVolume | null;
  dispose(): void;
}

export function createNebulaVolumeCache(device: GPUDevice, maxEntries = 6): NebulaVolumeCache {
  const bindGroupLayout = device.createBindGroupLayout({
    label: 'baked nebula volume layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: { type: 'filtering' },
      },
      {
        binding: 3,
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

  const fallbackBindGroup = device.createBindGroup({
    label: 'fallback baked nebula bind group',
    layout: bindGroupLayout,
    entries: [
      { binding: 0, resource: fallbackVolTex.createView({ dimension: '3d' }) },
      { binding: 1, resource: fallbackTintTex.createView({ dimension: '3d' }) },
      { binding: 2, resource: sampler },
      { binding: 3, resource: fallbackHeroTex.createView({ dimension: '3d' }) },
    ],
  });

  const entries = new Map<string, LoadedNebulaVolume>();
  const inflight = new Set<string>();
  const failed = new Set<string>();
  let disposed = false;

  const uploadEntry = (
    uri: string,
    header: NebulaVolumeHeader,
    volumeData: Uint8Array,
    tintData: Uint8Array | null,
    heroData: Uint8Array | null,
  ): void => {
    if (disposed) return;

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

    const hasHero = Boolean(heroData && (header.heroW ?? 0) > 0 && (header.heroH ?? 0) > 0 && (header.heroD ?? 0) > 0);
    const heroW = hasHero ? header.heroW! : 1;
    const heroH = hasHero ? header.heroH! : 1;
    const heroD = hasHero ? header.heroD! : 1;
    const heroTexture = upload3D(`cvol hero 3d ${uri}`, heroW, heroH, heroD, hasHero ? heroData : null);

    const bindGroup = device.createBindGroup({
      label: `cvol bind ${uri}`,
      layout: bindGroupLayout,
      entries: [
        { binding: 0, resource: volumeTexture.createView({ dimension: '3d' }) },
        { binding: 1, resource: tintTexture.createView({ dimension: '3d' }) },
        { binding: 2, resource: sampler },
        { binding: 3, resource: heroTexture.createView({ dimension: '3d' }) },
      ],
    });

    entries.set(uri, { uri, header, volumeTexture, tintTexture, heroTexture, bindGroup });
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (!oldestKey || oldestKey === uri) break;
      const evicted = entries.get(oldestKey);
      entries.delete(oldestKey);
      evicted?.volumeTexture.destroy();
      evicted?.tintTexture.destroy();
      evicted?.heroTexture.destroy();
    }
  };

  return {
    bindGroupLayout,
    fallbackBindGroup,
    getOrRequest(uri: string): LoadedNebulaVolume | null {
      if (disposed || !uri) return null;
      const hit = entries.get(uri);
      if (hit) {
        entries.delete(uri);
        entries.set(uri, hit);
        return hit;
      }
      if (inflight.has(uri) || failed.has(uri)) {
        return null;
      }
      inflight.add(uri);
      void fetch(uri)
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${uri}`);
          const buf = await res.arrayBuffer();
          const decoded = await decodeCvol(buf);
          uploadEntry(uri, decoded.header, decoded.volumeData, decoded.tintData, decoded.heroData);
        })
        .catch(() => {
          failed.add(uri);
        })
        .finally(() => {
          inflight.delete(uri);
        });
      return null;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const entry of entries.values()) {
        entry.volumeTexture.destroy();
        entry.tintTexture.destroy();
        entry.heroTexture.destroy();
      }
      entries.clear();
      fallbackVolTex.destroy();
      fallbackTintTex.destroy();
      fallbackHeroTex.destroy();
    },
  };
}
