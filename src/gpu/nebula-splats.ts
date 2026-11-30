/**
 * 3D volumetric filament & billowing wisp splat renderer.
 *
 * Uses a GPU-compute generated 2048x2048 4x4 procedural filament atlas (`nebula-splat-atlas.wgsl`)
 * and renders instanced back-to-front depth-sorted 3D splats inside `volPass` using exact
 * radiative-transfer premultiplied blending, optically occluded by the active 3D nebula density.
 */

import atlasComputeSource from './nebula-splat-atlas.wgsl?raw';
import splatsShaderSource from './nebula-splats.wgsl?raw';
import { CVOL_SPLAT_FLOATS } from './nebula-volume-format';
import {
  getOrCreateBindGroupLayout,
  getOrCreateCachedPipeline,
  getOrCreatePipelineLayout,
  shaderCacheKey,
} from './pipeline-cache';
import type { CameraBasis } from '../render/camera';
import type { Vec3 } from '../universe/disc';

export const SPLAT_ATLAS_SIZE = 2048;
export const MAX_NEBULA_SPLATS = 2048;
const SPLAT_UNIFORM_FLOATS = 32;
const SPLAT_UNIFORM_BYTES = SPLAT_UNIFORM_FLOATS * 4;

interface SplatAtlasEntry {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
}

const atlasCache = new WeakMap<GPUDevice, Promise<SplatAtlasEntry>>();

async function getOrCreateSplatAtlas(device: GPUDevice): Promise<SplatAtlasEntry> {
  const cached = atlasCache.get(device);
  if (cached) return cached;

  const pending = (async () => {
    if (
      typeof device.createComputePipelineAsync !== 'function' ||
      typeof device.createShaderModule !== 'function'
    ) {
      const tex = device.createTexture({
        label: 'nebula splat atlas fallback',
        size: [1, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      return { texture: tex, view: tex.createView() };
    }

    const tex = device.createTexture({
      label: 'nebula splat atlas 2048x2048',
      size: [SPLAT_ATLAS_SIZE, SPLAT_ATLAS_SIZE],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const module = device.createShaderModule({
      label: 'nebula splat atlas compute',
      code: atlasComputeSource,
    });
    const pipeline = await device.createComputePipelineAsync({
      label: 'nebula splat atlas gen',
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const bg = device.createBindGroup({
      label: 'nebula splat atlas compute bind',
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: tex.createView() }],
    });
    const encoder = device.createCommandEncoder({ label: 'nebula splat atlas encode' });
    const pass = encoder.beginComputePass({ label: 'nebula splat atlas pass' });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(SPLAT_ATLAS_SIZE / 8, SPLAT_ATLAS_SIZE / 8);
    pass.end();
    device.queue.submit([encoder.finish()]);
    return { texture: tex, view: tex.createView() };
  })();

  atlasCache.set(device, pending);
  return pending;
}

function bakedBasis(subkind: number): {
  readonly fx: Vec3;
  readonly fy: Vec3;
  readonly fz: Vec3;
} {
  const yaw = subkind === 7 ? 0.14 : 0.42;
  const pitch = subkind === 7 ? -0.08 : -0.26;
  const fzx = Math.sin(yaw) * Math.cos(pitch);
  const fzy = -Math.sin(pitch);
  const fzz = Math.cos(yaw) * Math.cos(pitch);
  const fzLen = Math.hypot(fzx, fzy, fzz) || 1;
  const fz = { x: fzx / fzLen, y: fzy / fzLen, z: fzz / fzLen };
  // cross([0, 1, 0], fz) = [fz.z, 0, -fz.x]
  const fxLen = Math.hypot(fz.z, fz.x) || 1;
  const fx = { x: fz.z / fxLen, y: 0, z: -fz.x / fxLen };
  const fy = {
    x: fz.y * fx.z - fz.z * fx.y,
    y: fz.z * fx.x - fz.x * fx.z,
    z: fz.x * fx.y - fz.y * fx.x,
  };
  return { fx, fy, fz };
}

/**
 * Pure depth-sort helper returning splat indices ordered back-to-front along `forwardBaked`.
 */
export function sortSplatIndicesBackToFront(
  splatData: Float32Array,
  count: number,
  forwardBaked: Vec3,
): Int32Array {
  const n = Math.min(count, Math.floor(splatData.length / CVOL_SPLAT_FLOATS));
  const indices = new Int32Array(n);
  const depths = new Float32Array(n);
  const fx = forwardBaked.x;
  const fy = forwardBaked.y;
  const fz = forwardBaked.z;
  for (let i = 0; i < n; i += 1) {
    indices[i] = i;
    const base = i * CVOL_SPLAT_FLOATS;
    depths[i] = splatData[base]! * fx + splatData[base + 1]! * fy + splatData[base + 2]! * fz;
  }
  indices.sort((a, b) => depths[b]! - depths[a]!);
  return indices;
}

export interface NebulaSplatDrawInput {
  readonly splatData: Float32Array;
  readonly viewProj: Float32Array;
  readonly cameraPosM: Vec3;
  readonly radiusM: number;
  readonly basis: CameraBasis;
  readonly subkind: number;
  readonly opacity: number;
  readonly volBoxGain: readonly [number, number, number, number];
  readonly volumeBindGroup: GPUBindGroup;
}

export interface NebulaSplatRenderer {
  encode(pass: GPURenderPassEncoder, input: NebulaSplatDrawInput): number;
  reload(source: string): Promise<void>;
  dispose(): void;
}

export async function createNebulaSplatRenderer(
  device: GPUDevice,
  hdrFormat: GPUTextureFormat,
  volumeBindGroupLayout: GPUBindGroupLayout,
): Promise<NebulaSplatRenderer> {
  const atlas = await getOrCreateSplatAtlas(device);

  const uniformStaging = new Float32Array(SPLAT_UNIFORM_FLOATS);
  const uniformBuffer = device.createBuffer({
    label: 'nebula splats uniform',
    size: SPLAT_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const instanceStaging = new Float32Array(MAX_NEBULA_SPLATS * CVOL_SPLAT_FLOATS);
  const instanceBuffer = device.createBuffer({
    label: 'nebula splats instances',
    size: MAX_NEBULA_SPLATS * CVOL_SPLAT_FLOATS * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  const sampler = device.createSampler({
    label: 'nebula splat atlas sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  const mainLayout = getOrCreateBindGroupLayout(device, 'nebula-splats-main-v1', () =>
    device.createBindGroupLayout({
      label: 'nebula splats main layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    }),
  );

  const pipelineLayout = getOrCreatePipelineLayout(device, 'nebula-splats-pipeline-layout-v1', () =>
    device.createPipelineLayout({
      label: 'nebula splats pipeline layout',
      bindGroupLayouts: [mainLayout, volumeBindGroupLayout],
    }),
  );

  const bindGroup = device.createBindGroup({
    label: 'nebula splats bind group',
    layout: mainLayout,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: atlas.view },
      { binding: 2, resource: sampler },
    ],
  });

  async function buildPipeline(source: string): Promise<GPURenderPipeline> {
    const key = shaderCacheKey('nebula-splats', source, hdrFormat);
    return getOrCreateCachedPipeline(device, key, async () => {
      device.pushErrorScope('validation');
      const module = device.createShaderModule({ label: 'nebula splats wgsl', code: source });
      const pipe = await device.createRenderPipelineAsync({
        label: 'nebula volumetric splats',
        layout: pipelineLayout,
        vertex: {
          module,
          entryPoint: 'vs_nebula_splat',
          buffers: [
            {
              arrayStride: CVOL_SPLAT_FLOATS * 4,
              stepMode: 'instance',
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'float32x3' },
                { shaderLocation: 2, offset: 24, format: 'float32' },
                { shaderLocation: 3, offset: 28, format: 'float32x3' },
                { shaderLocation: 4, offset: 40, format: 'float32x2' },
              ],
            },
          ],
        },
        fragment: {
          module,
          entryPoint: 'fs_nebula_splat',
          targets: [
            {
              format: hdrFormat,
              blend: {
                color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
                alpha: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' },
              },
            },
          ],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      });
      const err = await device.popErrorScope();
      if (err) throw new Error(`Nebula splat pipeline failed:\n${err.message}`);
      return pipe;
    });
  }

  let pipeline = await buildPipeline(splatsShaderSource);
  let lastSourceRef: Float32Array | null = null;
  let lastForwardKey = '';
  let lastCount = 0;
  let disposed = false;

  return {
    encode(pass, input) {
      const count = Math.min(
        MAX_NEBULA_SPLATS,
        Math.floor(input.splatData.length / CVOL_SPLAT_FLOATS),
      );
      if (count <= 0 || input.opacity <= 0.005) return 0;

      const b = bakedBasis(input.subkind);
      const fwd = input.basis.forward;
      const forwardBaked: Vec3 = {
        x: fwd.x * b.fx.x + fwd.y * b.fx.y + fwd.z * b.fx.z,
        y: fwd.x * b.fy.x + fwd.y * b.fy.y + fwd.z * b.fy.z,
        z: fwd.x * b.fz.x + fwd.y * b.fz.y + fwd.z * b.fz.z,
      };
      const sortKey = `${Math.round(forwardBaked.x * 24)}|${Math.round(forwardBaked.y * 24)}|${Math.round(forwardBaked.z * 24)}`;
      if (input.splatData !== lastSourceRef || sortKey !== lastForwardKey || count !== lastCount) {
        const order = sortSplatIndicesBackToFront(input.splatData, count, forwardBaked);
        for (let i = 0; i < count; i += 1) {
          const srcBase = order[i]! * CVOL_SPLAT_FLOATS;
          const dstBase = i * CVOL_SPLAT_FLOATS;
          for (let k = 0; k < CVOL_SPLAT_FLOATS; k += 1) {
            instanceStaging[dstBase + k] = input.splatData[srcBase + k]!;
          }
        }
        device.queue.writeBuffer(instanceBuffer, 0, instanceStaging, 0, count * CVOL_SPLAT_FLOATS);
        lastSourceRef = input.splatData;
        lastForwardKey = sortKey;
        lastCount = count;
      }

      uniformStaging.set(input.viewProj, 0);
      uniformStaging[16] = input.cameraPosM.x;
      uniformStaging[17] = input.cameraPosM.y;
      uniformStaging[18] = input.cameraPosM.z;
      uniformStaging[19] = input.radiusM;
      uniformStaging[20] = input.basis.right.x;
      uniformStaging[21] = input.basis.right.y;
      uniformStaging[22] = input.basis.right.z;
      uniformStaging[23] = input.subkind;
      uniformStaging[24] = input.basis.up.x;
      uniformStaging[25] = input.basis.up.y;
      uniformStaging[26] = input.basis.up.z;
      uniformStaging[27] = input.opacity;
      uniformStaging[28] = input.volBoxGain[0];
      uniformStaging[29] = input.volBoxGain[1];
      uniformStaging[30] = input.volBoxGain[2];
      uniformStaging[31] = input.volBoxGain[3];
      device.queue.writeBuffer(uniformBuffer, 0, uniformStaging);

      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.setBindGroup(1, input.volumeBindGroup);
      pass.setVertexBuffer(0, instanceBuffer);
      pass.draw(6, count);
      return count;
    },

    async reload(source: string): Promise<void> {
      const next = await buildPipeline(source);
      if (!disposed) pipeline = next;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      uniformBuffer.destroy();
      instanceBuffer.destroy();
    },
  };
}
