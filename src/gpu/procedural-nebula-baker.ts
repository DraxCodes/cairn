/**
 * 16-slot device-scoped LRU GPU compute baker for focal, approaching, and nearby procedural nebulae.
 *
 * When the user views or approaches any procedural nebula lacking an authored `.cvol` file, `getOrBake`
 * dispatches `procedural-nebula-bake.wgsl` (128^3 phys + 128^3 tint) followed asynchronously by
 * `generateOccupancyGrid` (32^3 dilated occupancy), builds 480 seeded 3D filament splats, and
 * defers evicted texture destruction across frames so active command encoders never reference
 * destroyed resources.
 */

import procBakeSource from './procedural-nebula-bake.wgsl?raw';
import {
  generateOccupancyGrid,
  type LoadedNebulaVolume,
  type NebulaVolumeCache,
} from './nebula-volume-cache';
import { CVOL_SPLAT_FLOATS, CVOL_VERSION_V4 } from './nebula-volume-format';
import { getOrCreateBindGroupLayout } from './pipeline-cache';
import { formatAddress } from '../frame/address';
import { LY_M } from '../universe/disc';
import type { V2PhenomenonDescriptor } from '../render/v2-phenomenon-scene';

const PROC_VOL_DIM = 128;
const PROC_MAX_CACHE = 16;
const MAX_PROC_BAKES_PER_FRAME = 4;
const PROC_SPLAT_COUNT = 480;
const PROC_UNIFORM_FLOATS = 28;
const PROC_UNIFORM_BYTES = PROC_UNIFORM_FLOATS * 4;

export function proceduralAspectForSubkind(subkindCode: number): readonly [number, number, number] {
  if (subkindCode === 2 || subkindCode === 10 || subkindCode === 6) {
    return [1.68, 1.62, 1.65];
  }
  if (subkindCode === 3) {
    return [1.75, 2.25, 1.75];
  }
  return [2.05, 1.98, 1.95];
}

export interface ProceduralNebulaBaker {
  beginFrame(frameIndex: number): void;
  getOrBake(
    desc: V2PhenomenonDescriptor,
    noiseLutTex: GPUTexture,
    noiseSampler: GPUSampler,
    priority?: boolean,
  ): LoadedNebulaVolume | null;
  dispose(): void;
}

function hash1(n: number): number {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function generateProceduralSplats(
  desc: V2PhenomenonDescriptor,
  aspect: readonly [number, number, number],
): Float32Array {
  const out = new Float32Array(PROC_SPLAT_COUNT * CVOL_SPLAT_FLOATS);
  const salt = desc.seedSalt * 31.7;
  const subkind = desc.subkindCode;
  const cA = desc.colorA;
  const cB = desc.colorB;

  const isWeb = subkind === 4 || subkind === 6;
  const targetCount =
    isWeb
      ? 60
      : subkind === 2 || subkind === 10
        ? 140
        : subkind === 11
          ? 220
          : PROC_SPLAT_COUNT;

  let idx = 0;
  let attempts = 0;
  while (idx < targetCount && attempts < targetCount * 10) {
    const k = attempts++;
    const h0 = hash1(k * 1.13 + salt);
    const h1 = hash1(k * 2.71 + salt * 1.7);
    const h2 = hash1(k * 4.19 + salt * 2.3);
    const h3 = hash1(k * 6.07 + salt * 3.1);
    const h4 = hash1(k * 8.53 + salt * 4.7);
    const h5 = hash1(k * 10.31 + salt * 5.9);

    let px = 0;
    let py = 0;
    let pz = 0;

    if (subkind === 2 || subkind === 10 || subkind === 4 || subkind === 6 || subkind === 9) {
      const theta = h0 * Math.PI * 2;
      const phi = Math.acos(2 * h1 - 1);
      const rLo = subkind === 9 || subkind === 4 || subkind === 6 ? 0.48 : 0.40;
      const rHi = subkind === 9 ? 0.80 : 0.78;
      const rad = rLo + h2 * (rHi - rLo);
      px = rad * Math.sin(phi) * Math.cos(theta) * aspect[0];
      py = rad * Math.cos(phi) * aspect[1];
      pz = rad * Math.sin(phi) * Math.sin(theta) * aspect[2];
    } else if (subkind === 3) {
      const signY = k % 2 === 0 ? 1 : -1;
      const theta = h0 * Math.PI * 2;
      const ay = 0.24 + h1 * 1.18;
      const rCone = (ay * 0.76 + 0.16) * (0.64 + h2 * 0.22);
      px = rCone * Math.cos(theta);
      py = signY * ay;
      pz = rCone * Math.sin(theta);
    } else {
      // Forward-arching upper luminous emission wave (keeps southern dark dust crisp)
      px = (h0 * 2 - 1) * aspect[0] * 0.74;
      py = -0.08 + h1 * aspect[1] * 0.84;
      const waveY = Math.max(0, Math.min(1, (py + 0.15) / (aspect[1] * 0.88)));
      const zWave = -0.42 + 0.96 * Math.pow(waveY, 1.24) + (h2 - 0.5) * 0.48;
      pz = zWave;
    }

    const rSph = Math.hypot(px / aspect[0], py / aspect[1], pz / aspect[2]);
    if (rSph > 0.84) continue;

    const colMix = h3;
    const r = Math.max(0.12, Math.min(1.0, cB[0] * (1 - colMix) + cA[0] * colMix));
    const g = Math.max(0.10, Math.min(1.0, cB[1] * (1 - colMix) + cA[1] * colMix));
    const b = Math.max(0.10, Math.min(1.0, cB[2] * (1 - colMix) + cA[2] * colMix));

    const isThin = subkind === 2 || subkind === 10 || isWeb;
    const s = isThin ? 0.09 + h4 * 0.09 : subkind === 11 ? 0.11 + h4 * 0.12 : 0.13 + h4 * 0.15;
    const density = isWeb
      ? 0.016 + (1 - h2) * 0.018
      : subkind === 2 || subkind === 10
        ? 0.022 + (1 - h2) * 0.026
        : subkind === 11
          ? 0.028 + (1 - h2) * 0.030
          : 0.045 + (1 - h2) * 0.060;
    const base = idx * CVOL_SPLAT_FLOATS;
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    out[base + 3] = s * (0.72 + h5 * 0.58);
    out[base + 4] = s * (0.85 + h3 * 0.60);
    out[base + 5] = s * 0.90;
    out[base + 6] = (h5 - 0.5) * 1.8;
    out[base + 7] = r;
    out[base + 8] = g;
    out[base + 9] = b;
    out[base + 10] = density;
    out[base + 11] = (k % 16) + 0.10;
    idx += 1;
  }
  return out.subarray(0, idx * CVOL_SPLAT_FLOATS);
}

const bakerInstances = new WeakMap<GPUDevice, Promise<ProceduralNebulaBaker>>();

export function getOrCreateProceduralNebulaBaker(
  device: GPUDevice,
  volumeCache: NebulaVolumeCache,
): Promise<ProceduralNebulaBaker> {
  const existing = bakerInstances.get(device);
  if (existing) return existing;

  const pending = (async (): Promise<ProceduralNebulaBaker> => {
    const cache = new Map<string, LoadedNebulaVolume>();
    const pendingOcc = new Set<string>();
    const pendingDestroy: Array<{ readonly entry: LoadedNebulaVolume; readonly retireFrame: number }> =
      [];
    let currentFrame = 0;
    let bakesThisFrame = 0;
    let disposed = false;

    const canCompute =
      typeof device.createComputePipelineAsync === 'function' &&
      typeof device.createShaderModule === 'function' &&
      typeof device.createCommandEncoder === 'function';

    if (!canCompute) {
      return {
        beginFrame: () => {},
        getOrBake: () => null,
        dispose: () => {
          disposed = true;
        },
      };
    }

    const uniformStaging = new Float32Array(PROC_UNIFORM_FLOATS);
    const uniformBuffer = device.createBuffer({
      label: 'procedural nebula bake params',
      size: PROC_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const bakeLayout = getOrCreateBindGroupLayout(device, 'proc-nebula-bake-v1', () =>
      device.createBindGroupLayout({
        label: 'proc nebula bake layout',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
          {
            binding: 3,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
          },
          {
            binding: 4,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
          },
        ],
      }),
    );

    const pipelineLayout = device.createPipelineLayout({
      label: 'proc nebula bake pipeline layout',
      bindGroupLayouts: [bakeLayout],
    });
    const module = device.createShaderModule({ label: 'proc nebula bake wgsl', code: procBakeSource });
    const bakePipeline = await device.createComputePipelineAsync({
      label: 'proc nebula bake compute',
      layout: pipelineLayout,
      compute: { module, entryPoint: 'main' },
    });

    const fallbackTex1 = device.createTexture({
      label: 'proc nebula hero dummy',
      size: [1, 1, 1],
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: fallbackTex1 },
      new Uint8Array([0, 0, 0, 0]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    const fallbackHeroView = fallbackTex1.createView({ dimension: '3d' });

    const fallbackOccTex = device.createTexture({
      label: 'proc nebula initial occ full',
      size: [1, 1, 1],
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: fallbackOccTex },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );

    function destroyEntry(entry: LoadedNebulaVolume): void {
      entry.volumeTexture.destroy();
      entry.tintTexture.destroy();
      if (entry.occupancyTexture !== fallbackOccTex) {
        entry.occupancyTexture.destroy();
      }
    }

    function touchLru(key: string, val: LoadedNebulaVolume): void {
      cache.delete(key);
      cache.set(key, val);
    }

    function evictIfNeeded(): void {
      while (cache.size >= PROC_MAX_CACHE) {
        const oldestKey = cache.keys().next().value;
        if (!oldestKey) break;
        const old = cache.get(oldestKey);
        cache.delete(oldestKey);
        if (old) {
          pendingDestroy.push({ entry: old, retireFrame: currentFrame + 2 });
        }
      }
    }

    return {
      beginFrame(frameIndex: number): void {
        currentFrame = frameIndex;
        bakesThisFrame = 0;
        for (let i = pendingDestroy.length - 1; i >= 0; i -= 1) {
          const item = pendingDestroy[i]!;
          if (item.retireFrame <= frameIndex) {
            destroyEntry(item.entry);
            pendingDestroy.splice(i, 1);
          }
        }
      },

      getOrBake(desc, noiseLutTex, noiseSampler, priority = true): LoadedNebulaVolume | null {
        if (disposed || desc.kind !== 'nebula') return null;
        const key = `proc:${formatAddress(desc.address)}:${desc.subkindCode}:${desc.seedSalt.toFixed(2)}`;
        const hit = cache.get(key);
        if (hit) {
          touchLru(key, hit);
          return hit;
        }

        if (!priority && bakesThisFrame >= MAX_PROC_BAKES_PER_FRAME) {
          return null;
        }

        bakesThisFrame += 1;
        evictIfNeeded();

        const physTex = device.createTexture({
          label: `proc phys 128^3 (${desc.name})`,
          size: [PROC_VOL_DIM, PROC_VOL_DIM, PROC_VOL_DIM],
          dimension: '3d',
          format: 'rgba8unorm',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        });
        const tintTex = device.createTexture({
          label: `proc tint 128^3 (${desc.name})`,
          size: [PROC_VOL_DIM, PROC_VOL_DIM, PROC_VOL_DIM],
          dimension: '3d',
          format: 'rgba8unorm',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        });

        uniformStaging[0] = desc.subkindCode;
        uniformStaging[1] = desc.seedSalt;
        uniformStaging[2] = desc.param1;
        uniformStaging[3] = desc.param2;
        uniformStaging[4] = desc.param3;
        uniformStaging[5] = desc.param4;
        uniformStaging[6] = desc.param5;
        uniformStaging[7] = desc.radiusM / LY_M;
        uniformStaging[8] = desc.colorA[0];
        uniformStaging[9] = desc.colorA[1];
        uniformStaging[10] = desc.colorA[2];
        uniformStaging[11] = 1;
        uniformStaging[12] = desc.colorB[0];
        uniformStaging[13] = desc.colorB[1];
        uniformStaging[14] = desc.colorB[2];
        uniformStaging[15] = 1;
        uniformStaging[16] = desc.colorC[0];
        uniformStaging[17] = desc.colorC[1];
        uniformStaging[18] = desc.colorC[2];
        uniformStaging[19] = 1;
        const aspect = proceduralAspectForSubkind(desc.subkindCode);
        uniformStaging[20] = aspect[0];
        uniformStaging[21] = aspect[1];
        uniformStaging[22] = aspect[2];
        uniformStaging[23] = 1;
        uniformStaging[24] = -0.18;
        uniformStaging[25] = 0.90;
        uniformStaging[26] = 0.36;
        uniformStaging[27] = 1;
        device.queue.writeBuffer(uniformBuffer, 0, uniformStaging);

        const computeBg = device.createBindGroup({
          label: `proc bake bind (${desc.name})`,
          layout: bakeLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuffer } },
            { binding: 1, resource: noiseLutTex.createView({ dimension: '3d' }) },
            { binding: 2, resource: noiseSampler },
            { binding: 3, resource: physTex.createView({ dimension: '3d' }) },
            { binding: 4, resource: tintTex.createView({ dimension: '3d' }) },
          ],
        });

        const encoder = device.createCommandEncoder({ label: `proc bake (${desc.name})` });
        const pass = encoder.beginComputePass({ label: `proc bake pass (${desc.name})` });
        pass.setPipeline(bakePipeline);
        pass.setBindGroup(0, computeBg);
        const wg = PROC_VOL_DIM / 4;
        pass.dispatchWorkgroups(wg, wg, wg);
        pass.end();
        device.queue.submit([encoder.finish()]);

        const splatData = generateProceduralSplats(desc, aspect);
        const splatCount = Math.floor(splatData.length / CVOL_SPLAT_FLOATS);
        const buildBind = (occView: GPUTextureView) =>
          device.createBindGroup({
            label: `proc vol render bind (${desc.name})`,
            layout: volumeCache.bindGroupLayout,
            entries: [
              { binding: 0, resource: physTex.createView({ dimension: '3d' }) },
              { binding: 1, resource: tintTex.createView({ dimension: '3d' }) },
              { binding: 2, resource: volumeCache.sampler },
              { binding: 3, resource: fallbackHeroView },
              { binding: 4, resource: fallbackHeroView },
              { binding: 5, resource: occView },
            ],
          });

        const loaded: LoadedNebulaVolume = {
          uri: key,
          header: {
            version: CVOL_VERSION_V4,
            volW: PROC_VOL_DIM,
            volH: PROC_VOL_DIM,
            volD: PROC_VOL_DIM,
            tintW: PROC_VOL_DIM,
            tintH: PROC_VOL_DIM,
            tintD: PROC_VOL_DIM,
            flags: 1,
            aspectX: aspect[0],
            aspectY: aspect[1],
            aspectZ: aspect[2],
            emissionGain: 1.72,
            heroes: [],
            splatCount,
          },
          volumeTexture: physTex,
          tintTexture: tintTex,
          heroTexture: fallbackTex1,
          heroTintTexture: fallbackTex1,
          occupancyTexture: fallbackOccTex,
          splatData,
          hasHeroTint: false,
          bindGroup: buildBind(fallbackOccTex.createView({ dimension: '3d' })),
        };
        touchLru(key, loaded);

        // Upgrade `occupancyTexture` asynchronously once pipeline promise settles.
        if (!pendingOcc.has(key)) {
          pendingOcc.add(key);
          void generateOccupancyGrid(device, physTex, `proc occ (${desc.name})`)
            .then((occTex) => {
              pendingOcc.delete(key);
              const curr = cache.get(key);
              if (disposed || !curr || curr !== loaded) {
                occTex.destroy();
                return;
              }
              cache.set(key, {
                ...curr,
                occupancyTexture: occTex,
                bindGroup: buildBind(occTex.createView({ dimension: '3d' })),
              });
            })
            .catch(() => {
              pendingOcc.delete(key);
            });
        }

        return loaded;
      },

      dispose(): void {
        if (disposed) return;
        disposed = true;
        for (const item of pendingDestroy) {
          destroyEntry(item.entry);
        }
        pendingDestroy.length = 0;
        for (const entry of cache.values()) {
          destroyEntry(entry);
        }
        cache.clear();
        uniformBuffer.destroy();
        fallbackTex1.destroy();
        fallbackOccTex.destroy();
      },
    };
  })();

  bakerInstances.set(device, pending);
  return pending;
}
