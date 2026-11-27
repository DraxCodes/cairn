import postprocessSource from './postprocess.wgsl?raw';

export const BLOOM_MIP_COUNT = 6;
export const HISTOGRAM_BINS = 256;
export const POST_PARAMS_FLOATS = 20;
export const POST_PARAMS_BYTES = POST_PARAMS_FLOATS * 4;

// Prefilter (1) + Downsample (5) + Upsample (5) + Histogram (1) + Adapt (1) + Tonemap (1) = 14 slots.
const UNIFORM_SLOTS = 14;
const SLOT_HISTOGRAM = 0;
const SLOT_ADAPT = 1;
const SLOT_PREFILTER = 2;
const SLOT_DOWN_BASE = 3; // slots 3..7 (mips 1..5)
const SLOT_UP_BASE = 8; // slots 8..12 (mips 4..0)
const SLOT_TONEMAP = 13;

export const DEFAULT_POST_CONFIG = {
  bloomThreshold: 1.05,
  bloomKnee: 0.55,
  bloomStrength: 0.075,
  maxRadiance: 24.0,
  minLogLum: -8.0,
  maxLogLum: 4.0,
  minExposure: 0.62,
  maxExposure: 1.35,
  speedUp: 1.4,
  speedDown: 3.2,
  keyValue: 0.2,
  lowPercent: 0.35,
  highPercent: 0.95,
  filterRadius: 1.0,
} as const;

export type PostExposureMode = 'auto' | 'fixed' | 'bypass';

export interface PostEncodeOptions {
  readonly dtS: number;
  readonly exposureMode: PostExposureMode;
  readonly adaptExposure: boolean;
  readonly timestampQuerySet?: GPUQuerySet | null;
  readonly timestampStartIndex?: number;
  readonly timestampEndIndex?: number;
}

export interface PostProcessHandle {
  encode(
    encoder: GPUCommandEncoder,
    sceneHdrView: GPUTextureView,
    outputView: GPUTextureView,
    width: number,
    height: number,
    options: PostEncodeOptions,
  ): void;
  reload(source: string): Promise<void>;
  dispose(): void;
}

export interface BloomMipSize {
  readonly width: number;
  readonly height: number;
}

export function computeBloomMipSizes(
  width: number,
  height: number,
  levels: number = BLOOM_MIP_COUNT,
): BloomMipSize[] {
  const sizes: BloomMipSize[] = [];
  let w = Math.max(1, Math.floor(width / 2));
  let h = Math.max(1, Math.floor(height / 2));
  for (let i = 0; i < levels; i += 1) {
    sizes.push({ width: w, height: h });
    w = Math.max(1, Math.floor(w / 2));
    h = Math.max(1, Math.floor(h / 2));
  }
  return sizes;
}

export function packPostParams(
  dest: Float32Array,
  offsetFloats: number,
  srcWidth: number,
  srcHeight: number,
  dtS: number,
  exposureMode: PostExposureMode,
): void {
  const safeW = Math.max(1, srcWidth);
  const safeH = Math.max(1, srcHeight);
  const cfg = DEFAULT_POST_CONFIG;

  dest[offsetFloats + 0] = 1 / safeW;
  dest[offsetFloats + 1] = 1 / safeH;
  dest[offsetFloats + 2] = safeW;
  dest[offsetFloats + 3] = safeH;

  dest[offsetFloats + 4] = cfg.bloomThreshold;
  dest[offsetFloats + 5] = cfg.bloomKnee;
  dest[offsetFloats + 6] = cfg.bloomStrength;
  dest[offsetFloats + 7] = cfg.maxRadiance;

  dest[offsetFloats + 8] = cfg.minLogLum;
  dest[offsetFloats + 9] = 1 / (cfg.maxLogLum - cfg.minLogLum);
  dest[offsetFloats + 10] = cfg.minExposure;
  dest[offsetFloats + 11] = cfg.maxExposure;

  dest[offsetFloats + 12] = Math.max(0, Math.min(0.25, dtS));
  dest[offsetFloats + 13] = cfg.speedUp;
  dest[offsetFloats + 14] = cfg.speedDown;
  dest[offsetFloats + 15] = exposureMode === 'bypass' ? 2 : exposureMode === 'fixed' ? 1 : 0;

  dest[offsetFloats + 16] = cfg.keyValue;
  dest[offsetFloats + 17] = cfg.lowPercent;
  dest[offsetFloats + 18] = cfg.highPercent;
  dest[offsetFloats + 19] = cfg.filterRadius;
}

const AGX_INSET_COLS: readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
] = [
  [0.842479062253094, 0.0423282422610123, 0.0423756549057051],
  [0.0784335999999992, 0.878468636469772, 0.0784336],
  [0.0792237451477643, 0.0791661274605434, 0.879142973793104],
];

const AGX_OUTSET_COLS: readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
] = [
  [1.19687900512017, -0.0528968517574562, -0.0529716355144438],
  [-0.0980208811401368, 1.15190312990417, -0.0980434501171241],
  [-0.0990297440797205, -0.0989611768448433, 1.15107367264116],
];

function mulMat3(
  cols: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
  ],
  v: readonly [number, number, number],
): [number, number, number] {
  return [
    cols[0][0] * v[0] + cols[1][0] * v[1] + cols[2][0] * v[2],
    cols[0][1] * v[0] + cols[1][1] * v[1] + cols[2][1] * v[2],
    cols[0][2] * v[0] + cols[1][2] * v[1] + cols[2][2] * v[2],
  ];
}

function agxPolyScalar(x: number): number {
  const x2 = x * x;
  const x4 = x2 * x2;
  return (
    15.5 * x4 * x2 -
    40.14 * x4 * x +
    31.96 * x4 -
    6.868 * x2 * x +
    0.4298 * x2 +
    0.1191 * x -
    0.00232
  );
}

/** CPU reference implementation of Blender 4.0 AgX Punchy matching `postprocess.wgsl`. */
export function agxReferenceTonemap(
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const peak = Math.max(r, g, b);
  if (!(peak > 1e-7)) return [0, 0, 0];
  const zt = Math.max(0, Math.min(1, peak / 2e-4));
  const zeroGate = zt * zt * (3 - 2 * zt);

  const clamped: [number, number, number] = [Math.max(0, r), Math.max(0, g), Math.max(0, b)];
  const inset = mulMat3(AGX_INSET_COLS, clamped);
  const minEv = -12.47393;
  const maxEv = 4.026069;
  const logMapped = inset.map((v) => {
    const ev = Math.log2(Math.max(v, 1e-10));
    const norm = Math.max(0, Math.min(1, (ev - minEv) / (maxEv - minEv)));
    return agxPolyScalar(norm);
  }) as [number, number, number];

  const luma =
    0.2126 * logMapped[0] + 0.7152 * logMapped[1] + 0.0722 * logMapped[2];
  const punchy = logMapped.map((v) => {
    const p = Math.pow(Math.max(v, 0), 1.18);
    return luma + (p - luma) * 1.18;
  }) as [number, number, number];

  const outset = mulMat3(AGX_OUTSET_COLS, punchy);
  return [
    Math.max(0, Math.min(1, outset[0])) * zeroGate,
    Math.max(0, Math.min(1, outset[1])) * zeroGate,
    Math.max(0, Math.min(1, outset[2])) * zeroGate,
  ];
}

interface PostPipelines {
  readonly prefilter: GPURenderPipeline;
  readonly downsample: GPURenderPipeline;
  readonly upsample: GPURenderPipeline;
  readonly histogram: GPUComputePipeline;
  readonly adapt: GPUComputePipeline;
  readonly tonemap: GPURenderPipeline;
}

async function compilePostModule(device: GPUDevice, source: string): Promise<GPUShaderModule> {
  device.pushErrorScope('validation');
  const module = device.createShaderModule({ label: 'postprocess', code: source });
  const err = await device.popErrorScope();
  if (err) throw new Error(`WGSL compilation failed (postprocess):\n${err.message}`);

  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    throw new Error(
      `WGSL compilation failed (postprocess):\n${errors
        .map((m) => `line ${m.lineNum}:${m.linePos} — ${m.message}`)
        .join('\n')}`,
    );
  }
  return module;
}

async function guardPostPipeline<T>(
  device: GPUDevice,
  what: string,
  build: () => Promise<T>,
): Promise<T> {
  device.pushErrorScope('validation');
  try {
    const pipeline = await build();
    const err = await device.popErrorScope();
    if (err) throw new Error(`Pipeline creation failed (${what}):\n${err.message}`);
    return pipeline;
  } catch (error) {
    await device.popErrorScope().catch(() => null);
    throw error;
  }
}

export async function createPostProcessPipeline(
  device: GPUDevice,
  outputFormat: GPUTextureFormat,
): Promise<PostProcessHandle> {
  const strideBytes = Math.max(256, device.limits.minUniformBufferOffsetAlignment || 256);
  const strideFloats = strideBytes / 4;
  const uniformStaging = new Float32Array(UNIFORM_SLOTS * strideFloats);
  const uniformBuffer = device.createBuffer({
    label: 'postprocess params',
    size: UNIFORM_SLOTS * strideBytes,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const histogramBuffer = device.createBuffer({
    label: 'postprocess histogram',
    size: HISTOGRAM_BINS * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const exposureBuffer = device.createBuffer({
    label: 'postprocess exposure state',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(exposureBuffer, 0, new Float32Array([1.0, 0.2, 1.0, 0.0]));

  const linearSampler = device.createSampler({
    label: 'postprocess linear sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  const uniformLayout = device.createBindGroupLayout({
    label: 'postprocess uniform layout',
    entries: [
      {
        binding: 0,
        visibility:
          GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
        buffer: {
          type: 'uniform',
          hasDynamicOffset: true,
          minBindingSize: POST_PARAMS_BYTES,
        },
      },
    ],
  });

  const bloomTexLayout = device.createBindGroupLayout({
    label: 'postprocess bloom tex layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });

  const histogramBindLayout = device.createBindGroupLayout({
    label: 'postprocess histogram layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'unfilterable-float' },
      },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  });

  const adaptBindLayout = device.createBindGroupLayout({
    label: 'postprocess adapt layout',
    entries: [
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  });

  const tonemapInputLayout = device.createBindGroupLayout({
    label: 'postprocess tonemap input layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float' },
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      {
        binding: 3,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'read-only-storage' },
      },
    ],
  });

  const bloomPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [uniformLayout, bloomTexLayout],
  });
  const histPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [uniformLayout, histogramBindLayout],
  });
  const adaptPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [uniformLayout, adaptBindLayout],
  });
  const tonemapPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [uniformLayout, tonemapInputLayout],
  });

  const uniformBindGroup = device.createBindGroup({
    label: 'postprocess uniform bind',
    layout: uniformLayout,
    entries: [
      {
        binding: 0,
        resource: { buffer: uniformBuffer, offset: 0, size: POST_PARAMS_BYTES },
      },
    ],
  });

  const adaptBindGroup = device.createBindGroup({
    label: 'postprocess adapt bind',
    layout: adaptBindLayout,
    entries: [
      { binding: 4, resource: { buffer: histogramBuffer } },
      { binding: 5, resource: { buffer: exposureBuffer } },
    ],
  });

  async function buildPipelines(source: string): Promise<PostPipelines> {
    const module = await compilePostModule(device, source);
    const bloomTarget: GPUColorTargetState = { format: 'rgba16float' };
    const upsampleTarget: GPUColorTargetState = {
      format: 'rgba16float',
      blend: {
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      },
    };

    const [prefilter, downsample, upsample, histogram, adapt, tonemap] = await Promise.all([
      guardPostPipeline(device, 'bloom prefilter', () =>
        device.createRenderPipelineAsync({
          label: 'bloom prefilter',
          layout: bloomPipelineLayout,
          vertex: { module, entryPoint: 'vs_fullscreen' },
          fragment: { module, entryPoint: 'fs_bloom_prefilter', targets: [bloomTarget] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        }),
      ),
      guardPostPipeline(device, 'bloom downsample', () =>
        device.createRenderPipelineAsync({
          label: 'bloom downsample',
          layout: bloomPipelineLayout,
          vertex: { module, entryPoint: 'vs_fullscreen' },
          fragment: { module, entryPoint: 'fs_bloom_downsample', targets: [bloomTarget] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        }),
      ),
      guardPostPipeline(device, 'bloom upsample', () =>
        device.createRenderPipelineAsync({
          label: 'bloom upsample',
          layout: bloomPipelineLayout,
          vertex: { module, entryPoint: 'vs_fullscreen' },
          fragment: { module, entryPoint: 'fs_bloom_upsample', targets: [upsampleTarget] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        }),
      ),
      guardPostPipeline(device, 'exposure histogram', () =>
        device.createComputePipelineAsync({
          label: 'exposure histogram',
          layout: histPipelineLayout,
          compute: { module, entryPoint: 'cs_histogram' },
        }),
      ),
      guardPostPipeline(device, 'exposure adapt', () =>
        device.createComputePipelineAsync({
          label: 'exposure adapt',
          layout: adaptPipelineLayout,
          compute: { module, entryPoint: 'cs_adapt_exposure' },
        }),
      ),
      guardPostPipeline(device, 'agx tonemap', () =>
        device.createRenderPipelineAsync({
          label: 'agx tonemap',
          layout: tonemapPipelineLayout,
          vertex: { module, entryPoint: 'vs_fullscreen' },
          fragment: { module, entryPoint: 'fs_tonemap', targets: [{ format: outputFormat }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        }),
      ),
    ]);

    return { prefilter, downsample, upsample, histogram, adapt, tonemap };
  }

  let pipelines = await buildPipelines(postprocessSource);
  let disposed = false;

  let primaryMips: { width: number; height: number; mipTextures: GPUTexture[]; mipViews: GPUTextureView[]; mipSizes: BloomMipSize[]; mipSampleBindGroups: GPUBindGroup[] } | null = null;
  let primaryViews: { sceneHdrView: GPUTextureView; prefilterBindGroup: GPUBindGroup; histBindGroup: GPUBindGroup; tonemapBindGroup: GPUBindGroup } | null = null;

  let offscreenMips: { width: number; height: number; mipTextures: GPUTexture[]; mipViews: GPUTextureView[]; mipSizes: BloomMipSize[]; mipSampleBindGroups: GPUBindGroup[] } | null = null;

  function buildMipResources(width: number, height: number): {
    mipTextures: GPUTexture[];
    mipViews: GPUTextureView[];
    mipSizes: BloomMipSize[];
    mipSampleBindGroups: GPUBindGroup[];
  } {
    const mipSizes = computeBloomMipSizes(width, height, BLOOM_MIP_COUNT);
    const mipTextures: GPUTexture[] = [];
    const mipViews: GPUTextureView[] = [];
    const mipSampleBindGroups: GPUBindGroup[] = [];
    for (let i = 0; i < mipSizes.length; i += 1) {
      const sz = mipSizes[i]!;
      const tex = device.createTexture({
        label: `bloom mip ${i}`,
        size: [sz.width, sz.height],
        format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      const view = tex.createView();
      const bindGroup = device.createBindGroup({
        label: `bloom mip ${i} sample`,
        layout: bloomTexLayout,
        entries: [
          { binding: 0, resource: view },
          { binding: 1, resource: linearSampler },
        ],
      });
      mipTextures.push(tex);
      mipViews.push(view);
      mipSampleBindGroups.push(bindGroup);
    }
    return { mipTextures, mipViews, mipSizes, mipSampleBindGroups };
  }

  function destroyMipChain(chain: { mipTextures: GPUTexture[] } | null): void {
    if (!chain) return;
    for (const tex of chain.mipTextures) tex.destroy();
  }

  function createInputBindGroups(
    sceneHdrView: GPUTextureView,
    bloomMip0View: GPUTextureView,
  ): {
    sceneHdrView: GPUTextureView;
    prefilterBindGroup: GPUBindGroup;
    histBindGroup: GPUBindGroup;
    tonemapBindGroup: GPUBindGroup;
  } {
    return {
      sceneHdrView,
      prefilterBindGroup: device.createBindGroup({
        label: 'bloom prefilter src',
        layout: bloomTexLayout,
        entries: [
          { binding: 0, resource: sceneHdrView },
          { binding: 1, resource: linearSampler },
        ],
      }),
      histBindGroup: device.createBindGroup({
        label: 'exposure histogram bind',
        layout: histogramBindLayout,
        entries: [
          { binding: 0, resource: sceneHdrView },
          { binding: 4, resource: { buffer: histogramBuffer } },
        ],
      }),
      tonemapBindGroup: device.createBindGroup({
        label: 'agx tonemap bind',
        layout: tonemapInputLayout,
        entries: [
          { binding: 0, resource: sceneHdrView },
          { binding: 1, resource: linearSampler },
          { binding: 2, resource: bloomMip0View },
          { binding: 3, resource: { buffer: exposureBuffer } },
        ],
      }),
    };
  }

  function ensureTargets(
    sceneHdrView: GPUTextureView,
    width: number,
    height: number,
    cachePrimary: boolean,
  ) {
    if (cachePrimary) {
      if (!primaryMips || primaryMips.width !== width || primaryMips.height !== height) {
        destroyMipChain(primaryMips);
        primaryMips = { width, height, ...buildMipResources(width, height) };
        primaryViews = null;
      }
      if (!primaryViews || primaryViews.sceneHdrView !== sceneHdrView) {
        primaryViews = createInputBindGroups(sceneHdrView, primaryMips.mipViews[0]!);
      }
      return { ...primaryMips, ...primaryViews };
    }

    if (!offscreenMips || offscreenMips.width !== width || offscreenMips.height !== height) {
      destroyMipChain(offscreenMips);
      offscreenMips = { width, height, ...buildMipResources(width, height) };
    }
    const views = createInputBindGroups(sceneHdrView, offscreenMips.mipViews[0]!);
    return { ...offscreenMips, ...views };
  }

  return {
    encode(encoder, sceneHdrView, outputView, width, height, options) {
      if (disposed) return;
      const targets = ensureTargets(sceneHdrView, width, height, options.adaptExposure);
      const { dtS, exposureMode, adaptExposure, timestampQuerySet, timestampStartIndex, timestampEndIndex } =
        options;
      const hasTs =
        timestampQuerySet != null &&
        timestampStartIndex !== undefined &&
        timestampEndIndex !== undefined;

      // Pack per-pass dynamic uniform slots.
      packPostParams(uniformStaging, SLOT_HISTOGRAM * strideFloats, width, height, dtS, exposureMode);
      packPostParams(uniformStaging, SLOT_ADAPT * strideFloats, width, height, dtS, exposureMode);
      packPostParams(uniformStaging, SLOT_PREFILTER * strideFloats, width, height, dtS, exposureMode);
      for (let i = 1; i < BLOOM_MIP_COUNT; i += 1) {
        const srcSz = targets.mipSizes[i - 1]!;
        packPostParams(
          uniformStaging,
          (SLOT_DOWN_BASE + (i - 1)) * strideFloats,
          srcSz.width,
          srcSz.height,
          dtS,
          exposureMode,
        );
      }
      for (let i = BLOOM_MIP_COUNT - 2; i >= 0; i -= 1) {
        const srcSz = targets.mipSizes[i + 1]!;
        packPostParams(
          uniformStaging,
          (SLOT_UP_BASE + i) * strideFloats,
          srcSz.width,
          srcSz.height,
          dtS,
          exposureMode,
        );
      }
      packPostParams(uniformStaging, SLOT_TONEMAP * strideFloats, width, height, dtS, exposureMode);
      device.queue.writeBuffer(uniformBuffer, 0, uniformStaging);

      if (exposureMode !== 'bypass') {
        if (adaptExposure) {
          const histPass = encoder.beginComputePass({
            label: 'exposure histogram',
            ...(hasTs
              ? {
                  timestampWrites: {
                    querySet: timestampQuerySet,
                    beginningOfPassWriteIndex: timestampStartIndex,
                  },
                }
              : {}),
          });
          histPass.setPipeline(pipelines.histogram);
          histPass.setBindGroup(0, uniformBindGroup, [SLOT_HISTOGRAM * strideBytes]);
          histPass.setBindGroup(1, targets.histBindGroup);
          const wgX = Math.max(1, Math.ceil(Math.ceil(width / 4) / 16));
          const wgY = Math.max(1, Math.ceil(Math.ceil(height / 4) / 16));
          histPass.dispatchWorkgroups(wgX, wgY);
          histPass.end();

          const adaptPass = encoder.beginComputePass({ label: 'exposure adapt' });
          adaptPass.setPipeline(pipelines.adapt);
          adaptPass.setBindGroup(0, uniformBindGroup, [SLOT_ADAPT * strideBytes]);
          adaptPass.setBindGroup(1, adaptBindGroup);
          adaptPass.dispatchWorkgroups(1);
          adaptPass.end();
        }

        // Bloom prefilter (scene HDR -> mip 0).
        const prePass = encoder.beginRenderPass({
          label: 'bloom prefilter',
          colorAttachments: [
            {
              view: targets.mipViews[0]!,
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
          ...(hasTs && !adaptExposure
            ? {
                timestampWrites: {
                  querySet: timestampQuerySet,
                  beginningOfPassWriteIndex: timestampStartIndex,
                },
              }
            : {}),
        });
        prePass.setPipeline(pipelines.prefilter);
        prePass.setBindGroup(0, uniformBindGroup, [SLOT_PREFILTER * strideBytes]);
        prePass.setBindGroup(1, targets.prefilterBindGroup);
        prePass.draw(3);
        prePass.end();

        // Bloom downsample mips 1..5.
        for (let i = 1; i < BLOOM_MIP_COUNT; i += 1) {
          const pass = encoder.beginRenderPass({
            label: `bloom down ${i}`,
            colorAttachments: [
              {
                view: targets.mipViews[i]!,
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                loadOp: 'clear',
                storeOp: 'store',
              },
            ],
          });
          pass.setPipeline(pipelines.downsample);
          pass.setBindGroup(0, uniformBindGroup, [(SLOT_DOWN_BASE + (i - 1)) * strideBytes]);
          pass.setBindGroup(1, targets.mipSampleBindGroups[i - 1]!);
          pass.draw(3);
          pass.end();
        }

        // Bloom upsample additive blend mips 4..0.
        for (let i = BLOOM_MIP_COUNT - 2; i >= 0; i -= 1) {
          const pass = encoder.beginRenderPass({
            label: `bloom up ${i}`,
            colorAttachments: [
              {
                view: targets.mipViews[i]!,
                loadOp: 'load',
                storeOp: 'store',
              },
            ],
          });
          pass.setPipeline(pipelines.upsample);
          pass.setBindGroup(0, uniformBindGroup, [(SLOT_UP_BASE + i) * strideBytes]);
          pass.setBindGroup(1, targets.mipSampleBindGroups[i + 1]!);
          pass.draw(3);
          pass.end();
        }
      }

      // Final AgX Punchy composite + IGN dither onto swapchain/output.
      const tonemapPass = encoder.beginRenderPass({
        label: 'agx tonemap',
        colorAttachments: [
          {
            view: outputView,
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
        ...(hasTs
          ? {
              timestampWrites: {
                querySet: timestampQuerySet,
                ...(exposureMode === 'bypass' ? { beginningOfPassWriteIndex: timestampStartIndex } : {}),
                endOfPassWriteIndex: timestampEndIndex,
              },
            }
          : {}),
      });
      tonemapPass.setPipeline(pipelines.tonemap);
      tonemapPass.setBindGroup(0, uniformBindGroup, [SLOT_TONEMAP * strideBytes]);
      tonemapPass.setBindGroup(1, targets.tonemapBindGroup);
      tonemapPass.draw(3);
      tonemapPass.end();
    },

    async reload(source: string) {
      const next = await buildPipelines(source);
      if (disposed) return;
      pipelines = next;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      destroyMipChain(primaryMips);
      primaryMips = null;
      primaryViews = null;
      destroyMipChain(offscreenMips);
      offscreenMips = null;
      uniformBuffer.destroy();
      histogramBuffer.destroy();
      exposureBuffer.destroy();
    },
  };
}
