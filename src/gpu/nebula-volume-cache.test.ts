import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCachedCvol, writeCachedCvol } from './cvol-idb-cache';
import {
  getOrCreateNebulaVolumeCache,
  type NebulaPreloadProgress,
} from './nebula-volume-cache';
import { encodeCvolUncompressed, type NebulaVolumeHeader } from './nebula-volume-format';

function createMockGpuDevice(): GPUDevice {
  const noop = () => ({});
  return {
    createBindGroupLayout: () => ({}),
    createSampler: () => ({}),
    createTexture: () => ({
      createView: noop,
      destroy: () => {},
    }),
    createBindGroup: () => ({}),
    queue: {
      writeTexture: () => {},
    },
  } as unknown as GPUDevice;
}

describe('nebula-volume-cache and cvol-idb-cache', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
    vi.stubGlobal('GPUTextureUsage', {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
      STORAGE_BINDING: 8,
      RENDER_ATTACHMENT: 16,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('degrades safely when indexedDB is unavailable', async () => {
    await expect(writeCachedCvol('/missing.cvol', new ArrayBuffer(8), 8, '')).resolves.toBeUndefined();
    await expect(readCachedCvol('/missing.cvol')).resolves.toBeNull();
  });

  it('reuses device-scoped cache instances per GPUDevice', () => {
    const devA = createMockGpuDevice();
    const devB = createMockGpuDevice();

    const cacheA1 = getOrCreateNebulaVolumeCache(devA);
    const cacheA2 = getOrCreateNebulaVolumeCache(devA);
    const cacheB = getOrCreateNebulaVolumeCache(devB);

    expect(cacheA1).toBe(cacheA2);
    expect(cacheB).not.toBe(cacheA1);
  });

  it('deduplicates concurrent preload requests and reports progress phases', async () => {
    const dev = createMockGpuDevice();
    const cache = getOrCreateNebulaVolumeCache(dev);

    const header: NebulaVolumeHeader = {
      version: 2,
      volW: 2,
      volH: 2,
      volD: 2,
      tintW: 0,
      tintH: 0,
      tintD: 0,
      flags: 0,
      aspectX: 1.5,
      aspectY: 1.4,
      aspectZ: 1.3,
      emissionGain: 1.25,
    };
    const rawVol = new Uint8Array(2 * 2 * 2 * 4).fill(128);
    const packed = encodeCvolUncompressed(header, rawVol);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(packed.slice(), {
        status: 200,
        headers: { 'content-length': String(packed.byteLength) },
      });
    });

    const events: NebulaPreloadProgress[] = [];
    const unsubscribe = cache.onProgress((p) => events.push(p));

    const uri = '/assets/test/mock-nebula.cvol';
    expect(cache.has(uri)).toBe(false);

    const [res1, res2] = await Promise.all([cache.preload(uri), cache.preload(uri)]);
    unsubscribe();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res1).not.toBeNull();
    expect(res1).toBe(res2);
    expect(cache.has(uri)).toBe(true);
    expect(cache.getOrRequest(uri)).toBe(res1);

    const phases = events.map((e) => e.phase);
    expect(phases).toContain('fetching');
    expect(phases).toContain('decoding');
    expect(phases).toContain('uploading');
    expect(phases[phases.length - 1]).toBe('ready');
  });
});
