/**
 * Phase C1: Dedicated half-resolution HDR volumetric target and depth-aware bilateral upsample pass.
 *
 * Volumetric raymarchers render premultiplied `(emission.rgb, transmittance.a)` at `(ceil(w/2), ceil(h/2))`
 * into an `rgba16float` target cleared to `(0, 0, 0, 1)`, then composite over `sceneHdrView` via
 * `Emission + Transmittance * Scene` weighted against the full-res reverse-Z depth buffer.
 */

import volumetricPassSource from './volumetric-pass.wgsl?raw';

export const VOL_UPSAMPLE_PARAMS_FLOATS = 8;
export const VOL_UPSAMPLE_PARAMS_BYTES = VOL_UPSAMPLE_PARAMS_FLOATS * 4;

export interface HalfResDimensions {
  readonly width: number;
  readonly height: number;
}

export function computeHalfResSize(fullWidth: number, fullHeight: number): HalfResDimensions {
  return {
    width: Math.max(1, Math.ceil(Math.max(1, fullWidth) / 2)),
    height: Math.max(1, Math.ceil(Math.max(1, fullHeight) / 2)),
  };
}

export function packVolUpsampleParams(
  dest: Float32Array,
  fullWidth: number,
  fullHeight: number,
  nearPlane: number,
): void {
  const safeW = Math.max(1, fullWidth);
  const safeH = Math.max(1, fullHeight);
  const half = computeHalfResSize(safeW, safeH);
  dest[0] = safeW;
  dest[1] = safeH;
  dest[2] = 1 / safeW;
  dest[3] = 1 / safeH;
  dest[4] = half.width;
  dest[5] = half.height;
  dest[6] = Math.max(1e-7, nearPlane);
  dest[7] = 1.0;
}

export interface VolumetricPassManager {
  ensureHalfTarget(fullWidth: number, fullHeight: number): {
    view: GPUTextureView;
    width: number;
    height: number;
  };
  beginHalfResPass(
    encoder: GPUCommandEncoder,
    fullWidth: number,
    fullHeight: number,
  ): { pass: GPURenderPassEncoder; halfWidth: number; halfHeight: number };
  encodeBilateralUpsample(
    encoder: GPUCommandEncoder,
    sceneHdrView: GPUTextureView,
    fullDepthView: GPUTextureView,
    fullWidth: number,
    fullHeight: number,
    nearPlane: number,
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

  let volTex: GPUTexture | null = null;
  let volView: GPUTextureView | null = null;
  let cachedHalfW = 0;
  let cachedHalfH = 0;
  let cachedBindGroup: GPUBindGroup | null = null;
  let cachedDepthView: GPUTextureView | null = null;
  let disposed = false;

  function ensureHalfTarget(fullWidth: number, fullHeight: number): {
    view: GPUTextureView;
    width: number;
    height: number;
  } {
    const { width, height } = computeHalfResSize(fullWidth, fullHeight);
    if (!volTex || !volView || cachedHalfW !== width || cachedHalfH !== height) {
      volTex?.destroy();
      volTex = device.createTexture({
        label: 'half-res volumetric hdr',
        size: [width, height],
        format: hdrFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      volView = volTex.createView();
      cachedHalfW = width;
      cachedHalfH = height;
      cachedBindGroup = null;
      cachedDepthView = null;
    }
    return { view: volView, width, height };
  }

  return {
    ensureHalfTarget,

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

    encodeBilateralUpsample(
      encoder,
      sceneHdrView,
      fullDepthView,
      fullWidth,
      fullHeight,
      nearPlane,
    ) {
      const target = ensureHalfTarget(fullWidth, fullHeight);
      packVolUpsampleParams(uniformStaging, fullWidth, fullHeight, nearPlane);
      device.queue.writeBuffer(uniformBuffer, 0, uniformStaging);

      if (!cachedBindGroup || cachedDepthView !== fullDepthView) {
        cachedBindGroup = device.createBindGroup({
          label: 'volumetric upsample bind group',
          layout: bindGroupLayout,
          entries: [
            { binding: 0, resource: target.view },
            { binding: 1, resource: fullDepthView },
            { binding: 2, resource: { buffer: uniformBuffer } },
          ],
        });
        cachedDepthView = fullDepthView;
      }

      const pass = encoder.beginRenderPass({
        label: 'c1 bilateral upsample pass',
        colorAttachments: [
          {
            view: sceneHdrView,
            loadOp: 'load',
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(upsamplePipeline);
      pass.setBindGroup(0, cachedBindGroup);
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
      volTex?.destroy();
      uniformBuffer.destroy();
    },
  };
}
