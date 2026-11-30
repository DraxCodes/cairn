/**
 * Dedicated HDR volumetric target, temporal reprojection (TAA), and depth-aware bilateral
 * upsample pass.
 *
 * Volumetric nebula raymarchers + layered filament splats render premultiplied
 * `(emission.rgb, transmittance.a)` at native 1:1 resolution up to 2560x1440 (and 0.55 adaptive
 * scale above), then resolve against a neighborhood-clamped reprojected history buffer so
 * 64-96 samples/frame converge smoothly to 400+ effective samples with minimal orbit ghosting.
 */

import volumetricPassSource from './volumetric-pass.wgsl?raw';
import volumetricTemporalSource from './volumetric-temporal.wgsl?raw';
import type { CameraBasis, Vec3 } from '../render/camera';

export const VOL_UPSAMPLE_PARAMS_FLOATS = 8;
export const VOL_UPSAMPLE_PARAMS_BYTES = VOL_UPSAMPLE_PARAMS_FLOATS * 4;
export const VOL_TEMPORAL_PARAMS_FLOATS = 32; // mat4 (16) + 4 * vec4f (16)
export const VOL_TEMPORAL_PARAMS_BYTES = VOL_TEMPORAL_PARAMS_FLOATS * 4;

export interface HalfResDimensions {
  readonly width: number;
  readonly height: number;
}

export type VolumetricResolutionMode = 'half' | 'adaptive';

export interface VolTemporalResolveInput {
  readonly fullWidth: number;
  readonly fullHeight: number;
  readonly prevViewProj: Float32Array;
  readonly currBasis: CameraBasis;
  readonly tanHalfFovY: number;
  readonly aspect: number;
  readonly blendAlpha: number;
  readonly reprojDeltaUnits: Vec3;
  readonly resetHistory: boolean;
}

export function computeHalfResSize(fullWidth: number, fullHeight: number): HalfResDimensions {
  return {
    width: Math.max(1, Math.ceil(Math.max(1, fullWidth) / 2)),
    height: Math.max(1, Math.ceil(Math.max(1, fullHeight) / 2)),
  };
}

export function computeVolumetricTargetSize(
  fullWidth: number,
  fullHeight: number,
): HalfResDimensions {
  const safeW = Math.max(1, Math.round(fullWidth));
  const safeH = Math.max(1, Math.round(fullHeight));
  if (safeW <= 1280 && safeH <= 800) {
    return { width: safeW, height: safeH };
  }
  const scale = safeW <= 1920 && safeH <= 1200 ? 0.78 : safeW <= 2560 && safeH <= 1440 ? 0.64 : 0.52;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

export function packVolUpsampleParams(
  dest: Float32Array,
  fullWidth: number,
  fullHeight: number,
  nearPlane: number,
  volWidth?: number,
  volHeight?: number,
): void {
  const safeW = Math.max(1, fullWidth);
  const safeH = Math.max(1, fullHeight);
  const half = computeHalfResSize(safeW, safeH);
  dest[0] = safeW;
  dest[1] = safeH;
  dest[2] = 1 / safeW;
  dest[3] = 1 / safeH;
  dest[4] = Math.max(1, volWidth ?? half.width);
  dest[5] = Math.max(1, volHeight ?? half.height);
  dest[6] = Math.max(1e-7, nearPlane);
  dest[7] = 1.0;
}

export interface VolumetricPassManager {
  ensureHalfTarget(fullWidth: number, fullHeight: number): {
    view: GPUTextureView;
    width: number;
    height: number;
  };
  ensureAdaptiveTarget(fullWidth: number, fullHeight: number): {
    view: GPUTextureView;
    width: number;
    height: number;
  };
  beginHalfResPass(
    encoder: GPUCommandEncoder,
    fullWidth: number,
    fullHeight: number,
  ): { pass: GPURenderPassEncoder; halfWidth: number; halfHeight: number };
  beginAdaptivePass(
    encoder: GPUCommandEncoder,
    fullWidth: number,
    fullHeight: number,
  ): { pass: GPURenderPassEncoder; volWidth: number; volHeight: number };
  encodeTemporalResolve(encoder: GPUCommandEncoder, input: VolTemporalResolveInput): void;
  resetTemporalHistory(): void;
  encodeBilateralUpsample(
    encoder: GPUCommandEncoder,
    sceneHdrView: GPUTextureView,
    fullDepthView: GPUTextureView,
    fullWidth: number,
    fullHeight: number,
    nearPlane: number,
    mode?: VolumetricResolutionMode,
  ): void;
  reload(source: string): Promise<void>;
  dispose(): void;
}

async function compileVolModule(
  device: GPUDevice,
  label: string,
  source: string,
): Promise<GPUShaderModule> {
  device.pushErrorScope('validation');
  const module = device.createShaderModule({ label, code: source });
  const err = await device.popErrorScope();
  if (err) throw new Error(`WGSL compilation failed (${label}):\n${err.message}`);

  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    throw new Error(
      `WGSL compilation failed (${label}):\n${errors
        .map((m) => `line ${m.lineNum}:${m.linePos} — ${m.message}`)
        .join('\n')}`,
    );
  }
  return module;
}

interface TargetSlot {
  tex: GPUTexture | null;
  view: GPUTextureView | null;
  width: number;
  height: number;
  bindGroup: GPUBindGroup | null;
  depthView: GPUTextureView | null;
}

interface HistorySlot {
  tex: GPUTexture | null;
  view: GPUTextureView | null;
  resolveBindGroup: GPUBindGroup | null;
  resolveSourceView: GPUTextureView | null;
  upsampleBindGroup: GPUBindGroup | null;
  upsampleDepthView: GPUTextureView | null;
}

export async function createVolumetricPassManager(
  device: GPUDevice,
  hdrFormat: GPUTextureFormat,
): Promise<VolumetricPassManager> {
  const uniformStaging = new Float32Array(VOL_UPSAMPLE_PARAMS_FLOATS);
  const uniformBuffer = device.createBuffer({
    label: 'volumetric upsample params',
    size: VOL_UPSAMPLE_PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const temporalStaging = new Float32Array(VOL_TEMPORAL_PARAMS_FLOATS);
  const temporalBuffer = device.createBuffer({
    label: 'volumetric temporal params',
    size: VOL_TEMPORAL_PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const bindGroupLayout = device.createBindGroupLayout({
    label: 'volumetric upsample layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const pipelineLayout = device.createPipelineLayout({
    label: 'volumetric upsample pipeline layout',
    bindGroupLayouts: [bindGroupLayout],
  });

  const temporalLayout = device.createBindGroupLayout({
    label: 'volumetric temporal layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const temporalPipelineLayout = device.createPipelineLayout({
    label: 'volumetric temporal pipeline layout',
    bindGroupLayouts: [temporalLayout],
  });
  const temporalSampler = device.createSampler({
    label: 'volumetric temporal sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  async function buildUpsamplePipeline(module: GPUShaderModule): Promise<GPURenderPipeline> {
    device.pushErrorScope('validation');
    const pipeline = await device.createRenderPipelineAsync({
      label: 'volumetric bilateral upsample',
      layout: pipelineLayout,
      vertex: { module, entryPoint: 'vs_bilateral_upsample' },
      fragment: {
        module,
        entryPoint: 'fs_bilateral_upsample',
        targets: [
          {
            format: hdrFormat,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    const err = await device.popErrorScope();
    if (err) throw new Error(`Volumetric upsample pipeline failed:\n${err.message}`);
    return pipeline;
  }

  async function buildTemporalPipeline(module: GPUShaderModule): Promise<GPURenderPipeline> {
    device.pushErrorScope('validation');
    const pipeline = await device.createRenderPipelineAsync({
      label: 'volumetric temporal resolve',
      layout: temporalPipelineLayout,
      vertex: { module, entryPoint: 'vs_vol_temporal' },
      fragment: {
        module,
        entryPoint: 'fs_vol_temporal_resolve',
        targets: [{ format: hdrFormat }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    const err = await device.popErrorScope();
    if (err) throw new Error(`Volumetric temporal pipeline failed:\n${err.message}`);
    return pipeline;
  }

  let upsamplePipeline = await buildUpsamplePipeline(
    await compileVolModule(device, 'volumetric-pass', volumetricPassSource),
  );
  const temporalPipeline = await buildTemporalPipeline(
    await compileVolModule(device, 'volumetric-temporal', volumetricTemporalSource),
  );

  const halfSlot: TargetSlot = {
    tex: null,
    view: null,
    width: 0,
    height: 0,
    bindGroup: null,
    depthView: null,
  };
  const adaptiveSlot: TargetSlot = {
    tex: null,
    view: null,
    width: 0,
    height: 0,
    bindGroup: null,
    depthView: null,
  };
  const historySlots: [HistorySlot, HistorySlot] = [
    { tex: null, view: null, resolveBindGroup: null, resolveSourceView: null, upsampleBindGroup: null, upsampleDepthView: null },
    { tex: null, view: null, resolveBindGroup: null, resolveSourceView: null, upsampleBindGroup: null, upsampleDepthView: null },
  ];
  let historyWidth = 0;
  let historyHeight = 0;
  let historyReadIdx = 0;
  let historyValid = false;
  let adaptiveTemporalActive = false;
  let disposed = false;

  function ensureSlotTarget(
    slot: TargetSlot,
    label: string,
    width: number,
    height: number,
  ): { view: GPUTextureView; width: number; height: number } {
    if (!slot.tex || !slot.view || slot.width !== width || slot.height !== height) {
      slot.tex?.destroy();
      slot.tex = device.createTexture({
        label,
        size: [width, height],
        format: hdrFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      slot.view = slot.tex.createView();
      slot.width = width;
      slot.height = height;
      slot.bindGroup = null;
      slot.depthView = null;
    }
    return { view: slot.view, width, height };
  }

  function ensureHistoryTargets(width: number, height: number): void {
    if (
      historySlots[0].tex &&
      historySlots[1].tex &&
      historyWidth === width &&
      historyHeight === height
    ) {
      return;
    }
    for (let i = 0; i < 2; i += 1) {
      const slot = historySlots[i]!;
      slot.tex?.destroy();
      slot.tex = device.createTexture({
        label: `volumetric temporal history ${i}`,
        size: [width, height],
        format: hdrFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      slot.view = slot.tex.createView();
      slot.resolveBindGroup = null;
      slot.resolveSourceView = null;
      slot.upsampleBindGroup = null;
      slot.upsampleDepthView = null;
    }
    historyWidth = width;
    historyHeight = height;
    historyReadIdx = 0;
    historyValid = false;
  }

  function ensureHalfTarget(fullWidth: number, fullHeight: number): {
    view: GPUTextureView;
    width: number;
    height: number;
  } {
    const { width, height } = computeHalfResSize(fullWidth, fullHeight);
    return ensureSlotTarget(halfSlot, 'half-res volumetric hdr', width, height);
  }

  function ensureAdaptiveTarget(fullWidth: number, fullHeight: number): {
    view: GPUTextureView;
    width: number;
    height: number;
  } {
    const { width, height } = computeVolumetricTargetSize(fullWidth, fullHeight);
    return ensureSlotTarget(adaptiveSlot, 'adaptive volumetric hdr', width, height);
  }

  return {
    ensureHalfTarget,
    ensureAdaptiveTarget,

    beginHalfResPass(encoder, fullWidth, fullHeight) {
      const target = ensureHalfTarget(fullWidth, fullHeight);
      const pass = encoder.beginRenderPass({
        label: 'c1 half-res volumetric pass',
        colorAttachments: [
          {
            view: target.view,
            // Premultiplied radiative transfer: emission = 0, transmittance = 1.
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      return { pass, halfWidth: target.width, halfHeight: target.height };
    },

    beginAdaptivePass(encoder, fullWidth, fullHeight) {
      adaptiveTemporalActive = false;
      const target = ensureAdaptiveTarget(fullWidth, fullHeight);
      const pass = encoder.beginRenderPass({
        label: 'adaptive volumetric pass',
        colorAttachments: [
          {
            view: target.view,
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      return { pass, volWidth: target.width, volHeight: target.height };
    },

    encodeTemporalResolve(encoder, input) {
      const target = ensureAdaptiveTarget(input.fullWidth, input.fullHeight);
      ensureHistoryTargets(target.width, target.height);

      const writeIdx = 1 - historyReadIdx;
      const readSlot = historySlots[historyReadIdx]!;
      const writeSlot = historySlots[writeIdx]!;
      const reset = input.resetHistory || !historyValid;

      temporalStaging.set(input.prevViewProj, 0);
      temporalStaging[16] = input.currBasis.right.x;
      temporalStaging[17] = input.currBasis.right.y;
      temporalStaging[18] = input.currBasis.right.z;
      temporalStaging[19] = input.tanHalfFovY;
      temporalStaging[20] = input.currBasis.up.x;
      temporalStaging[21] = input.currBasis.up.y;
      temporalStaging[22] = input.currBasis.up.z;
      temporalStaging[23] = input.aspect;
      temporalStaging[24] = input.currBasis.forward.x;
      temporalStaging[25] = input.currBasis.forward.y;
      temporalStaging[26] = input.currBasis.forward.z;
      temporalStaging[27] = input.blendAlpha;
      temporalStaging[28] = input.reprojDeltaUnits.x;
      temporalStaging[29] = input.reprojDeltaUnits.y;
      temporalStaging[30] = input.reprojDeltaUnits.z;
      temporalStaging[31] = reset ? 1 : 0;
      device.queue.writeBuffer(temporalBuffer, 0, temporalStaging);

      if (!writeSlot.resolveBindGroup || writeSlot.resolveSourceView !== target.view) {
        writeSlot.resolveBindGroup = device.createBindGroup({
          label: `volumetric temporal bind ${writeIdx}`,
          layout: temporalLayout,
          entries: [
            { binding: 0, resource: target.view },
            { binding: 1, resource: readSlot.view! },
            { binding: 2, resource: temporalSampler },
            { binding: 3, resource: { buffer: temporalBuffer } },
          ],
        });
        writeSlot.resolveSourceView = target.view;
      }

      const pass = encoder.beginRenderPass({
        label: 'volumetric temporal resolve pass',
        colorAttachments: [
          {
            view: writeSlot.view!,
            loadOp: 'clear',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(temporalPipeline);
      pass.setBindGroup(0, writeSlot.resolveBindGroup);
      pass.draw(3);
      pass.end();

      historyReadIdx = writeIdx;
      historyValid = true;
      adaptiveTemporalActive = true;
    },

    resetTemporalHistory() {
      historyValid = false;
      adaptiveTemporalActive = false;
    },

    encodeBilateralUpsample(
      encoder,
      sceneHdrView,
      fullDepthView,
      fullWidth,
      fullHeight,
      nearPlane,
      mode = 'half',
    ) {
      const target =
        mode === 'adaptive'
          ? ensureAdaptiveTarget(fullWidth, fullHeight)
          : ensureHalfTarget(fullWidth, fullHeight);
      packVolUpsampleParams(
        uniformStaging,
        fullWidth,
        fullHeight,
        nearPlane,
        target.width,
        target.height,
      );
      device.queue.writeBuffer(uniformBuffer, 0, uniformStaging);

      let upsampleBg: GPUBindGroup;
      if (mode === 'adaptive' && adaptiveTemporalActive && historyValid) {
        const activeHistory = historySlots[historyReadIdx]!;
        if (!activeHistory.upsampleBindGroup || activeHistory.upsampleDepthView !== fullDepthView) {
          activeHistory.upsampleBindGroup = device.createBindGroup({
            label: `volumetric upsample temporal bind ${historyReadIdx}`,
            layout: bindGroupLayout,
            entries: [
              { binding: 0, resource: activeHistory.view! },
              { binding: 1, resource: fullDepthView },
              { binding: 2, resource: { buffer: uniformBuffer } },
            ],
          });
          activeHistory.upsampleDepthView = fullDepthView;
        }
        upsampleBg = activeHistory.upsampleBindGroup;
      } else {
        const slot = mode === 'adaptive' ? adaptiveSlot : halfSlot;
        if (!slot.bindGroup || slot.depthView !== fullDepthView) {
          slot.bindGroup = device.createBindGroup({
            label: `volumetric upsample bind group (${mode})`,
            layout: bindGroupLayout,
            entries: [
              { binding: 0, resource: target.view },
              { binding: 1, resource: fullDepthView },
              { binding: 2, resource: { buffer: uniformBuffer } },
            ],
          });
          slot.depthView = fullDepthView;
        }
        upsampleBg = slot.bindGroup;
      }

      const pass = encoder.beginRenderPass({
        label: `c1 bilateral upsample pass (${mode})`,
        colorAttachments: [
          {
            view: sceneHdrView,
            loadOp: 'load',
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(upsamplePipeline);
      pass.setBindGroup(0, upsampleBg);
      pass.draw(3);
      pass.end();
    },

    async reload(source: string): Promise<void> {
      const mod = await compileVolModule(device, 'volumetric-pass', source);
      const next = await buildUpsamplePipeline(mod);
      if (disposed) return;
      upsamplePipeline = next;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      halfSlot.tex?.destroy();
      adaptiveSlot.tex?.destroy();
      historySlots[0].tex?.destroy();
      historySlots[1].tex?.destroy();
      uniformBuffer.destroy();
      temporalBuffer.destroy();
    },
  };
}
