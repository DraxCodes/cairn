/**
 * Live compute-updated 1024^2 x 6 magnetic-LIC star surface cubemap + 512^2 x 6 tangent flow cubemap.
 *
 * Updates the active-region dipole buffer every frame and runs incremental WebGPU compute updates:
 * - Full 6-face bake on initial entry, star change, or large simulation time jump (`?t=` / fast-forward).
 * - Steady-state 1-face/frame rolling updates (~0.25 ms) so sunspot drift, pole mergers, flares,
 *   and magnetic fibrils evolve continuously without dropping 4K frame rates.
 */

import starCubemapSource from './star-cubemap.wgsl?raw';
import starDetailLutSource from './star-detail-lut.wgsl?raw';
import { getOrCreateBindGroupLayout } from './pipeline-cache';
import {
  STAR_ACTIVITY_BYTES,
  STAR_ACTIVITY_FLOATS,
  evaluateStarActivity,
  packStarActivityUniform,
  type StarActivitySnapshot,
} from './star-activity';
import type { StarMorphologyParams } from './star-morphology';

export const STAR_CUBEMAP_SIZE = 1024;
export const STAR_FIELD_CUBEMAP_SIZE = 512;
export const STAR_CUBEMAP_MIPS = Math.floor(Math.log2(STAR_CUBEMAP_SIZE)) + 1;

export interface StarCubemapManager {
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly bindGroup: GPUBindGroup;
  readonly activityBuffer: GPUBuffer;
  createConsumerBindGroup(customActivityBuffer: GPUBuffer): GPUBindGroup;
  currentActivity(): StarActivitySnapshot | null;
  updateActivity(
    seed: number,
    tempK: number,
    activityTimeS: number,
    fluidTimeS: number,
    starVisible: boolean,
    forceFullBake?: boolean,
    morphology?: StarMorphologyParams,
  ): void;
  encodePendingUpdates(encoder: GPUCommandEncoder): boolean;
  reload(source: string): Promise<void>;
  dispose(): void;
}

async function compileStarCubeModule(device: GPUDevice, source: string): Promise<GPUShaderModule> {
  device.pushErrorScope('validation');
  const mod = device.createShaderModule({ label: 'star cubemap compute', code: source });
  const err = await device.popErrorScope();
  if (err) throw new Error(`WGSL compilation failed (star-cubemap):\n${err.message}`);

  const info = await mod.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    throw new Error(
      `WGSL compilation failed (star-cubemap):\n${errors
        .map((m) => `line ${m.lineNum}:${m.linePos} — ${m.message}`)
        .join('\n')}`,
    );
  }
  return mod;
}

interface StarDetailLut {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly sampler: GPUSampler;
}

const starDetailLutCache = new WeakMap<GPUDevice, Promise<StarDetailLut>>();

async function getOrCreateStarDetailLut(device: GPUDevice): Promise<StarDetailLut> {
  const existing = starDetailLutCache.get(device);
  if (existing) return existing;

  const promise = (async () => {
    const texture = device.createTexture({
      label: 'star solar detail 128^3 lut',
      size: [128, 128, 128],
      dimension: '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const sampler = device.createSampler({
      label: 'star solar detail 3d sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
    });

    device.pushErrorScope('validation');
    const mod = device.createShaderModule({ label: 'star detail lut compute', code: starDetailLutSource });
    const modErr = await device.popErrorScope();
    if (modErr) throw new Error(`WGSL compilation failed (star-detail-lut):\n${modErr.message}`);

    const info = await mod.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length > 0) {
      throw new Error(
        `WGSL compilation failed (star-detail-lut):\n${errors
          .map((m) => `line ${m.lineNum}:${m.linePos} — ${m.message}`)
          .join('\n')}`,
      );
    }

    device.pushErrorScope('validation');
    const pipeline = await device.createComputePipelineAsync({
      label: 'star detail lut compute pipeline',
      layout: 'auto',
      compute: { module: mod, entryPoint: 'main' },
    });
    const pipeErr = await device.popErrorScope();
    if (pipeErr) throw new Error(`Pipeline failed (star-detail-lut):\n${pipeErr.message}`);

    const bindGroup = device.createBindGroup({
      label: 'star detail lut bake bind',
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: texture.createView() }],
    });

    const encoder = device.createCommandEncoder({ label: 'star detail lut bake' });
    const pass = encoder.beginComputePass({ label: 'star detail lut pass' });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(32, 32, 32);
    pass.end();
    device.queue.submit([encoder.finish()]);

    return {
      texture,
      view: texture.createView({ dimension: '3d' }),
      sampler,
    };
  })().catch((err) => {
    starDetailLutCache.delete(device);
    throw err;
  });

  starDetailLutCache.set(device, promise);
  return promise;
}

export async function createStarCubemapManager(device: GPUDevice): Promise<StarCubemapManager> {
  const size = STAR_CUBEMAP_SIZE;
  const fieldSize = STAR_FIELD_CUBEMAP_SIZE;
  const mipCount = STAR_CUBEMAP_MIPS;
  const detailLut = await getOrCreateStarDetailLut(device);

  const surfaceTex = device.createTexture({
    label: 'star surface magnetic LIC cubemap',
    size: [size, size, 6],
    mipLevelCount: mipCount,
    format: 'rgba16float',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.COPY_DST,
  });

  const fieldTex = device.createTexture({
    label: 'star magnetic tangent field cubemap',
    size: [fieldSize, fieldSize, 6],
    mipLevelCount: 1,
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });

  const scratchASize = Math.max(1, size >> 1);
  const scratchBSize = Math.max(1, size >> 2);
  const mipScratchA = device.createTexture({
    label: 'star cubemap mip scratch A',
    size: [scratchASize, scratchASize, 6],
    format: 'rgba16float',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });
  const mipScratchB = device.createTexture({
    label: 'star cubemap mip scratch B',
    size: [scratchBSize, scratchBSize, 6],
    format: 'rgba16float',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });

  const cubeSampler = device.createSampler({
    label: 'star cubemap trilinear sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
  });

  const activityStaging = new Float32Array(STAR_ACTIVITY_FLOATS);
  const activityBuffer = device.createBuffer({
    label: 'star activity uniform',
    size: STAR_ACTIVITY_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const bindGroupLayout = getOrCreateBindGroupLayout(device, 'star-cubemap-consumer-v2', () =>
    device.createBindGroupLayout({
      label: 'star cubemap consumer layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: 'cube' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: 'cube' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 5,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
      ],
    }),
  );

  const surfaceCubeView = surfaceTex.createView({
    dimension: 'cube',
    baseMipLevel: 0,
    mipLevelCount: mipCount,
    arrayLayerCount: 6,
  });
  const fieldCubeView = fieldTex.createView({
    dimension: 'cube',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: 6,
  });

  function createConsumerBindGroup(customActivityBuffer: GPUBuffer): GPUBindGroup {
    return device.createBindGroup({
      label: 'star cubemap consumer bind',
      layout: bindGroupLayout,
      entries: [
        { binding: 0, resource: surfaceCubeView },
        { binding: 1, resource: fieldCubeView },
        { binding: 2, resource: cubeSampler },
        { binding: 3, resource: { buffer: customActivityBuffer } },
        { binding: 4, resource: detailLut.view },
        { binding: 5, resource: detailLut.sampler },
      ],
    });
  }

  const bindGroup = createConsumerBindGroup(activityBuffer);

  const computeBakeLayout = device.createBindGroupLayout({
    label: 'star cubemap bake layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' },
      },
    ],
  });

  const mipLayout = device.createBindGroupLayout({
    label: 'star cubemap mip layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' },
      },
    ],
  });

  const surfaceWriteView = surfaceTex.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: 6,
  });
  const fieldWriteView = fieldTex.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: 6,
  });

  const bakeBuffers: GPUBuffer[] = [];
  const bakeBindGroups: GPUBindGroup[] = [];
  for (let face = 0; face < 6; face += 1) {
    const buf = device.createBuffer({
      label: `star cubemap bake meta face ${face}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buf, 0, new Float32Array([face, size, fieldSize, 0]));
    bakeBuffers.push(buf);
    bakeBindGroups.push(
      device.createBindGroup({
        label: `star cubemap bake bind face ${face}`,
        layout: computeBakeLayout,
        entries: [
          { binding: 0, resource: { buffer: buf } },
          { binding: 1, resource: { buffer: activityBuffer } },
          { binding: 2, resource: surfaceWriteView },
          { binding: 3, resource: fieldWriteView },
        ],
      }),
    );
  }

  const surfaceMip0ReadView = surfaceTex.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: 6,
  });
  const scratchAReadView = mipScratchA.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: 6,
  });
  const scratchAWriteView = mipScratchA.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: 6,
  });
  const scratchBReadView = mipScratchB.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: 6,
  });
  const scratchBWriteView = mipScratchB.createView({
    dimension: '2d-array',
    baseMipLevel: 0,
    mipLevelCount: 1,
    arrayLayerCount: 6,
  });

  const mipUniforms: GPUBuffer[] = [];
  const mipBindGroups: GPUBindGroup[] = [];
  for (let m = 1; m < mipCount; m += 1) {
    const uniformBuf = device.createBuffer({
      label: `star mip params ${m}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const srcView =
      m === 1 ? surfaceMip0ReadView : m % 2 === 0 ? scratchAReadView : scratchBReadView;
    const dstWriteView = m % 2 === 1 ? scratchAWriteView : scratchBWriteView;
    mipUniforms.push(uniformBuf);
    mipBindGroups.push(
      device.createBindGroup({
        label: `star cubemap mip bind ${m}`,
        layout: mipLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: srcView },
          { binding: 2, resource: dstWriteView },
        ],
      }),
    );
  }

  async function buildPipelines(mod: GPUShaderModule): Promise<{
    bake: GPUComputePipeline;
    mip: GPUComputePipeline;
  }> {
    device.pushErrorScope('validation');
    const bake = await device.createComputePipelineAsync({
      label: 'star cubemap face bake compute',
      layout: device.createPipelineLayout({ bindGroupLayouts: [computeBakeLayout] }),
      compute: { module: mod, entryPoint: 'cs_bake_star_surface' },
    });
    const mip = await device.createComputePipelineAsync({
      label: 'star cubemap mip compute',
      layout: device.createPipelineLayout({ bindGroupLayouts: [mipLayout] }),
      compute: { module: mod, entryPoint: 'cs_downsample_star_mip' },
    });
    const err = await device.popErrorScope();
    if (err) throw new Error(`Star cubemap compute pipeline failed:\n${err.message}`);
    return { bake, mip };
  }

  let { bake: bakePipeline, mip: mipPipeline } = await buildPipelines(
    await compileStarCubeModule(device, starCubemapSource),
  );

  let initializedKey: string | null = null;
  let lastBakedTimeS = NaN;
  let lastBakedFluidS = NaN;
  let rollingFace = 0;
  let queuedFaces: number[] = [];
  let snapshot: StarActivitySnapshot | null = null;
  let disposed = false;

  const u32MipScratch = new Uint32Array(4);

  function encodeMipUpdate(encoder: GPUCommandEncoder, startLayer: number, layerCount: number): void {
    for (let m = 1; m < mipCount; m += 1) {
      const dstSize = Math.max(1, size >> m);
      const uniformBuf = mipUniforms[m - 1]!;
      const mipBg = mipBindGroups[m - 1]!;
      const dstTex = m % 2 === 1 ? mipScratchA : mipScratchB;
      const srcLayerBase = m === 1 ? startLayer : 0;

      u32MipScratch[0] = dstSize;
      u32MipScratch[1] = srcLayerBase;
      u32MipScratch[2] = layerCount;
      u32MipScratch[3] = 0;
      device.queue.writeBuffer(uniformBuf, 0, u32MipScratch);

      const pass = encoder.beginComputePass({ label: `star cubemap mip ${m}` });
      pass.setPipeline(mipPipeline);
      pass.setBindGroup(0, mipBg);
      pass.dispatchWorkgroups(Math.ceil(dstSize / 8), Math.ceil(dstSize / 8), layerCount);
      pass.end();

      encoder.copyTextureToTexture(
        { texture: dstTex, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { texture: surfaceTex, mipLevel: m, origin: { x: 0, y: 0, z: startLayer } },
        { width: dstSize, height: dstSize, depthOrArrayLayers: layerCount },
      );
    }
  }

  return {
    bindGroupLayout,
    bindGroup,
    activityBuffer,
    createConsumerBindGroup,
    currentActivity: () => snapshot,

    updateActivity(
      seed,
      tempK,
      activityTimeS,
      fluidTimeS,
      starVisible,
      forceFullBake = false,
      morphology,
    ): void {
      if (disposed) return;
      const morphKey = morphology
        ? `${morphology.spotSuppression.toFixed(2)}|${morphology.granuleFreq.toFixed(1)}|${morphology.prominenceMode}|${morphology.oblateness.toFixed(2)}`
        : 'auto';
      const idKey = `${Math.round(seed * 1e6)}|${Math.round(tempK)}|${morphKey}`;
      const nextSnap = evaluateStarActivity(seed, tempK, activityTimeS, fluidTimeS, morphology);
      snapshot = nextSnap;
      packStarActivityUniform(activityStaging, nextSnap);
      device.queue.writeBuffer(activityBuffer, 0, activityStaging);

      const identityChanged = idKey !== initializedKey;
      const jumpedTime =
        !Number.isFinite(lastBakedTimeS) || Math.abs(activityTimeS - lastBakedTimeS) > 250_000;

      if (identityChanged || forceFullBake || jumpedTime) {
        queuedFaces = [0, 1, 2, 3, 4, 5];
        initializedKey = idKey;
        lastBakedTimeS = activityTimeS;
        lastBakedFluidS = fluidTimeS;
        rollingFace = 0;
      } else if (
        starVisible &&
        (Math.abs(activityTimeS - lastBakedTimeS) > 120 ||
          !Number.isFinite(lastBakedFluidS) ||
          Math.abs(fluidTimeS - lastBakedFluidS) > 0.35)
      ) {
        queuedFaces = [rollingFace];
        rollingFace = (rollingFace + 1) % 6;
        lastBakedTimeS = activityTimeS;
        lastBakedFluidS = fluidTimeS;
      }
    },

    encodePendingUpdates(encoder: GPUCommandEncoder): boolean {
      if (disposed || queuedFaces.length === 0) return false;
      const faces = queuedFaces;
      queuedFaces = [];

      const groups = Math.ceil(size / 16);
      for (const face of faces) {
        const pass = encoder.beginComputePass({ label: `star cubemap compute face ${face}` });
        pass.setPipeline(bakePipeline);
        pass.setBindGroup(0, bakeBindGroups[face]!);
        pass.dispatchWorkgroups(groups, groups, 1);
        pass.end();
      }

      if (faces.length === 6) {
        encodeMipUpdate(encoder, 0, 6);
      } else if (faces.length === 1) {
        encodeMipUpdate(encoder, faces[0]!, 1);
      }
      return true;
    },

    async reload(source: string): Promise<void> {
      const mod = await compileStarCubeModule(device, source);
      const next = await buildPipelines(mod);
      if (disposed) return;
      bakePipeline = next.bake;
      mipPipeline = next.mip;
      initializedKey = null;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      surfaceTex.destroy();
      fieldTex.destroy();
      mipScratchA.destroy();
      mipScratchB.destroy();
      activityBuffer.destroy();
      for (const b of bakeBuffers) b.destroy();
      for (const b of mipUniforms) b.destroy();
    },
  };
}
