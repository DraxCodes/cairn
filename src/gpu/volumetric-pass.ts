/**
 * Phase C1 + Anti-Stipple Adaptive Resolution: Dedicated HDR volumetric target and depth-aware
 * bilateral upsample pass.
 *
 * Volumetric nebula raymarchers render premultiplied `(emission.rgb, transmittance.a)` at native
 * 1:1 resolution up to 2560x1440 (and 0.65 adaptive scale above, e.g. 2496x1404 at 4K) to
 * eliminate diagonal half-res stippling, while star prominences continue to use half-res.
 */

import volumetricPassSource from './volumetric-pass.wgsl?raw';

export const VOL_UPSAMPLE_PARAMS_FLOATS = 8;
export const VOL_UPSAMPLE_PARAMS_BYTES = VOL_UPSAMPLE_PARAMS_FLOATS * 4;

export interface HalfResDimensions {
  readonly width: number;
  readonly height: number;
}

export type VolumetricResolutionMode = 'half' | 'adaptive';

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
  if (safeW <= 2560 && safeH <= 1440) {
    return { width: safeW, height: safeH };
  }
  return {
    width: Math.max(1, Math.round(safeW * 0.65)),
    height: Math.max(1, Math.round(safeH * 0.65)),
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

async function compileVolModule(device: GPUDevice, source: string): Promise<GPUShaderModule> {
  device.pushErrorScope('validation');
  const module = device.createShaderModule({ label: 'volumetric-pass', code: source });
  const err = await device.popErrorScope();
  if (err) throw new Error(`WGSL compilation failed (volumetric-pass):\n${err.message}`);

  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    throw new Error(
      `WGSL compilation failed (volumetric-pass):\n${errors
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

  let upsamplePipeline = await buildUpsamplePipeline(
    await compileVolModule(device, volumetricPassSource),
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

    encodeBilateralUpsample(
      encoder,
      sceneHdrView,
      fullDepthView,
      fullWidth,
      fullHeight,
      nearPlane,
      mode = 'half',
    ) {
      const slot = mode === 'adaptive' ? adaptiveSlot : halfSlot;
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
      pass.setBindGroup(0, slot.bindGroup);
      pass.draw(3);
      pass.end();
    },

    async reload(source: string): Promise<void> {
      const mod = await compileVolModule(device, source);
      const next = await buildUpsamplePipeline(mod);
      if (disposed) return;
      upsamplePipeline = next;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      halfSlot.tex?.destroy();
      adaptiveSlot.tex?.destroy();
      uniformBuffer.destroy();
    },
  };
}
