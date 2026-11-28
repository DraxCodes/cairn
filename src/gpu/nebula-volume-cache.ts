/**
 * Lazy LRU GPU cache for baked `.cvol` hybrid 3D nebula textures.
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
  readonly detailTexture: GPUTexture;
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
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: { type: 'filtering' },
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

  const zeroBytes = new Uint8Array(new ArrayBuffer(4));
  const fallbackVolTex = device.createTexture({
    label: 'fallback baked nebula 3d',
    size: [1, 1, 1],
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: fallbackVolTex },
    zeroBytes,
    { bytesPerRow: 4, rowsPerImage: 1 },
    { width: 1, height: 1, depthOrArrayLayers: 1 },
  );

  const fallbackDetailTex = device.createTexture({
    label: 'fallback baked nebula 2d',
    size: [1, 1],
    dimension: '2d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: fallbackDetailTex },
    zeroBytes,
    { bytesPerRow: 4 },
    { width: 1, height: 1 },
  );

  const fallbackBindGroup = device.createBindGroup({
    label: 'fallback baked nebula bind group',
    layout: bindGroupLayout,
    entries: [
      { binding: 0, resource: fallbackVolTex.createView({ dimension: '3d' }) },
      { binding: 1, resource: fallbackDetailTex.createView() },
      { binding: 2, resource: sampler },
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
    detailData: Uint8Array | null,
  ): void => {
    if (disposed) return;

    const volumeTexture = device.createTexture({
      label: `cvol 3d ${uri}`,
      size: [header.volW, header.volH, header.volD],
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const volCopy = new Uint8Array(new ArrayBuffer(volumeData.byteLength));
    volCopy.set(volumeData);
    device.queue.writeTexture(
      { texture: volumeTexture },
      volCopy,
      { bytesPerRow: header.volW * 4, rowsPerImage: header.volH },
      { width: header.volW, height: header.volH, depthOrArrayLayers: header.volD },
    );

    const detW = detailData ? header.detailW : 1;
    const detH = detailData ? header.detailH : 1;
    const detailTexture = device.createTexture({
      label: `cvol detail 2d ${uri}`,
      size: [detW, detH],
      dimension: '2d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const detCopy = new Uint8Array(new ArrayBuffer(detW * detH * 4));
    if (detailData) detCopy.set(detailData);
    device.queue.writeTexture(
      { texture: detailTexture },
      detCopy,
      { bytesPerRow: detW * 4 },
      { width: detW, height: detH },
    );

    const bindGroup = device.createBindGroup({
      label: `cvol bind ${uri}`,
      layout: bindGroupLayout,
      entries: [
        { binding: 0, resource: volumeTexture.createView({ dimension: '3d' }) },
        { binding: 1, resource: detailTexture.createView() },
        { binding: 2, resource: sampler },
      ],
    });

    entries.set(uri, { uri, header, volumeTexture, detailTexture, bindGroup });
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (!oldestKey || oldestKey === uri) break;
      const evicted = entries.get(oldestKey);
      entries.delete(oldestKey);
      evicted?.volumeTexture.destroy();
      evicted?.detailTexture.destroy();
    }
  };

  return {
    bindGroupLayout,
    fallbackBindGroup,
    getOrRequest(uri: string): LoadedNebulaVolume | null {
      if (disposed || !uri) return null;
      const hit = entries.get(uri);
      if (hit) {
        // Refresh LRU order cleanly on hit.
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
          uploadEntry(uri, decoded.header, decoded.volumeData, decoded.detailData);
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
        entry.detailTexture.destroy();
      }
      entries.clear();
      fallbackVolTex.destroy();
      fallbackDetailTex.destroy();
    },
  };
}
