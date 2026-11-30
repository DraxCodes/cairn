/**
 * Device-scoped cached HDR impostor atlas for distant nebulae.
 *
 * Distant nebulae bake once at full high quality (`isPrimary = true`) into a 512x512x16
 * `rgba16float` 2D texture array and composite in 1 texture tap inside the volumetric pass.
 * Card tangent bases depend strictly on the camera-to-nebula direction vector (never camera
 * yaw/pitch), so rotating or panning the camera in place never invalidates cards or triggers
 * quality cliffs.
 */

import impostorSource from './nebula-impostor.wgsl?raw';
import {
  getOrCreateBindGroupLayout,
  getOrCreateCachedPipeline,
  getOrCreatePipelineLayout,
  shaderCacheKey,
} from './pipeline-cache';
import { multiply, viewFromBasis, type CameraBasis, type Vec3 } from '../render/camera';
import {
  PHENOMENON_BYTES,
  PHENOMENON_FLOATS,
  writePhenomenonUniform,
  type NebulaVolumeHeroUniforms,
  type V2PhenomenonDescriptor,
} from '../render/v2-phenomenon-scene';
import type { Camera } from '../state/url-state';

export const IMPOSTOR_FADE_START_R = 3.8;
export const IMPOSTOR_FADE_END_R = 5.2;
export const IMPOSTOR_ATLAS_SLOTS = 16;
export const IMPOSTOR_TEX_SIZE = 512;
export const MAX_IMPOSTOR_BAKES_PER_FRAME = 2;
export const IMPOSTOR_ANGULAR_THRESHOLD_RAD = 0.044;
export const IMPOSTOR_DIST_LOG_THRESHOLD = 0.14;

const IMPOSTOR_DRAW_FLOATS = 28; // mat4 (16) + 3 * vec4f (12)
const IMPOSTOR_DRAW_BYTES = IMPOSTOR_DRAW_FLOATS * 4;
const BAKE_NEAR_UNITS = 0.002;

export function computeImpostorRange(rBound: number = 3.0): {
  readonly startR: number;
  readonly endR: number;
} {
  const startR = Math.max(IMPOSTOR_FADE_START_R, rBound * 1.22);
  const endR = startR + (IMPOSTOR_FADE_END_R - IMPOSTOR_FADE_START_R);
  return { startR, endR };
}

export function computeImpostorBlend(distR: number, rBound: number = 3.0): number {
  const { startR, endR } = computeImpostorRange(rBound);
  const t = Math.max(0, Math.min(1, (distR - startR) / Math.max(1e-4, endR - startR)));
  return t * t * (3 - 2 * t);
}

export function computeImpostorBoundR(
  hasBaked: boolean,
  volBoxExtent?: readonly [number, number, number],
): number {
  if (!hasBaked || !volBoxExtent) return 3.25;
  const len = Math.hypot(volBoxExtent[0], volBoxExtent[1], volBoxExtent[2]);
  return Math.max(3.25, len * 1.78);
}

export function computeImpostorHalfSpan(distR: number, rBound: number): number {
  const sinA = Math.min(rBound / Math.max(distR, 1e-4), 0.94);
  return (rBound * 1.06) / Math.sqrt(Math.max(1 - sinA * sinA, 0.1));
}

export function cardBasisFromDir(dir: Vec3): CameraBasis {
  const len = Math.hypot(dir.x, dir.y, dir.z) || 1;
  const fx = dir.x / len;
  const fy = dir.y / len;
  const fz = dir.z / len;
  const forward: Vec3 = { x: fx, y: fy, z: fz };

  // Matches `cameraBasis`: right = normalize(forward × upRef), up = right × forward.
  const upRef: Vec3 = Math.abs(fy) > 0.98 ? { x: 0, y: 0, z: 1 } : { x: 0, y: 1, z: 0 };
  const rx = fy * upRef.z - fz * upRef.y;
  const ry = fz * upRef.x - fx * upRef.z;
  const rz = fx * upRef.y - fy * upRef.x;
  const rLen = Math.hypot(rx, ry, rz) || 1;
  const right: Vec3 = { x: rx / rLen, y: ry / rLen, z: rz / rLen };

  const ux = right.y * fz - right.z * fy;
  const uy = right.z * fx - right.x * fz;
  const uz = right.x * fy - right.y * fx;
  const uLen = Math.hypot(ux, uy, uz) || 1;
  const up: Vec3 = { x: ux / uLen, y: uy / uLen, z: uz / uLen };

  return { right, up, forward };
}

export function buildImpostorBakeViewProj(
  dir: Vec3,
  distR: number,
  halfSpan: number,
  near: number = BAKE_NEAR_UNITS,
): { readonly basis: CameraBasis; readonly viewProj: Float32Array } {
  const basis = cardBasisFromDir(dir);
  const f = distR / Math.max(halfSpan, 1e-4);
  const proj = new Float32Array(16);
  proj[0] = f;
  proj[5] = f;
  proj[10] = 0;
  proj[11] = -1;
  proj[14] = near;
  return {
    basis,
    viewProj: multiply(proj, viewFromBasis(basis)),
  };
}

export interface ImpostorInvalidationState {
  readonly valid: boolean;
  readonly bakedDir: Vec3;
  readonly bakedDistR: number;
  readonly bakedAssetReady: boolean;
}

export function needsImpostorRefresh(
  slot: ImpostorInvalidationState,
  curDir: Vec3,
  curDistR: number,
  bakedAssetReady: boolean,
): boolean {
  if (!slot.valid || slot.bakedAssetReady !== bakedAssetReady) {
    return true;
  }
  const dot = Math.max(
    -1,
    Math.min(
      1,
      curDir.x * slot.bakedDir.x + curDir.y * slot.bakedDir.y + curDir.z * slot.bakedDir.z,
    ),
  );
  if (Math.acos(dot) > IMPOSTOR_ANGULAR_THRESHOLD_RAD) {
    return true;
  }
  const ratio = Math.max(curDistR, 0.1) / Math.max(slot.bakedDistR, 0.1);
  return Math.abs(Math.log(ratio)) > IMPOSTOR_DIST_LOG_THRESHOLD;
}

export interface ImpostorRequestInput {
  readonly key: string;
  readonly frameIndex: number;
  readonly desc: V2PhenomenonDescriptor;
  readonly camera: Camera;
  readonly centerOffsetM: Vec3;
  readonly animTime: number;
  readonly dir: Vec3;
  readonly distR: number;
  readonly rBound: number;
  readonly bakedAssetReady: boolean;
  readonly volBindGroup: GPUBindGroup;
  readonly volumeBoxGain: readonly [number, number, number, number];
  readonly volumeHeroMeta?: NebulaVolumeHeroUniforms;
}

export interface ImpostorDrawCommand {
  readonly drawBindGroup: GPUBindGroup;
}

interface AtlasSlot {
  readonly index: number;
  readonly layerView: GPUTextureView;
  readonly drawUniform: GPUBuffer;
  readonly drawParams: Float32Array;
  readonly drawBindGroup: GPUBindGroup;
  key: string | null;
  lastUsedFrame: number;
  hasDrawThisFrame: boolean;
  valid: boolean;
  bakedDir: Vec3;
  bakedDistR: number;
  bakedHalfSpan: number;
  bakedRight: Vec3;
  bakedUp: Vec3;
  bakedAssetReady: boolean;
}

interface PendingBake {
  readonly slot: AtlasSlot;
  readonly priority: number;
  readonly volBindGroup: GPUBindGroup;
  readonly targetDir: Vec3;
  readonly targetDistR: number;
  readonly targetHalfSpan: number;
  readonly targetRight: Vec3;
  readonly targetUp: Vec3;
  readonly bakedAssetReady: boolean;
  readonly params: Float32Array;
}

export interface NebulaImpostorCache {
  readonly drawPipeline: GPURenderPipeline;
  readonly atlasBindGroup: GPUBindGroup;
  beginFrame(frameIndex: number): void;
  requestAndPrepareDraw(
    req: ImpostorRequestInput,
    sceneViewProj: Float32Array,
    opacityScale: number,
  ): ImpostorDrawCommand | null;
  encodePendingBakes(
    encoder: GPUCommandEncoder,
    bakePipeline: GPURenderPipeline,
    phenomenonLutBindGroup: GPUBindGroup,
  ): number;
  dispose(): void;
}

const deviceImpostorCaches = new WeakMap<GPUDevice, Promise<NebulaImpostorCache>>();

export function getOrCreateNebulaImpostorCache(
  device: GPUDevice,
  hdrFormat: GPUTextureFormat,
): Promise<NebulaImpostorCache> {
  const existing = deviceImpostorCaches.get(device);
  if (existing) return existing;
  const created = createNebulaImpostorCache(device, hdrFormat).catch((err) => {
    if (deviceImpostorCaches.get(device) === created) {
      deviceImpostorCaches.delete(device);
    }
    throw err;
  });
  deviceImpostorCaches.set(device, created);
  return created;
}

export async function createNebulaImpostorCache(
  device: GPUDevice,
  hdrFormat: GPUTextureFormat,
): Promise<NebulaImpostorCache> {
  const atlasTex = device.createTexture({
    label: 'nebula impostor atlas',
    size: [IMPOSTOR_TEX_SIZE, IMPOSTOR_TEX_SIZE, IMPOSTOR_ATLAS_SLOTS],
    format: hdrFormat,
    usage:
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });

  const sampler = device.createSampler({
    label: 'nebula impostor sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  const drawUniformLayout = getOrCreateBindGroupLayout(device, 'nebula-impostor-draw', () =>
    device.createBindGroupLayout({
      label: 'nebula impostor draw uniform layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    }),
  );

  const atlasLayout = getOrCreateBindGroupLayout(device, 'nebula-impostor-atlas', () =>
    device.createBindGroupLayout({
      label: 'nebula impostor atlas layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
      ],
    }),
  );

  const drawPipelineLayout = getOrCreatePipelineLayout(device, 'nebula-impostor-pipeline', () =>
    device.createPipelineLayout({
      bindGroupLayouts: [drawUniformLayout, atlasLayout],
    }),
  );

  const drawPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('nebula-impostor', impostorSource, hdrFormat),
    async () => {
      device.pushErrorScope('validation');
      const module = device.createShaderModule({ label: 'nebula-impostor', code: impostorSource });
      const err = await device.popErrorScope();
      if (err) throw new Error(`WGSL compilation failed (nebula-impostor):\n${err.message}`);
      const info = await module.getCompilationInfo();
      const errors = info.messages.filter((m) => m.type === 'error');
      if (errors.length > 0) {
        throw new Error(
          `WGSL compilation failed (nebula-impostor):\n${errors
            .map((m) => `line ${m.lineNum}:${m.linePos} — ${m.message}`)
            .join('\n')}`,
        );
      }
      return device.createRenderPipelineAsync({
        label: 'nebula impostor quad',
        layout: drawPipelineLayout,
        vertex: { module, entryPoint: 'vs_impostor' },
        fragment: {
          module,
          entryPoint: 'fs_impostor',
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
    },
  );

  const atlasBindGroup = device.createBindGroup({
    label: 'nebula impostor atlas bind',
    layout: atlasLayout,
    entries: [
      {
        binding: 0,
        resource: atlasTex.createView({
          dimension: '2d-array',
          baseArrayLayer: 0,
          arrayLayerCount: IMPOSTOR_ATLAS_SLOTS,
        }),
      },
      { binding: 1, resource: sampler },
    ],
  });

  const bakePhenomLayout = getOrCreateBindGroupLayout(device, 'phenomenon-layout', () =>
    device.createBindGroupLayout({
      label: 'phenomenon layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    }),
  );

  const bakeUniformSlots = Array.from({ length: MAX_IMPOSTOR_BAKES_PER_FRAME }, (_, i) => {
    const buffer = device.createBuffer({
      label: `nebula impostor bake uniform ${i}`,
      size: PHENOMENON_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const bindGroup = device.createBindGroup({
      label: `nebula impostor bake bind ${i}`,
      layout: bakePhenomLayout,
      entries: [{ binding: 0, resource: { buffer } }],
    });
    return { buffer, bindGroup };
  });

  const slots: AtlasSlot[] = Array.from({ length: IMPOSTOR_ATLAS_SLOTS }, (_, index) => {
    const drawUniform = device.createBuffer({
      label: `nebula impostor draw uniform ${index}`,
      size: IMPOSTOR_DRAW_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const drawBindGroup = device.createBindGroup({
      label: `nebula impostor draw bind ${index}`,
      layout: drawUniformLayout,
      entries: [{ binding: 0, resource: { buffer: drawUniform } }],
    });
    return {
      index,
      layerView: atlasTex.createView({
        dimension: '2d',
        baseArrayLayer: index,
        arrayLayerCount: 1,
      }),
      drawUniform,
      drawParams: new Float32Array(IMPOSTOR_DRAW_FLOATS),
      drawBindGroup,
      key: null,
      lastUsedFrame: -1,
      hasDrawThisFrame: false,
      valid: false,
      bakedDir: { x: 0, y: 0, z: -1 },
      bakedDistR: 1,
      bakedHalfSpan: 1,
      bakedRight: { x: 1, y: 0, z: 0 },
      bakedUp: { x: 0, y: 1, z: 0 },
      bakedAssetReady: false,
    };
  });

  const keyToSlot = new Map<string, AtlasSlot>();
  const pendingBakes: PendingBake[] = [];
  const bakeScratchPool = Array.from(
    { length: IMPOSTOR_ATLAS_SLOTS },
    () => new Float32Array(PHENOMENON_FLOATS),
  );
  let disposed = false;

  const acquireSlot = (key: string, frameIndex: number): AtlasSlot => {
    const existing = keyToSlot.get(key);
    if (existing) {
      existing.lastUsedFrame = frameIndex;
      return existing;
    }

    let victim = slots[0]!;
    for (let i = 0; i < slots.length; i += 1) {
      const s = slots[i]!;
      if (s.key === null) {
        victim = s;
        break;
      }
      if (s.lastUsedFrame < victim.lastUsedFrame) {
        victim = s;
      }
    }

    if (victim.key !== null) {
      keyToSlot.delete(victim.key);
    }
    victim.key = key;
    victim.lastUsedFrame = frameIndex;
    victim.valid = false;
    victim.bakedAssetReady = false;
    keyToSlot.set(key, victim);
    return victim;
  };

  return {
    drawPipeline,
    atlasBindGroup,

    beginFrame(_frameIndex: number): void {
      pendingBakes.length = 0;
      for (let i = 0; i < slots.length; i += 1) {
        slots[i]!.hasDrawThisFrame = false;
      }
    },

    requestAndPrepareDraw(
      req: ImpostorRequestInput,
      sceneViewProj: Float32Array,
      opacityScale: number,
    ): ImpostorDrawCommand | null {
      if (disposed) return null;
      const slot = acquireSlot(req.key, req.frameIndex);

      if (needsImpostorRefresh(slot, req.dir, req.distR, req.bakedAssetReady)) {
        const halfSpan = computeImpostorHalfSpan(req.distR, req.rBound);
        const { basis, viewProj } = buildImpostorBakeViewProj(req.dir, req.distR, halfSpan);
        const params = bakeScratchPool[slot.index]!;
        writePhenomenonUniform(
          params,
          req.desc,
          req.camera,
          1.0,
          req.animTime,
          1.0,
          req.centerOffsetM,
          { basis, viewProj },
          req.volumeBoxGain,
          req.volumeHeroMeta,
        );
        const dot = Math.max(
          -1,
          Math.min(
            1,
            req.dir.x * slot.bakedDir.x + req.dir.y * slot.bakedDir.y + req.dir.z * slot.bakedDir.z,
          ),
        );
        const priority = !slot.valid
          ? 1000 + 1 / Math.max(req.distR, 0.1)
          : slot.bakedAssetReady !== req.bakedAssetReady
            ? 500
            : Math.acos(dot);

        pendingBakes.push({
          slot,
          priority,
          volBindGroup: req.volBindGroup,
          targetDir: req.dir,
          targetDistR: req.distR,
          targetHalfSpan: halfSpan,
          targetRight: basis.right,
          targetUp: basis.up,
          bakedAssetReady: req.bakedAssetReady,
          params,
        });
      }

      if (!slot.valid) {
        return null;
      }

      const scaleM = Math.max(req.desc.radiusM, 1);
      const p = slot.drawParams;
      p.set(sceneViewProj, 0);
      p[16] = (req.centerOffsetM.x - req.camera.x) / scaleM;
      p[17] = (req.centerOffsetM.y - req.camera.y) / scaleM;
      p[18] = (req.centerOffsetM.z - req.camera.z) / scaleM;
      p[19] = slot.bakedHalfSpan;
      p[20] = slot.bakedRight.x;
      p[21] = slot.bakedRight.y;
      p[22] = slot.bakedRight.z;
      p[23] = slot.index;
      p[24] = slot.bakedUp.x;
      p[25] = slot.bakedUp.y;
      p[26] = slot.bakedUp.z;
      p[27] = Math.max(0, Math.min(1, opacityScale));
      slot.hasDrawThisFrame = true;
      device.queue.writeBuffer(slot.drawUniform, 0, p);
      return { drawBindGroup: slot.drawBindGroup };
    },

    encodePendingBakes(
      encoder: GPUCommandEncoder,
      bakePipeline: GPURenderPipeline,
      phenomenonLutBindGroup: GPUBindGroup,
    ): number {
      if (disposed || pendingBakes.length === 0) return 0;
      pendingBakes.sort((a, b) => b.priority - a.priority);
      const count = Math.min(MAX_IMPOSTOR_BAKES_PER_FRAME, pendingBakes.length);
      for (let i = 0; i < count; i += 1) {
        const job = pendingBakes[i]!;
        const bakeSlot = bakeUniformSlots[i]!;
        device.queue.writeBuffer(bakeSlot.buffer, 0, job.params);

        const pass = encoder.beginRenderPass({
          label: `nebula impostor bake ${job.slot.index}`,
          colorAttachments: [
            {
              view: job.slot.layerView,
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        });
        pass.setPipeline(bakePipeline);
        pass.setBindGroup(0, bakeSlot.bindGroup);
        pass.setBindGroup(1, phenomenonLutBindGroup);
        pass.setBindGroup(2, job.volBindGroup);
        pass.draw(6);
        pass.end();

        job.slot.valid = true;
        job.slot.bakedDir = job.targetDir;
        job.slot.bakedDistR = job.targetDistR;
        job.slot.bakedHalfSpan = job.targetHalfSpan;
        job.slot.bakedRight = job.targetRight;
        job.slot.bakedUp = job.targetUp;
        job.slot.bakedAssetReady = job.bakedAssetReady;
        if (job.slot.hasDrawThisFrame) {
          const dp = job.slot.drawParams;
          dp[19] = job.targetHalfSpan;
          dp[20] = job.targetRight.x;
          dp[21] = job.targetRight.y;
          dp[22] = job.targetRight.z;
          dp[24] = job.targetUp.x;
          dp[25] = job.targetUp.y;
          dp[26] = job.targetUp.z;
          device.queue.writeBuffer(job.slot.drawUniform, 0, dp);
        }
      }
      pendingBakes.length = 0;
      return count;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      atlasTex.destroy();
      for (const b of bakeUniformSlots) b.buffer.destroy();
      for (const s of slots) s.drawUniform.destroy();
      keyToSlot.clear();
      pendingBakes.length = 0;
    },
  };
}
