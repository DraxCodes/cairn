/**
 * Dust-occluded 3D embedded nebula star nursery renderer.
 *
 * Renders the focal nebula's `ambientStars` (from `generateNebulaInterior`) in `stage0 pass post-vol`
 * with additive HDR blending and depth-test (`greater`, no depth write), attenuated and reddened
 * per-star on the GPU by marching optical depth through the active 3D nebula dust density texture.
 */

import starsShaderSource from './nebula-stars.wgsl?raw';
import {
  getOrCreateBindGroupLayout,
  getOrCreateCachedPipeline,
  getOrCreatePipelineLayout,
  shaderCacheKey,
} from './pipeline-cache';
import type { CameraBasis } from '../render/camera';
import type { Vec3 } from '../universe/disc';
import type { NebulaAmbientStar } from '../universe/v2/nebula-interior';

const MAX_NEBULA_STARS = 1024;
const STAR_INSTANCE_FLOATS = 8;
const STAR_UNIFORM_FLOATS = 36;
const STAR_UNIFORM_BYTES = STAR_UNIFORM_FLOATS * 4;

export interface NebulaStarDrawInput {
  readonly cacheKey: string;
  readonly ambientStars: readonly NebulaAmbientStar[];
  readonly viewProj: Float32Array;
  readonly cameraPosRelNebulaM: Vec3;
  readonly radiusM: number;
  readonly basis: CameraBasis;
  readonly subkind: number;
  readonly opacity: number;
  readonly volBoxActive: readonly [number, number, number, number];
  readonly volumeBindGroup: GPUBindGroup;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export interface NebulaStarRenderer {
  encode(pass: GPURenderPassEncoder, input: NebulaStarDrawInput): number;
  reload(source: string): Promise<void>;
  dispose(): void;
}

export async function createNebulaStarRenderer(
  device: GPUDevice,
  hdrFormat: GPUTextureFormat,
  volumeBindGroupLayout: GPUBindGroupLayout,
): Promise<NebulaStarRenderer> {
  const uniformStaging = new Float32Array(STAR_UNIFORM_FLOATS);
  const uniformBuffer = device.createBuffer({
    label: 'nebula stars uniform',
    size: STAR_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const instanceStaging = new Float32Array(MAX_NEBULA_STARS * STAR_INSTANCE_FLOATS);
  const instanceBuffer = device.createBuffer({
    label: 'nebula stars instances',
    size: MAX_NEBULA_STARS * STAR_INSTANCE_FLOATS * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  const uniformLayout = getOrCreateBindGroupLayout(device, 'nebula-stars-uniform-v1', () =>
    device.createBindGroupLayout({
      label: 'nebula stars uniform layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    }),
  );

  const pipelineLayout = getOrCreatePipelineLayout(device, 'nebula-stars-pipeline-layout-v1', () =>
    device.createPipelineLayout({
      label: 'nebula stars pipeline layout',
      bindGroupLayouts: [uniformLayout, volumeBindGroupLayout],
    }),
  );

  const bindGroup = device.createBindGroup({
    label: 'nebula stars bind group',
    layout: uniformLayout,
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  async function buildPipeline(source: string): Promise<GPURenderPipeline> {
    const key = shaderCacheKey('nebula-stars', source, hdrFormat);
    return getOrCreateCachedPipeline(device, key, async () => {
      device.pushErrorScope('validation');
      const module = device.createShaderModule({ label: 'nebula stars wgsl', code: source });
      const pipe = await device.createRenderPipelineAsync({
        label: 'nebula dust-occluded stars',
        layout: pipelineLayout,
        vertex: {
          module,
          entryPoint: 'vs_nebula_star',
          buffers: [
            {
              arrayStride: STAR_INSTANCE_FLOATS * 4,
              stepMode: 'instance',
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'float32x3' },
                { shaderLocation: 2, offset: 24, format: 'float32x2' },
              ],
            },
          ],
        },
        fragment: {
          module,
          entryPoint: 'fs_nebula_star',
          targets: [
            {
              format: hdrFormat,
              blend: {
                color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
                alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
              },
            },
          ],
        },
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'greater',
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      });
      const err = await device.popErrorScope();
      if (err) throw new Error(`Nebula stars pipeline failed:\n${err.message}`);
      return pipe;
    });
  }

  let pipeline = await buildPipeline(starsShaderSource);
  let lastCacheKey = '';
  let lastRadiusM = 0;
  let lastStarCount = 0;
  let disposed = false;

  return {
    encode(pass, input) {
      const count = Math.min(MAX_NEBULA_STARS, input.ambientStars.length);
      if (count <= 0 || input.opacity <= 0.01) return 0;

      const invR = 1 / Math.max(input.radiusM, 1);
      if (
        input.cacheKey !== lastCacheKey ||
        input.radiusM !== lastRadiusM ||
        count !== lastStarCount
      ) {
        for (let i = 0; i < count; i += 1) {
          const s = input.ambientStars[i]!;
          const base = i * STAR_INSTANCE_FLOATS;
          instanceStaging[base] = s.offsetM.x * invR;
          instanceStaging[base + 1] = s.offsetM.y * invR;
          instanceStaging[base + 2] = s.offsetM.z * invR;
          instanceStaging[base + 3] = s.color[0];
          instanceStaging[base + 4] = s.color[1];
          instanceStaging[base + 5] = s.color[2];
          instanceStaging[base + 6] = s.brightness;
          instanceStaging[base + 7] = s.size;
        }
        device.queue.writeBuffer(instanceBuffer, 0, instanceStaging, 0, count * STAR_INSTANCE_FLOATS);
        lastCacheKey = input.cacheKey;
        lastRadiusM = input.radiusM;
        lastStarCount = count;
      }

      uniformStaging.set(input.viewProj, 0);
      uniformStaging[16] = input.cameraPosRelNebulaM.x;
      uniformStaging[17] = input.cameraPosRelNebulaM.y;
      uniformStaging[18] = input.cameraPosRelNebulaM.z;
      uniformStaging[19] = input.radiusM;
      uniformStaging[20] = input.basis.right.x;
      uniformStaging[21] = input.basis.right.y;
      uniformStaging[22] = input.basis.right.z;
      uniformStaging[23] = input.subkind;
      uniformStaging[24] = input.basis.up.x;
      uniformStaging[25] = input.basis.up.y;
      uniformStaging[26] = input.basis.up.z;
      uniformStaging[27] = input.opacity;
      uniformStaging[28] = input.volBoxActive[0];
      uniformStaging[29] = input.volBoxActive[1];
      uniformStaging[30] = input.volBoxActive[2];
      uniformStaging[31] = input.volBoxActive[3];
      const h = Math.max(1, input.viewportHeight);
      const w = Math.max(1, input.viewportWidth);
      uniformStaging[32] = 1 / h;
      uniformStaging[33] = h / w;
      uniformStaging[34] = 0;
      uniformStaging[35] = 0;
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
