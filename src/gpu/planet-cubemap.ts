/**
 * On-demand compute-baked 1024x1024x6 procedural planet cubemap LRU cache (`texture_cube_array`).
 *
 * High-detail solid worlds (Earth, Moon, Mars, Europa, Io, Pluto, terrestrial exoplanets) bake
 * progressively across 3 frames (`PLANET_CUBEMAP_FACES_PER_FRAME = 2`) into `rgba8unorm` albedo+mask
 * and object-space normal+height cubemap arrays with compute-downsampled mip chains, eliminating
 * per-fragment Worley loops and finite-difference bump taps while keeping clouds, cities, auroras,
 * ring shadows, and Hillaire atmospheres live.
 *
 * Includes a dormant `PlanetMacroOverlayProvider` seam so optional real-data macro overlays (e.g.
 * Sol NASA/LRO maps) can blend in without touching `scene.wgsl`, `renderer.ts`, or the LRU cache.
 */

import planetCubemapSource from './planet-cubemap.wgsl?raw';
import { getOrCreateBindGroupLayout } from './pipeline-cache';
import { BODY_MESH_KIND, BODY_VISUAL_PROFILE } from '../render/system-scene';

export const PLANET_CUBEMAP_SIZE = 1024;
export const PLANET_CUBEMAP_SLOTS = 4;
export const PLANET_CUBEMAP_MIPS = Math.floor(Math.log2(PLANET_CUBEMAP_SIZE)) + 1;
export const PLANET_CUBEMAP_FACES_PER_FRAME = 2;
export const PLANET_CUBEMAP_MIN_DETAIL = 0.14;

const BAKEABLE_PROFILES = new Set<number>([
  BODY_VISUAL_PROFILE.default,
  BODY_VISUAL_PROFILE.earthOcean,
  BODY_VISUAL_PROFILE.marsDesert,
  BODY_VISUAL_PROFILE.crateredSilicate,
  BODY_VISUAL_PROFILE.cryoLineae,
  BODY_VISUAL_PROFILE.volcanicSulfur,
  BODY_VISUAL_PROFILE.plutoTholin,
]);

export interface PlanetMacroOverlay {
  readonly tag: string;
  readonly albedoTexture: GPUTexture;
  readonly blendWeight: number;
}

export interface PlanetMacroOverlayProvider {
  getOverlay(bodyKey: string): PlanetMacroOverlay | null;
}

export interface PlanetCubemapOptions {
  readonly macroOverlayProvider?: PlanetMacroOverlayProvider;
  readonly size?: number;
  readonly slots?: number;
  readonly facesPerFrame?: number;
}

export interface PlanetBakeRequest {
  readonly bodyKey: string;
  readonly id: string;
  readonly profile: number;
  readonly meshKind: number;
  readonly detail: number;
  readonly surfaceSeed: number;
  readonly color: readonly [number, number, number];
  readonly overlayTag?: string;
}

export interface PlanetBakeBatch {
  readonly slot: number;
  readonly cacheKey: string;
  readonly request: PlanetBakeRequest;
  readonly startFace: number;
  readonly faceCount: number;
  readonly finalBatch: boolean;
}

export interface LruFrameResolution {
  readonly readySlots: Map<string, number>;
  readonly activeBake: PlanetBakeBatch | null;
}

/** True only for spherical solid bodies that benefit from static compute-baked terrain cubemaps. */
export function isCubemapBakeableProfile(profile: number, meshKind: number): boolean {
  return meshKind === BODY_MESH_KIND.sphere && BAKEABLE_PROFILES.has(Math.round(profile));
}

/** Build a deterministic invalidation key for a planet's baked surface state. */
export function makeBodyCacheKey(req: PlanetBakeRequest): string {
  const c0 = Math.round(req.color[0] * 1000);
  const c1 = Math.round(req.color[1] * 1000);
  const c2 = Math.round(req.color[2] * 1000);
  const seedKey = req.surfaceSeed.toFixed(6);
  const overlay = req.overlayTag ?? '';
  return `${req.bodyKey}|p${Math.round(req.profile)}|s${seedKey}|c${c0},${c1},${c2}|o${overlay}`;
}

/**
 * WebGPU standard cube face direction for face `0..5` (+X,-X,+Y,-Y,+Z,-Z) and `(u, v) ∈ [0, 1]`.
 * Matches `cube_face_dir` in `planet-cubemap.wgsl` verbatim.
 */
export function cubeFaceUvToDir(face: number, u: number, v: number): readonly [number, number, number] {
  const s = u * 2 - 1;
  const t = v * 2 - 1;
  let x = 0;
  let y = 0;
  let z = 0;
  if (face === 0) {
    x = 1;
    y = -t;
    z = -s;
  } else if (face === 1) {
    x = -1;
    y = -t;
    z = s;
  } else if (face === 2) {
    x = s;
    y = 1;
    z = t;
  } else if (face === 3) {
    x = s;
    y = -1;
    z = -t;
  } else if (face === 4) {
    x = s;
    y = -t;
    z = 1;
  } else {
    x = -s;
    y = -t;
    z = -1;
  }
  const invLen = 1 / Math.hypot(x, y, z);
  return [x * invLen, y * invLen, z * invLen];
}

interface LruSlotState {
  cacheKey: string | null;
  lastUsedFrame: number;
  state: 'empty' | 'baking' | 'ready';
  nextFace: number;
  request: PlanetBakeRequest | null;
}

/** Pure, deterministic LRU scheduler for progressive 6-face planet cubemap baking. */
export class PlanetCubemapLru {
  readonly slotsCount: number;
  readonly facesPerFrame: number;
  private readonly slots: LruSlotState[];

  constructor(
    slotsCount: number = PLANET_CUBEMAP_SLOTS,
    facesPerFrame: number = PLANET_CUBEMAP_FACES_PER_FRAME,
  ) {
    this.slotsCount = Math.max(1, Math.floor(slotsCount));
    this.facesPerFrame = Math.min(6, Math.max(1, Math.floor(facesPerFrame)));
    this.slots = Array.from({ length: this.slotsCount }, () => ({
      cacheKey: null,
      lastUsedFrame: -1,
      state: 'empty',
      nextFace: 0,
      request: null,
    }));
  }

  resolveFrame(frameIndex: number, requests: readonly PlanetBakeRequest[]): LruFrameResolution {
    const eligible = requests
      .filter((r) => isCubemapBakeableProfile(r.profile, r.meshKind) && r.detail >= PLANET_CUBEMAP_MIN_DETAIL)
      .sort((a, b) => {
        if (Math.abs(b.detail - a.detail) > 1e-6) return b.detail - a.detail;
        return a.id.localeCompare(b.id);
      })
      .slice(0, this.slotsCount);

    const readySlots = new Map<string, number>();
    const activeKeys = new Set<string>();
    const desired = eligible.map((request) => {
      const cacheKey = makeBodyCacheKey(request);
      activeKeys.add(cacheKey);
      return { request, cacheKey };
    });

    const slotByKey = new Map<string, number>();
    for (let i = 0; i < this.slots.length; i += 1) {
      const s = this.slots[i]!;
      if (s.cacheKey !== null && s.state !== 'empty') {
        slotByKey.set(s.cacheKey, i);
      }
    }

    for (const item of desired) {
      const idx = slotByKey.get(item.cacheKey);
      if (idx !== undefined) {
        const s = this.slots[idx]!;
        s.lastUsedFrame = frameIndex;
        if (s.state === 'ready') {
          readySlots.set(item.request.bodyKey, idx);
        }
      }
    }

    // 1. Continue an in-progress bake if that body is still among the active top-N requests.
    for (let i = 0; i < this.slots.length; i += 1) {
      const s = this.slots[i]!;
      if (s.state === 'baking' && s.cacheKey !== null && activeKeys.has(s.cacheKey) && s.request) {
        const startFace = s.nextFace;
        const faceCount = Math.min(this.facesPerFrame, 6 - startFace);
        if (faceCount > 0) {
          return {
            readySlots,
            activeBake: {
              slot: i,
              cacheKey: s.cacheKey,
              request: s.request,
              startFace,
              faceCount,
              finalBatch: startFace + faceCount >= 6,
            },
          };
        }
      }
    }

    // 2. Otherwise start baking the highest-priority desired body that lacks a ready slot.
    for (const item of desired) {
      if (slotByKey.has(item.cacheKey)) continue;
      const targetSlot = this.pickEvictionSlot(activeKeys);
      if (targetSlot < 0) break;
      const s = this.slots[targetSlot]!;
      s.cacheKey = item.cacheKey;
      s.lastUsedFrame = frameIndex;
      s.state = 'baking';
      s.nextFace = 0;
      s.request = item.request;
      const faceCount = Math.min(this.facesPerFrame, 6);
      return {
        readySlots,
        activeBake: {
          slot: targetSlot,
          cacheKey: item.cacheKey,
          request: item.request,
          startFace: 0,
          faceCount,
          finalBatch: faceCount >= 6,
        },
      };
    }

    return { readySlots, activeBake: null };
  }

  private pickEvictionSlot(activeKeys: ReadonlySet<string>): number {
    for (let i = 0; i < this.slots.length; i += 1) {
      if (this.slots[i]!.state === 'empty') return i;
    }
    let bestIdx = -1;
    let oldestFrame = Infinity;
    for (let i = 0; i < this.slots.length; i += 1) {
      const s = this.slots[i]!;
      if (s.cacheKey !== null && activeKeys.has(s.cacheKey)) continue;
      if (s.lastUsedFrame < oldestFrame) {
        oldestFrame = s.lastUsedFrame;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  markBatchEncoded(slotIndex: number, cacheKey: string, bakedFaces: number): void {
    const s = this.slots[slotIndex];
    if (!s || s.cacheKey !== cacheKey || s.state !== 'baking') return;
    s.nextFace = Math.min(6, s.nextFace + bakedFaces);
    if (s.nextFace >= 6) {
      s.state = 'ready';
    }
  }

  invalidate(cacheKey?: string): void {
    for (const s of this.slots) {
      if (!cacheKey || s.cacheKey === cacheKey) {
        s.cacheKey = null;
        s.lastUsedFrame = -1;
        s.state = 'empty';
        s.nextFace = 0;
        s.request = null;
      }
    }
  }
}

export interface Noise3dLutHandle {
  readonly view: GPUTextureView;
  readonly sampler: GPUSampler;
}

export interface PlanetCubemapManager {
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly bindGroup: GPUBindGroup;
  prepareFrame(frameIndex: number, requests: readonly PlanetBakeRequest[]): Map<string, number>;
  encodePendingBakes(encoder: GPUCommandEncoder): boolean;
  invalidate(cacheKey?: string): void;
  dispose(): void;
}

const BAKE_PARAM_FLOATS = 12;

export async function createPlanetCubemapManager(
  device: GPUDevice,
  noiseLut: Noise3dLutHandle,
  options: PlanetCubemapOptions = {},
): Promise<PlanetCubemapManager> {
  const size = options.size ?? PLANET_CUBEMAP_SIZE;
  const slots = options.slots ?? PLANET_CUBEMAP_SLOTS;
  const facesPerFrame = options.facesPerFrame ?? PLANET_CUBEMAP_FACES_PER_FRAME;
  const mipCount = Math.floor(Math.log2(size)) + 1;
  const totalLayers = slots * 6;
  const lru = new PlanetCubemapLru(slots, facesPerFrame);

  const albedoTex = device.createTexture({
    label: 'planet cubemap albedo+mask array',
    size: [size, size, totalLayers],
    mipLevelCount: mipCount,
    format: 'rgba8unorm',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.COPY_SRC,
  });
  const normalTex = device.createTexture({
    label: 'planet cubemap normal+height array',
    size: [size, size, totalLayers],
    mipLevelCount: mipCount,
    format: 'rgba8unorm',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.COPY_SRC,
  });

  // Ping-pong scratch arrays keep mip downsample source & storage destination on distinct textures.
  const scratchASize = Math.max(1, size >> 1);
  const scratchBSize = Math.max(1, size >> 2);
  const mipScratchA = device.createTexture({
    label: 'planet cubemap mip scratch A',
    size: [scratchASize, scratchASize, 6],
    format: 'rgba8unorm',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });
  const mipScratchB = device.createTexture({
    label: 'planet cubemap mip scratch B',
    size: [scratchBSize, scratchBSize, 6],
    format: 'rgba8unorm',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });

  const dummyOverlayTex = device.createTexture({
    label: 'planet cubemap dummy macro overlay',
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: dummyOverlayTex },
    new Uint8Array([0, 0, 0, 0]),
    { bytesPerRow: 4 },
    [1, 1],
  );
  const dummyOverlayView = dummyOverlayTex.createView();

  const cubeSampler = device.createSampler({
    label: 'planet cubemap trilinear sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
  });
  const overlaySampler = device.createSampler({
    label: 'planet macro overlay sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'clamp-to-edge',
  });

  const bindGroupLayout = getOrCreateBindGroupLayout(device, 'planet-cubemap-consumer', () =>
    device.createBindGroupLayout({
      label: 'scene planet cubemap layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: 'cube-array' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: 'cube-array' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
      ],
    }),
  );

  const bindGroup = device.createBindGroup({
    label: 'scene planet cubemap bind',
    layout: bindGroupLayout,
    entries: [
      {
        binding: 0,
        resource: albedoTex.createView({
          dimension: 'cube-array',
          baseMipLevel: 0,
          mipLevelCount: mipCount,
          arrayLayerCount: totalLayers,
        }),
      },
      {
        binding: 1,
        resource: normalTex.createView({
          dimension: 'cube-array',
          baseMipLevel: 0,
          mipLevelCount: mipCount,
          arrayLayerCount: totalLayers,
        }),
      },
      { binding: 2, resource: cubeSampler },
    ],
  });

  const noiseComputeLayout = device.createBindGroupLayout({
    label: 'planet bake 3d noise layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
    ],
  });
  const bakeParamsLayout = device.createBindGroupLayout({
    label: 'planet bake params layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
    ],
  });
  const bakeOutLayout = device.createBindGroupLayout({
    label: 'planet bake out layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' },
      },
    ],
  });
  const mipLayout = device.createBindGroupLayout({
    label: 'planet cubemap mip layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' },
      },
    ],
  });

  let bakePipeline: GPUComputePipeline;
  let mipPipeline: GPUComputePipeline;
  try {
    const module = device.createShaderModule({ label: 'planet cubemap compute', code: planetCubemapSource });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length > 0) {
      throw new Error(`WGSL compilation failed (planet-cubemap): ${errors.map((e) => e.message).join('; ')}`);
    }

    bakePipeline = await device.createComputePipelineAsync({
      label: 'planet cubemap face bake compute',
      layout: device.createPipelineLayout({ bindGroupLayouts: [noiseComputeLayout, bakeParamsLayout, bakeOutLayout] }),
      compute: { module, entryPoint: 'cs_bake_planet_face' },
    });
    mipPipeline = await device.createComputePipelineAsync({
      label: 'planet cubemap mip compute',
      layout: device.createPipelineLayout({ bindGroupLayouts: [mipLayout] }),
      compute: { module, entryPoint: 'cs_downsample_cubemap' },
    });
  } catch (err) {
    albedoTex.destroy();
    normalTex.destroy();
    mipScratchA.destroy();
    mipScratchB.destroy();
    dummyOverlayTex.destroy();
    throw err;
  }

  const noiseComputeBg = device.createBindGroup({
    label: 'planet bake 3d noise bind',
    layout: noiseComputeLayout,
    entries: [
      { binding: 0, resource: noiseLut.view },
      { binding: 1, resource: noiseLut.sampler },
    ],
  });
  const bakeOutBg = device.createBindGroup({
    label: 'planet bake mip0 array bind',
    layout: bakeOutLayout,
    entries: [
      {
        binding: 0,
        resource: albedoTex.createView({
          dimension: '2d-array',
          baseMipLevel: 0,
          mipLevelCount: 1,
          arrayLayerCount: totalLayers,
        }),
      },
      {
        binding: 1,
        resource: normalTex.createView({
          dimension: '2d-array',
          baseMipLevel: 0,
          mipLevelCount: 1,
          arrayLayerCount: totalLayers,
        }),
      },
    ],
  });

  // Per-face uniform buffers prevent writeBuffer aliasing across multiple faces encoded in one frame.
  const bakeBuffers: GPUBuffer[] = [];
  const bakeScratchData = new Float32Array(BAKE_PARAM_FLOATS);
  for (let face = 0; face < 6; face += 1) {
    bakeBuffers.push(
      device.createBuffer({
        label: `planet cubemap bake params face ${face}`,
        size: BAKE_PARAM_FLOATS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
    );
  }

  // Per-(mip, target) uniform buffers avoid aliasing across all mip passes on the final bake frame.
  const mipBuffers: GPUBuffer[] = [];
  const mipCountPerTex = Math.max(0, mipCount - 1);
  for (let i = 0; i < mipCountPerTex * 2; i += 1) {
    mipBuffers.push(
      device.createBuffer({
        label: `planet cubemap mip params ${i}`,
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
    );
  }

  const albedoMip0ReadView = albedoTex.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: totalLayers,
  });
  const normalMip0ReadView = normalTex.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: totalLayers,
  });
  const scratchAReadView = mipScratchA.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: 1, arrayLayerCount: 6 });
  const scratchAWriteView = mipScratchA.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: 1, arrayLayerCount: 6 });
  const scratchBReadView = mipScratchB.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: 1, arrayLayerCount: 6 });
  const scratchBWriteView = mipScratchB.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: 1, arrayLayerCount: 6 });

  let pendingBatch: PlanetBakeBatch | null = null;
  let disposed = false;

  function encodeMipChain(encoder: GPUCommandEncoder, mainTex: GPUTexture, mainMip0View: GPUTextureView, slot: number, isNormal: 0 | 1): void {
    const slotLayerBase = slot * 6;
    const u32Scratch = new Uint32Array(4);

    for (let m = 1; m < mipCount; m += 1) {
      const dstSize = Math.max(1, size >> m);
      const bufIdx = isNormal * mipCountPerTex + (m - 1);
      const uniformBuf = mipBuffers[bufIdx]!;

      const srcView =
        m === 1
          ? mainMip0View
          : m % 2 === 0
            ? scratchAReadView
            : scratchBReadView;
      const dstTex = m % 2 === 1 ? mipScratchA : mipScratchB;
      const dstWriteView = m % 2 === 1 ? scratchAWriteView : scratchBWriteView;
      const srcLayerBase = m === 1 ? slotLayerBase : 0;

      u32Scratch[0] = dstSize;
      u32Scratch[1] = srcLayerBase;
      u32Scratch[2] = 0;
      u32Scratch[3] = isNormal;
      device.queue.writeBuffer(uniformBuf, 0, u32Scratch);

      const mipBg = device.createBindGroup({
        layout: mipLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: srcView },
          { binding: 2, resource: dstWriteView },
        ],
      });

      const pass = encoder.beginComputePass({ label: `planet cubemap mip ${m} (${isNormal ? 'normal' : 'albedo'})` });
      pass.setPipeline(mipPipeline);
      pass.setBindGroup(0, mipBg);
      pass.dispatchWorkgroups(Math.ceil(dstSize / 8), Math.ceil(dstSize / 8), 6);
      pass.end();

      encoder.copyTextureToTexture(
        { texture: dstTex, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { texture: mainTex, mipLevel: m, origin: { x: 0, y: 0, z: slotLayerBase } },
        { width: dstSize, height: dstSize, depthOrArrayLayers: 6 },
      );
    }
  }

  return {
    bindGroupLayout,
    bindGroup,
    prepareFrame(frameIndex: number, requests: readonly PlanetBakeRequest[]): Map<string, number> {
      if (disposed) return new Map();
      const annotated = options.macroOverlayProvider
        ? requests.map((r) => {
            const ov = options.macroOverlayProvider!.getOverlay(r.bodyKey);
            return ov ? { ...r, overlayTag: ov.tag } : r;
          })
        : requests;
      const resolved = lru.resolveFrame(frameIndex, annotated);
      pendingBatch = resolved.activeBake;
      return resolved.readySlots;
    },
    encodePendingBakes(encoder: GPUCommandEncoder): boolean {
      const batch = pendingBatch;
      pendingBatch = null;
      if (disposed || !batch) return false;

      const overlay = options.macroOverlayProvider?.getOverlay(batch.request.bodyKey) ?? null;
      const overlayView = overlay ? overlay.albedoTexture.createView() : dummyOverlayView;
      const overlayWeight = overlay ? Math.max(0, Math.min(1, overlay.blendWeight)) : 0;

      const groups = Math.ceil(size / 8);
      for (let offset = 0; offset < batch.faceCount; offset += 1) {
        const face = batch.startFace + offset;
        const uniformBuf = bakeBuffers[face]!;
        bakeScratchData[0] = batch.request.color[0];
        bakeScratchData[1] = batch.request.color[1];
        bakeScratchData[2] = batch.request.color[2];
        bakeScratchData[3] = batch.request.profile;
        bakeScratchData[4] = batch.request.surfaceSeed;
        bakeScratchData[5] = face;
        bakeScratchData[6] = batch.slot;
        bakeScratchData[7] = size;
        bakeScratchData[8] = overlayWeight;
        bakeScratchData[9] = 0;
        bakeScratchData[10] = 0;
        bakeScratchData[11] = 0;
        device.queue.writeBuffer(uniformBuf, 0, bakeScratchData);

        const paramsBg = device.createBindGroup({
          layout: bakeParamsLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 1, resource: overlayView },
            { binding: 2, resource: overlaySampler },
          ],
        });

        const pass = encoder.beginComputePass({ label: `planet cubemap bake slot ${batch.slot} face ${face}` });
        pass.setPipeline(bakePipeline);
        pass.setBindGroup(0, noiseComputeBg);
        pass.setBindGroup(1, paramsBg);
        pass.setBindGroup(2, bakeOutBg);
        pass.dispatchWorkgroups(groups, groups, 1);
        pass.end();
      }

      if (batch.finalBatch && mipCount > 1) {
        encodeMipChain(encoder, albedoTex, albedoMip0ReadView, batch.slot, 0);
        encodeMipChain(encoder, normalTex, normalMip0ReadView, batch.slot, 1);
      }

      lru.markBatchEncoded(batch.slot, batch.cacheKey, batch.faceCount);
      return true;
    },
    invalidate(cacheKey?: string): void {
      lru.invalidate(cacheKey);
      pendingBatch = null;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      pendingBatch = null;
      albedoTex.destroy();
      normalTex.destroy();
      mipScratchA.destroy();
      mipScratchB.destroy();
      dummyOverlayTex.destroy();
      for (const buf of bakeBuffers) buf.destroy();
      for (const buf of mipBuffers) buf.destroy();
    },
  };
}
