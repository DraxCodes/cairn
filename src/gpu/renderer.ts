import stage0Source from './stage0.wgsl?raw';
import sceneSource from './scene.wgsl?raw';
import galaxySource from './galaxy.wgsl?raw';
import galaxyBodySource from './galaxy-body.wgsl?raw';
import phenomenonSource from './phenomenon.wgsl?raw';
import tierMaskSource from './tier-mask.wgsl?raw';
import noiseSource from './noise.wgsl?raw';
import { seedUnit } from '../lib/hash';
import { renderPixelRatio } from '../lib/device';
import {
  focalLength,
  precisionReport,
  type PrecisionMode,
  type PrecisionProbe,
  type PrecisionReport,
} from '../frame/precision-probe';
import type { Camera } from '../state/url-state';
import type {
  Galaxy,
  GalaxyTier,
} from '../universe/galaxy';
import type { StarSystem } from '../universe/system';
import { displayOrbitRadius } from '../universe/system';
import { cameraBasis, FOV_Y_RAD, multiply, projectPoint, reverseZProjection, viewFromBasis, type Vec3 } from '../render/camera';
import { buildSceneFrame, displayScaleM, type SceneFrame } from '../render/system-scene';
import {
  GALAXY_INSTANCE_FLOATS,
  GALAXY_MAX_INSTANCES,
  WATCHDOG_FRAME_MS,
  galaxyLegibility,
  nextQualityTier,
  writeFieldFrame,
  writeGalaxyFrame,
  type FieldFrame,
  type FieldHit,
  type FieldReport,
  type GalaxyFrame,
} from '../render/galaxy-scene';
import {
  FIELD_HYSTERESIS,
  FIELD_RENDER_CAP,
  FIELD_SAMPLE_MAX,
  selectField,
  type FieldInstance,
  type FieldSelection,
  summarizeField,
} from '../universe/field';
import { sampleFieldGalaxy } from '../universe/field-sample';
import {
  BODY_INSTANCE_FLOATS,
  V2_BODY_MAX_INSTANCES,
  selectV2SkyObjects,
  writeV2BodyFrame,
  type V2BodyFrame,
  type V2FieldHit,
  type V2SkySelection,
} from '../render/v2-field-scene';
import {
  PHENOMENON_BYTES,
  PHENOMENON_FLOATS,
  writePhenomenonUniform,
  type V2PhenomenonDescriptor,
} from '../render/v2-phenomenon-scene';
import {
  GALAXY_MOTION_CONFIG,
  LOCAL_CELL_SIZE_M,
  SUPER_CELL_SIZE_M,
  cellCoordsForPosition,
  galaxyDiscBasis,
  objectPositionV2,
  wrapSpinTimeS,
  type GalaxyRecipe,
} from '../universe/v2';
import type { Address } from '../frame/address';
import {
  createMaskController,
  type MaskController,
  type MaskEnvelope,
  type MaskMethod,
} from '../render/tier-mask';
import { createOrbitRing, createSphere } from './mesh';
import { createPerfTracker, type PerfSnapshot, type PerfTracker } from '../render/perf-metrics';

export interface RenderStats {
  fps: number;
  /** Seconds since the epoch, as used by the shader this frame. */
  time: number;
  frame: number;
}

export interface RenderSample {
  mean: number;
  stdev: number;
  samples: number;
}

export interface FrameSnapshot {
  readonly texture: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly deviceId: string;
}

export interface TravelMaskOptions {
  readonly method: MaskMethod;
  readonly departure: FrameSnapshot | null;
  readonly onMidpoint?: () => void;
  readonly onComplete?: () => void;
}

export interface RendererOptions {
  device: GPUDevice;
  deviceId?: string;
  hasTimestampQuery?: boolean;
  perfTracker?: PerfTracker;
  context: GPUCanvasContext;
  format: GPUTextureFormat;
  canvas: HTMLCanvasElement;
  seed: string;
  camera: Camera;
  /** The scene drawn when no probe is active. Null where the address names no star. */
  system: StarSystem | null;
  /**
   * The galaxy drawn behind the system — or, at a sector or the galaxy itself, the whole scene.
   * Null in probe mode and at the root.
   */
  galaxy: Galaxy | null;
  /**
   * The scene's **own** galaxy address (`galaxyAddressOf`), when the camera is inside one.
   *
   * The field is drawn only when this is set: "neighbours in every existing scene" means scenes that
   * already have a galaxy, not the root (the `v1/` camera is a later slice over the same population).
   * Null in probe mode and at the root.
   */
  galaxyAddress?: Address | null;
  /** Optional v2 galaxy address & recipe for hybrid continuous body + dense v2 sky. */
  v2GalaxyAddress?: Address | null;
  v2GalaxyRecipe?: GalaxyRecipe | null;
  /** Offset of the currently occupied node inside `galaxy`, in metres relative to `stars[0]`. */
  nodeOffsetM?: Vec3 | null;
  /** Optional v2 non-galaxy focal phenomenon scene (nebula, black hole, supernova, rogue star, megastructure). */
  phenomenon?: V2PhenomenonDescriptor | null;
  phenomenonOpacity?: number;
  /** The initial impostor budget; the watchdog may drop it. */
  galaxyTier: GalaxyTier;
  /** When set, the frame draws the precision probe instead of the starfield. */
  precision: PrecisionProbe | null;
  /** Which path the probe uses to build its camera-relative positions. */
  precisionMode: PrecisionMode;
  /** Optional active tier mask playing across a committed travel arrival. */
  travelMask?: TravelMaskOptions | null;
  getTime(): number;
  /** Wall-clock spin time (seconds) driving differential galactic rotation smoothly without clock jumps. */
  getSpinTime?(): number;
  /** Called once all GPU pipelines are built and the new renderer is ready to take over the canvas. */
  onReadyToPresent?(): void;
  onFirstFrame(): void;
  onStats(stats: RenderStats): void;
  onPipeline(generation: number, error: string | null): void;
  /** The watchdog gave up a tier; the UI can say so once. */
  onTierDrop?(tier: GalaxyTier): void;
}

export interface RendererHandle {
  readonly frame: number;
  readonly pipelineGeneration: number;
  readonly fps: number;
  /** The impostor budget in use; the watchdog may lower it. */
  readonly galaxyTier: GalaxyTier;
  /** Marker pixels and positional error for both precision paths, at the current CSS size. */
  precisionReport(): PrecisionReport | null;
  /** The last scene frame, for the HUD's scale readout. Null in probe mode. */
  sceneFrame(): SceneFrame | null;
  /** The last galaxy frame's crossfade, count and measured contrast, for evidence. */
  galaxyFrame(): GalaxyFrame | null;
  /**
   * Hover targets for the drawn field, in device pixels. Each one carries the address of an instance
   * that was actually packed, so a popup cannot name a galaxy whose light is not at that pixel.
   */
  fieldHits(): readonly FieldHit[];
  /** Hover targets for the v2 dense sky field, in device pixels. */
  v2FieldHits(): readonly V2FieldHit[];
  /** What the field drew: counts by tier, sample total, and the selection it came from. */
  fieldReport(): FieldReport | null;
  /** Render one deterministic frame offscreen and read it back. Used as capture evidence. */
  sampleFrame(): Promise<RenderSample>;
  /** Render the current scene offscreen and read back tightly-packed RGBA8 pixels. */
  captureFramePixels(maxWidth?: number): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }>;
  /** Render one clean static frame into an offscreen texture for a departure snapshot. */
  captureSnapshot(): FrameSnapshot | null;
  /** Clamp an active tier mask immediately to the settled static destination. */
  interruptMask(): void;
  /** Whether a tier mask is currently playing. */
  isMaskActive(): boolean;
  /** Debug only: stall the next N frames so the watchdog's tier drop can be observed. */
  forceSlowFrames(frames: number): void;
  perfStats(): PerfSnapshot;
  resetPerf(): void;
  setPhenomenonOpacity?(opacity: number): void;
  setApproachTarget?(target: ApproachPhenomenon | null): void;
  setNearbyPhenomena?(targets: readonly ApproachPhenomenon[]): void;
  dispose(): void;
}

export interface ApproachPhenomenon {
  readonly desc: V2PhenomenonDescriptor;
  readonly offsetM: Vec3;
  readonly maxVisibleDistM?: number;
}

/** 28 floats: header (12), three probe markers (12), probe meta (4). */
const PARAMS_BYTES = 112;
const PARAMS_FLOATS = PARAMS_BYTES / 4;

/** 48 floats: view-projection (16), star (8), billboard basis (8), meta (4), lod meta (4). */
const SCENE_FLOATS = 48;
const SCENE_BYTES = SCENE_FLOATS * 4;

/** 36 floats: view-projection (16), camera basis (8), meta (4), disc centre+radius (4), disc normal+spin (4). */
const GALAXY_FLOATS = 36;
const GALAXY_BYTES = GALAXY_FLOATS * 4;
const MAX_NEARBY_PHENOMENA = 16;

/** 20 floats: viewport (4), timing (4), envelope (4), focus (4), star_color (4). */
const MASK_FLOATS = 20;
const MASK_BYTES = MASK_FLOATS * 4;

/** Per planet: centre+radius, colour+atmosphere, tilt+spin+seed+class, detail. */
const INSTANCE_FLOATS = 16;
const MAX_PLANETS = 16;
const NEAR_UNITS = 0.002;
const DEPTH_FORMAT: GPUTextureFormat = 'depth32float';
/** Straight alpha for the two system passes the crossfade fades out. */
const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};
const ORBIT_SEGMENTS = 160;
const SAMPLE_WIDTH = 640;
const GALAXY_HDR_FORMAT: GPUTextureFormat = 'rgba16float';

type Reload = {
  sky?: (source: string) => Promise<void>;
  scene?: (source: string) => Promise<void>;
  galaxy?: (source: string) => Promise<void>;
  body?: (source: string) => Promise<void>;
  phenomenon?: (source: string) => Promise<void>;
  mask?: (source: string) => Promise<void>;
};

let activeReload: Reload | null = null;

export async function createRenderer(options: RendererOptions): Promise<RendererHandle> {
  const { device, context, format, canvas, camera } = options;
  const seed = seedUnit(options.seed);

  const params = new Float32Array(PARAMS_FLOATS);
  const uniformBuffer = device.createBuffer({
    label: 'stage0 params',
    size: PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const sceneParams = new Float32Array(SCENE_FLOATS);
  const sceneUniform = device.createBuffer({
    label: 'scene params',
    size: SCENE_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  // ---- Galaxy (impostor field) ---------------------------------------------
  const galaxyParams = new Float32Array(GALAXY_FLOATS);
  const galaxyUniform = device.createBuffer({
    label: 'galaxy params',
    size: GALAXY_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const galaxyInstanceData = new Float32Array(GALAXY_MAX_INSTANCES * GALAXY_INSTANCE_FLOATS);
  const galaxyInstanceBuffer = device.createBuffer({
    label: 'galaxy instances',
    size: Math.max(4, galaxyInstanceData.byteLength),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  // ---- Field (neighbour galaxies) ------------------------------------------
  //
  // Its own buffer and uniform, the same instance format and the same pipeline. The field is drawn in
  // the *same* pass into the *same* HDR target before the single composite, so `ceil_lum` 0.79 still
  // applies to the sum of every galaxy rather than to each draw (council §8.1).
  //
  // The bound is a constant: the render set is capped, and each smudge has a sample cap, so neither a
  // 4K viewport nor a wide lens can grow this allocation.
  const FIELD_MAX_INSTANCES = (FIELD_RENDER_CAP + FIELD_HYSTERESIS) * FIELD_SAMPLE_MAX;
  const fieldParams = new Float32Array(GALAXY_FLOATS);
  const fieldUniform = device.createBuffer({
    label: 'field params',
    size: GALAXY_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const fieldInstanceData = new Float32Array(FIELD_MAX_INSTANCES * GALAXY_INSTANCE_FLOATS);
  const fieldInstanceBuffer = device.createBuffer({
    label: 'field instances',
    size: Math.max(4, fieldInstanceData.byteLength),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  // ---- Sky (starfield) ------------------------------------------------------
  let skyPipeline = await buildSkyPipeline(device, format, stage0Source);
  let skyBindGroup = createBindGroup(device, skyPipeline, uniformBuffer);

  // ---- Scene (system) -------------------------------------------------------
  const sceneModule = await compileModule(device, 'scene', noiseSource + sceneSource);
  const sphere = createSphere(48, 24);
  const sphereVertexBuffer = device.createBuffer({
    label: 'sphere vertices',
    size: sphere.vertices.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(sphereVertexBuffer, 0, sphere.vertices);
  const sphereIndexBuffer = device.createBuffer({
    label: 'sphere indices',
    size: sphere.indices.byteLength,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(sphereIndexBuffer, 0, sphere.indices);

  const instanceData = new Float32Array(MAX_PLANETS * INSTANCE_FLOATS);
  const instanceBuffer = device.createBuffer({
    label: 'planet instances',
    size: instanceData.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  const system = options.system;
  const orbitData = system ? buildOrbitVertices(system) : new Float32Array(0);
  // Four floats per vertex: xyz plus the ring radius the shader uses for visibility.
  const orbitVertexCount = orbitData.length / 4;
  const orbitBuffer = device.createBuffer({
    label: 'orbit rings',
    size: Math.max(4, orbitData.byteLength),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  if (orbitData.byteLength > 0) device.queue.writeBuffer(orbitBuffer, 0, orbitData);

  const sceneLayout = device.createBindGroupLayout({
    label: 'scene layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform' },
      },
    ],
  });
  const scenePipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [sceneLayout] });
  const sceneBindGroup = device.createBindGroup({
    label: 'scene params',
    layout: sceneLayout,
    entries: [{ binding: 0, resource: { buffer: sceneUniform } }],
  });

  let planetPipeline = await buildPlanetPipeline(device, format, sceneModule, scenePipelineLayout);
  let starPipeline = await buildStarPipeline(device, format, sceneModule, scenePipelineLayout);
  let starCorePipeline = await buildStarCorePipeline(device, format, sceneModule, scenePipelineLayout);
  let orbitPipeline = await buildOrbitPipeline(device, format, sceneModule, scenePipelineLayout);

  // The galaxy accumulates additively into an offscreen rgba16float buffer, then composites onto
  // the swapchain with a soft-shoulder tone curve so Layer 1/2 scenes and the orrery are untouched.
  const galaxyLayout = device.createBindGroupLayout({
    label: 'galaxy layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform' },
      },
    ],
  });
  const galaxyCompositeTexLayout = device.createBindGroupLayout({
    label: 'galaxy hdr texture layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float' },
      },
    ],
  });
  const galaxyPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [galaxyLayout],
  });
  const galaxyCompositePipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [galaxyLayout, galaxyCompositeTexLayout],
  });
  const galaxyBindGroup = device.createBindGroup({
    label: 'galaxy params',
    layout: galaxyLayout,
    entries: [{ binding: 0, resource: { buffer: galaxyUniform } }],
  });
  // Same layout and the same shader; only the uniform differs. `resolve` 1 selects the tight star
  // profile, and `gain`/`exposure` are 1 because the field folds its own amplitude into each
  // instance's colour.
  const fieldBindGroup = device.createBindGroup({
    label: 'field params',
    layout: galaxyLayout,
    entries: [{ binding: 0, resource: { buffer: fieldUniform } }],
  });
  let { galaxyPipeline, galaxyCompositePipeline } = await buildGalaxyPipelines(
    device,
    format,
    galaxySource,
    galaxyPipelineLayout,
    galaxyCompositePipelineLayout,
  );

  // ---- v2 Hybrid Galaxy Body + Dense Multi-Galaxy Sky ----------------------
  const v2BodyParams = new Float32Array(GALAXY_FLOATS);
  const v2BodyUniform = device.createBuffer({
    label: 'v2 body params',
    size: GALAXY_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const v2BodyData = new Float32Array(V2_BODY_MAX_INSTANCES * BODY_INSTANCE_FLOATS);
  const v2BodyBuffer = device.createBuffer({
    label: 'v2 body instances',
    size: Math.max(4, v2BodyData.byteLength),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const v2BodyBindGroup = device.createBindGroup({
    label: 'v2 body params',
    layout: galaxyLayout,
    entries: [{ binding: 0, resource: { buffer: v2BodyUniform } }],
  });
  let galaxyBodyPipeline = await buildGalaxyBodyPipeline(
    device,
    noiseSource + galaxyBodySource,
    galaxyPipelineLayout,
  );

  // ---- v2 Focal Phenomenon (nebula, black hole, supernova, rogue star, megastructure)
  const phenomenonParams = new Float32Array(PHENOMENON_FLOATS);
  const phenomenonUniform = device.createBuffer({
    label: 'phenomenon params',
    size: PHENOMENON_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const phenomenonLayout = device.createBindGroupLayout({
    label: 'phenomenon layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform' },
      },
    ],
  });
  const phenomenonPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [phenomenonLayout],
  });
  const phenomenonBindGroup = device.createBindGroup({
    label: 'phenomenon params',
    layout: phenomenonLayout,
    entries: [{ binding: 0, resource: { buffer: phenomenonUniform } }],
  });
  const nearbyPhenomSlots = Array.from({ length: MAX_NEARBY_PHENOMENA }, (_, slotIdx) => {
    const params = new Float32Array(PHENOMENON_FLOATS);
    const uniform = device.createBuffer({
      label: `nearby phenomenon params ${slotIdx}`,
      size: PHENOMENON_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const bindGroup = device.createBindGroup({
      label: `nearby phenomenon bind ${slotIdx}`,
      layout: phenomenonLayout,
      entries: [{ binding: 0, resource: { buffer: uniform } }],
    });
    return { params, uniform, bindGroup };
  });
  let phenomenonPipeline = await buildPhenomenonPipeline(
    device,
    format,
    noiseSource + phenomenonSource,
    phenomenonPipelineLayout,
  );

  // ---- Tier mask (HDR effect + departure/destination composite) -------------
  const maskParams = new Float32Array(MASK_FLOATS);
  const maskUniform = device.createBuffer({
    label: 'tier mask params',
    size: MASK_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const maskSampler = device.createSampler({
    label: 'tier mask sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const maskUniformLayout = device.createBindGroupLayout({
    label: 'tier mask uniform layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform' },
      },
    ],
  });
  const maskCompositeTexLayout = device.createBindGroupLayout({
    label: 'tier mask composite tex layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float' },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float' },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: { type: 'filtering' },
      },
    ],
  });
  const maskHdrPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [maskUniformLayout],
  });
  const maskCompositePipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [maskUniformLayout, maskCompositeTexLayout],
  });
  const maskBindGroup = device.createBindGroup({
    label: 'tier mask params',
    layout: maskUniformLayout,
    entries: [{ binding: 0, resource: { buffer: maskUniform } }],
  });
  let { maskHdrPipeline, maskCompositePipeline } = await buildTierMaskPipelines(
    device,
    format,
    tierMaskSource,
    maskHdrPipelineLayout,
    maskCompositePipelineLayout,
  );

  let depth: GPUTexture | null = null;
  let depthViewCached: GPUTextureView | null = null;
  let galaxyHdr: GPUTexture | null = null;
  let galaxyHdrViewCached: GPUTextureView | null = null;
  let galaxyHdrBindGroup: GPUBindGroup | null = null;
  let maskSceneTex: GPUTexture | null = null;
  let maskSceneViewCached: GPUTextureView | null = null;
  let maskHdrTex: GPUTexture | null = null;
  let maskHdrViewCached: GPUTextureView | null = null;
  let fallbackDepartTex: GPUTexture | null = null;
  let maskCompositeBindGroup: GPUBindGroup | null = null;
  let maskCompositeDepartRef: GPUTexture | null = null;
  let departureTex: GPUTexture | null = options.travelMask?.departure?.texture ?? null;
  const releaseDepartureTex = (): void => {
    departureTex?.destroy();
    departureTex = null;
    maskCompositeBindGroup = null;
    maskCompositeDepartRef = null;
  };
  const maskController: MaskController | null = options.travelMask
    ? createMaskController({
        method: options.travelMask.method,
        onMidpoint: options.travelMask.onMidpoint,
        onComplete: () => {
          releaseDepartureTex();
          options.travelMask?.onComplete?.();
        },
      })
    : null;
  let generation = 1;
  let frame = 0;
  let fps = 0;
  let framesSinceStats = 0;
  let lastStatsAt = performance.now();
  let disposed = false;
  let raf = 0;
  let reloadToken = 0;
  let lastScene: SceneFrame | null = null;
  let lastGalaxy: GalaxyFrame | null = null;
  let lastGalaxyKey = '';
  let lastField: FieldFrame | null = null;
  let lastFieldKey = '';
  let lastFieldSelectionKey = '';
  /** The addresses held by the last selection, for hysteresis. */
  let lastFieldHeld = new Set<string>();
  let lastV2Bodies: V2BodyFrame | null = null;
  let lastV2BodyKey = '';
  let lastV2SkyKey = '';
  let lastV2Sky: V2SkySelection | null = null;
  let phenomenonOpacity = options.phenomenonOpacity ?? 1;
  let nearbyPhenomena: readonly ApproachPhenomenon[] = [];
  const phenomDrawBindGroups: GPUBindGroup[] = [];
  const phenomVisibleScratch: Array<{ target: ApproachPhenomenon; dist: number; opacity: number }> = [];
  const phenomDrawListScratch: Array<{ bindGroup: GPUBindGroup; dist: number }> = [];
  /** The selection and its samples, kept across an orbit: only the packing depends on yaw/pitch. */
  let lastFieldSelection: FieldSelection | null = null;
  let lastFieldSamples: readonly FieldInstance[] = [];
  let qualityTier = options.galaxyTier;
  let debugSlowFrames = 0;
  let lastFrameAt = 0;
  let frameMsEma = 0;
  let longFrameCount = 0;

  const perf = options.perfTracker ?? createPerfTracker();
  const timestampSupported = Boolean(options.hasTimestampQuery && device.features.has('timestamp-query'));
  perf.setGpuTimestampSupported(timestampSupported);

  let timestampQuerySet: GPUQuerySet | null = null;
  let timestampResolveBuffer: GPUBuffer | null = null;
  const timestampReadbackSlots: Array<{ buffer: GPUBuffer; state: 'idle' | 'pending' }> = [];
  if (timestampSupported) {
    try {
      timestampQuerySet = device.createQuerySet({
        label: 'perf timestamp query set',
        type: 'timestamp',
        count: 4,
      });
      timestampResolveBuffer = device.createBuffer({
        label: 'perf timestamp resolve',
        size: 4 * 8,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      for (let i = 0; i < 2; i += 1) {
        timestampReadbackSlots.push({
          buffer: device.createBuffer({
            label: `perf timestamp readback ${i}`,
            size: 4 * 8,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          }),
          state: 'idle',
        });
      }
    } catch {
      timestampQuerySet?.destroy();
      timestampResolveBuffer?.destroy();
      for (const slot of timestampReadbackSlots) slot.buffer.destroy();
      timestampQuerySet = null;
      timestampResolveBuffer = null;
      timestampReadbackSlots.length = 0;
      perf.setGpuTimestampSupported(false);
    }
  }

  let frameGalaxyRepacked = false;
  let frameV2SkyQueried = false;
  let frameV2BodiesRepacked = false;
  let frameDrawCalls = 0;

  options.onPipeline(generation, null);

  function writeParams(time: number, width: number, height: number): void {
    params[0] = width;
    params[1] = height;
    params[2] = time;
    params[3] = seed;
    params[4] = camera.x;
    params[5] = camera.y;
    params[6] = camera.z;
    params[7] = 0;
    params[8] = camera.yaw;
    params[9] = camera.pitch;
    params[10] = 0;
    params[11] = 0;

    // Probe markers arrive as camera-relative float32: the CPU has already done the double
    // subtraction. Nothing absolute is written here, and nothing in this file can write one.
    const probe = options.precision;
    const view = probe ? probe.paths[options.precisionMode].view : [];
    for (let index = 0; index < 3; index += 1) {
      const point = view[index];
      params[12 + index * 4] = point?.x ?? 0;
      params[13 + index * 4] = point?.y ?? 0;
      params[14 + index * 4] = point?.z ?? 0;
      params[15 + index * 4] = 0;
    }
    params[24] = probe ? 1 : 0;
    params[25] = focalLength();
    // Rings are drawn in device pixels; scaling by DPR keeps them the same CSS size on a
    // 2× display, where the reported spread is measured.
    params[26] = renderPixelRatio();
    params[27] = 0;

    device.queue.writeBuffer(uniformBuffer, 0, params);
  }

  /**
   * Write the 28-float galaxy uniform: the view-projection, the camera basis, and the four
   * `frame_info` lanes (`resolve`, `gain`, `exposure`, `time`).
   *
   * One function for the home population and the field, because they share the shader's uniform
   * layout exactly. The two callers differ only in the three numbers, which is the point: the field is
   * not a second pipeline, it is a second draw.
   */
  function writeFrameInfo(
    params: Float32Array,
    frame: FieldFrame | GalaxyFrame | V2BodyFrame,
    info: { resolve: number; gain: number; exposure: number; time: number },
    discMotion?: {
      readonly centreUnits: Vec3;
      readonly radiusUnits: number;
      readonly normal: Vec3;
      readonly spinRadPerS: number;
    },
  ): void {
    params.set(frame.viewProjection, 0);
    params[16] = frame.cameraRight.x;
    params[17] = frame.cameraRight.y;
    params[18] = frame.cameraRight.z;
    params[19] = 0;
    params[20] = frame.cameraUp.x;
    params[21] = frame.cameraUp.y;
    params[22] = frame.cameraUp.z;
    params[23] = 0;
    params[24] = info.resolve;
    params[25] = info.gain;
    params[26] = info.exposure;
    params[27] = info.time;
    if (discMotion) {
      params[28] = discMotion.centreUnits.x;
      params[29] = discMotion.centreUnits.y;
      params[30] = discMotion.centreUnits.z;
      params[31] = discMotion.radiusUnits;
      params[32] = discMotion.normal.x;
      params[33] = discMotion.normal.y;
      params[34] = discMotion.normal.z;
      params[35] = discMotion.spinRadPerS;
    } else {
      params.fill(0, 28, 36);
    }
  }

  function galaxyViewCamera(): Camera {
    const off = options.nodeOffsetM;
    if (!off || (off.x === 0 && off.y === 0 && off.z === 0)) return camera;
    return {
      ...camera,
      x: camera.x + off.x,
      y: camera.y + off.y,
      z: camera.z + off.z,
    };
  }

  function writeGalaxy(time: number, width: number, height: number): GalaxyFrame | null {
    const galaxy = options.galaxy;
    if (!galaxy) {
      lastGalaxy = null;
      lastGalaxyKey = '';
      return null;
    }

    const v2Recipe = options.v2GalaxyRecipe ?? null;
    const spinTime = v2Recipe ? wrapSpinTimeS(options.getSpinTime?.() ?? 0) : time;
    const viewCam = galaxyViewCamera();

    // Repack instances only when camera, viewport, or tier changes; on idle v2 frames only the
    // 144-byte uniform (`frame_info.w`) updates to drive GPU differential galactic rotation.
    const key = `${viewCam.x},${viewCam.y},${viewCam.z},${viewCam.yaw},${viewCam.pitch},${width},${height},${qualityTier}`;
    if (key !== lastGalaxyKey || !lastGalaxy) {
      frameGalaxyRepacked = true;
      const aspect = width / Math.max(1, height);
      const scaleM = system ? displayScaleM(system) : 1e15;
      const legibility = galaxyLegibility(galaxy, viewCam, height);
      const next = writeGalaxyFrame(
        galaxyInstanceData,
        galaxy,
        qualityTier,
        viewCam,
        scaleM,
        height,
        aspect,
        legibility,
      );

      const discMotion = v2Recipe
        ? {
            centreUnits: {
              x: (galaxy.centre.x - viewCam.x) / scaleM,
              y: (galaxy.centre.y - viewCam.y) / scaleM,
              z: (galaxy.centre.z - viewCam.z) / scaleM,
            },
            radiusUnits: galaxy.radius / scaleM,
            normal: galaxyDiscBasis(v2Recipe.orientation).normal,
            spinRadPerS: GALAXY_MOTION_CONFIG.angularSpeedRadPerS,
          }
        : undefined;

      writeFrameInfo(
        galaxyParams,
        next,
        {
          resolve: next.resolve,
          gain: next.gain,
          exposure: next.exposure,
          time: spinTime,
        },
        discMotion,
      );
      device.queue.writeBuffer(galaxyUniform, 0, galaxyParams);
      if (next.count > 0) {
        device.queue.writeBuffer(
          galaxyInstanceBuffer,
          0,
          next.instances,
          0,
          next.count * GALAXY_INSTANCE_FLOATS,
        );
      }

      lastGalaxy = next;
      lastGalaxyKey = key;
    } else if (v2Recipe) {
      galaxyParams[27] = spinTime;
      device.queue.writeBuffer(galaxyUniform, 0, galaxyParams);
    }

    return lastGalaxy;
  }

  /**
   * Select, sample and pack the neighbouring galaxies.
   *
   * Two caches, because the two halves cost wildly different amounts:
   *
   * - **Selection** walks 256 candidate addresses and draws up to 3,406 samples, so it is keyed on
   *   camera *position*, the viewport and the scene — never on orientation. An orbit (yaw/pitch only)
   *   reuses it, which is what keeps a drag cheap.
   * - **Packing** turns those world-space instances into camera-relative quads and screen-space hits,
   *   so it also depends on yaw/pitch. It is arithmetic over ~3,000 records and runs per orbit.
   */
  function writeField(time: number, width: number, height: number): FieldFrame | null {
    const origin = options.galaxyAddress ?? null;
    if (options.v2GalaxyAddress || !origin || !options.galaxy) {
      lastField = null;
      lastFieldKey = '';
      lastFieldHeld = new Set<string>();
      lastFieldSelection = null;
      lastFieldSamples = [];
      return null;
    }

    // Rebasing the camera is what changes which galaxies are near; turning the head does not.
    const selectionKey = `${camera.x},${camera.y},${camera.z},${width},${height}`;
    if (selectionKey !== lastFieldSelectionKey) {
      const selection = selectField(options.seed, origin, camera, height, lastFieldHeld);
      const samples: FieldInstance[] = [];
      for (const galaxy of selection.galaxies) {
        for (const instance of sampleFieldGalaxy(options.seed, galaxy, height)) {
          // The cap is a construction invariant (cap × sample cap = buffer), but the guard keeps a
          // constant change from writing past the end of the typed array.
          if (samples.length >= FIELD_MAX_INSTANCES) break;
          samples.push(instance);
        }
        if (samples.length >= FIELD_MAX_INSTANCES) break;
      }
      lastFieldSelection = selection;
      lastFieldSamples = samples;
      lastFieldHeld = new Set(selection.galaxies.map((galaxy) => galaxy.key));
      lastFieldSelectionKey = selectionKey;
    }

    const key = `${selectionKey},${camera.yaw},${camera.pitch}`;
    if (key !== lastFieldKey || !lastField) {
      const scaleM = system ? displayScaleM(system) : 1;
      const next = writeFieldFrame(fieldInstanceData, lastFieldSamples, camera, scaleM, width, height);

      // A field light is always the resolved sprite: it is not the orrery's dust band. Its flux is
      // already in the instance colour, so the uniform's gain and exposure are neutral.
      writeFrameInfo(fieldParams, next, { resolve: 1, gain: 1, exposure: 1, time });
      device.queue.writeBuffer(fieldUniform, 0, fieldParams);
      if (next.count > 0) {
        device.queue.writeBuffer(
          fieldInstanceBuffer,
          0,
          next.instances,
          0,
          next.count * GALAXY_INSTANCE_FLOATS,
        );
      }

      lastField = next;
      lastFieldKey = key;
    }

    return lastField;
  }

  function writeV2Bodies(
    time: number,
    width: number,
    height: number,
    galaxyFrame: GalaxyFrame | null,
  ): V2BodyFrame | null {
    const origin = options.v2GalaxyAddress ?? null;
    if (!origin || options.precision) {
      lastV2Bodies = null;
      lastV2BodyKey = '';
      lastV2Sky = null;
      lastV2SkyKey = '';
      return null;
    }

    const viewCam = galaxyViewCamera();
    const originRootPos = objectPositionV2(options.seed, origin) ?? { x: 0, y: 0, z: 0 };
    const camRoot = {
      x: originRootPos.x + viewCam.x,
      y: originRootPos.y + viewCam.y,
      z: originRootPos.z + viewCam.z,
    };
    const localCell = cellCoordsForPosition(camRoot, LOCAL_CELL_SIZE_M);
    const superCell = cellCoordsForPosition(camRoot, SUPER_CELL_SIZE_M);
    const skyKey = `${localCell.cx},${localCell.cy},${localCell.cz}|${superCell.cx},${superCell.cy},${superCell.cz}|${options.seed}|${origin.levels.join('.')}`;
    if (skyKey !== lastV2SkyKey || !lastV2Sky) {
      frameV2SkyQueried = true;
      lastV2Sky = selectV2SkyObjects(options.seed, origin, camRoot);
      lastV2SkyKey = skyKey;
    }

    const v2Recipe = options.v2GalaxyRecipe ?? null;
    const spinTime = v2Recipe ? wrapSpinTimeS(options.getSpinTime?.() ?? 0) : time;
    const identity = galaxyFrame?.identity ?? 0;
    const key = `${viewCam.x},${viewCam.y},${viewCam.z},${width},${height},${viewCam.yaw},${viewCam.pitch},${identity.toFixed(3)},${options.seed},${origin.levels.join('.')}`;
    if (key !== lastV2BodyKey || !lastV2Bodies) {
      frameV2BodiesRepacked = true;
      const scaleM = system ? displayScaleM(system) : options.phenomenon ? options.phenomenon.radiusM : 1;
      const homeBodyOpacity = options.galaxy
        ? 0.55 * Math.min(1, Math.max(0, (identity - 0.12) / 0.65))
        : 0;
      const next = writeV2BodyFrame(
        v2BodyData,
        options.seed,
        origin,
        v2Recipe,
        options.galaxy?.centre ?? null,
        homeBodyOpacity,
        lastV2Sky,
        viewCam,
        originRootPos,
        scaleM,
        width,
        height,
      );

      const discMotion =
        v2Recipe && options.galaxy
          ? {
              centreUnits: {
                x: (options.galaxy.centre.x - viewCam.x) / scaleM,
                y: (options.galaxy.centre.y - viewCam.y) / scaleM,
                z: (options.galaxy.centre.z - viewCam.z) / scaleM,
              },
              radiusUnits: options.galaxy.radius / scaleM,
              normal: galaxyDiscBasis(v2Recipe.orientation).normal,
              spinRadPerS: GALAXY_MOTION_CONFIG.angularSpeedRadPerS,
            }
          : undefined;

      writeFrameInfo(
        v2BodyParams,
        next,
        { resolve: 1, gain: 1, exposure: 1, time: spinTime },
        discMotion,
      );
      device.queue.writeBuffer(v2BodyUniform, 0, v2BodyParams);
      if (next.count > 0) {
        device.queue.writeBuffer(
          v2BodyBuffer,
          0,
          next.instances,
          0,
          next.count * BODY_INSTANCE_FLOATS,
        );
      }

      lastV2Bodies = next;
      lastV2BodyKey = key;
    } else if (v2Recipe) {
      v2BodyParams[27] = spinTime;
      device.queue.writeBuffer(v2BodyUniform, 0, v2BodyParams);
    }

    return lastV2Bodies;
  }

  function writePhenomenon(time: number, width: number, height: number): void {
    phenomDrawBindGroups.length = 0;
    if (options.precision) return;
    const phenom = options.phenomenon ?? null;
    if (!phenom && nearbyPhenomena.length === 0) return;

    const aspect = width / Math.max(1, height);
    const basis = cameraBasis(camera.yaw, camera.pitch);
    const viewProj = multiply(reverseZProjection(aspect, NEAR_UNITS), viewFromBasis(basis));
    const sharedView = { basis, viewProj };
    const hasNonNebulaFocus = Boolean((phenom && phenom.kind !== 'nebula') || system !== null);
    const drawList = phenomDrawListScratch;
    drawList.length = 0;

    if (phenom) {
      writePhenomenonUniform(
        phenomenonParams,
        phenom,
        camera,
        aspect,
        time,
        phenomenonOpacity,
        undefined,
        sharedView,
      );
      device.queue.writeBuffer(phenomenonUniform, 0, phenomenonParams);
      drawList.push({
        bindGroup: phenomenonBindGroup,
        dist: Math.sqrt(camera.x * camera.x + camera.y * camera.y + camera.z * camera.z),
      });
    }
    if (nearbyPhenomena.length > 0) {
      const visible = phenomVisibleScratch;
      visible.length = 0;
      const fwdX = basis.forward.x;
      const fwdY = basis.forward.y;
      const fwdZ = basis.forward.z;
      const camX = camera.x;
      const camY = camera.y;
      const camZ = camera.z;

      for (let idx = 0; idx < nearbyPhenomena.length; idx += 1) {
        const target = nearbyPhenomena[idx]!;
        const dx = target.offsetM.x - camX;
        const dy = target.offsetM.y - camY;
        const dz = target.offsetM.z - camZ;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const rawMax = target.desc.radiusM * 600;
        const maxDist =
          target.maxVisibleDistM !== undefined ? Math.min(rawMax, target.maxVisibleDistM) : rawMax;
        if (dist >= maxDist) continue;
        const forwardDot = dx * fwdX + dy * fwdY + dz * fwdZ;
        if (forwardDot <= -target.desc.radiusM * 3) continue;
        let distFade: number;
        if (target.maxVisibleDistM !== undefined) {
          const fullDist = Math.max(1, maxDist * 0.08);
          if (dist <= fullDist) {
            distFade = 1;
          } else {
            const u = Math.max(
              0,
              Math.min(1, Math.log(maxDist / dist) / Math.max(1e-6, Math.log(maxDist / fullDist))),
            );
            distFade = u * u * (3 - 2 * u);
          }
        } else {
          distFade = Math.min(1, (maxDist - dist) / Math.max(1, maxDist * 0.25));
        }
        const backFade =
          forwardDot < 0 ? Math.max(0, 1 + forwardDot / (target.desc.radiusM * 3)) : 1;
        const insideFade =
          target.desc.kind === 'nebula'
            ? 0.22 + 0.78 * Math.min(1, dist / (target.desc.radiusM * 1.8))
            : 1;
        const focusCap = hasNonNebulaFocus && target.desc.kind === 'nebula' ? 0.52 : 1;
        visible.push({
          target,
          dist,
          opacity: Math.min(focusCap, distFade * backFade * insideFade),
        });
      }
      visible.sort((a, b) => b.dist - a.dist);
      const count = Math.min(MAX_NEARBY_PHENOMENA, visible.length);
      for (let i = 0; i < count; i += 1) {
        const entry = visible[i]!;
        const slot = nearbyPhenomSlots[i]!;
        writePhenomenonUniform(
          slot.params,
          entry.target.desc,
          camera,
          aspect,
          time,
          entry.opacity,
          entry.target.offsetM,
          sharedView,
        );
        device.queue.writeBuffer(slot.uniform, 0, slot.params);
        drawList.push({ bindGroup: slot.bindGroup, dist: entry.dist });
      }
    }

    drawList.sort((a, b) => b.dist - a.dist);
    for (let i = 0; i < drawList.length; i += 1) {
      phenomDrawBindGroups.push(drawList[i]!.bindGroup);
    }
  }

  function writeScene(
    time: number,
    width: number,
    height: number,
    lod: number,
  ): SceneFrame | null {
    if (!system) return null;
    const aspect = width / Math.max(1, height);
    const scene = buildSceneFrame(system, camera, time, aspect, height, lod);
    lastScene = scene;

    sceneParams.set(scene.viewProjection, 0);
    sceneParams[16] = scene.starCenter.x;
    sceneParams[17] = scene.starCenter.y;
    sceneParams[18] = scene.starCenter.z;
    sceneParams[19] = scene.starRadius;
    sceneParams[20] = scene.starColor[0];
    sceneParams[21] = scene.starColor[1];
    sceneParams[22] = scene.starColor[2];
    // The opaque core's radius; the shader uses it both to size the occluding disc and to keep
    // the additive corona from double-brightening it.
    sceneParams[23] = scene.starCoreRadius;

    const basis = cameraBasis(camera.yaw, camera.pitch);
    sceneParams[24] = basis.right.x;
    sceneParams[25] = basis.right.y;
    sceneParams[26] = basis.right.z;
    sceneParams[27] = 0;
    sceneParams[28] = basis.up.x;
    sceneParams[29] = basis.up.y;
    sceneParams[30] = basis.up.z;
    sceneParams[31] = 0;

    sceneParams[32] = time;
    sceneParams[33] = scene.planets.length;
    sceneParams[34] = scene.nearUnits;
    sceneParams[35] = aspect;
    // The one crossfade value every pipeline consumes (issue 04 D4).
    sceneParams[36] = scene.lod;
    sceneParams[37] = height / (2 * Math.tan(FOV_Y_RAD / 2));
    sceneParams[38] = 0;
    sceneParams[39] = 0;
    device.queue.writeBuffer(sceneUniform, 0, sceneParams);

    const count = Math.min(scene.planets.length, MAX_PLANETS);
    instanceData.fill(0);
    // Pixels per display unit at distance 1, so a body's on-screen radius is a division away.
    const focalPx = height / (2 * Math.tan(FOV_Y_RAD / 2));
    for (let index = 0; index < count; index += 1) {
      const planet = scene.planets[index]!;
      const base = index * INSTANCE_FLOATS;
      instanceData[base + 0] = planet.center.x;
      instanceData[base + 1] = planet.center.y;
      instanceData[base + 2] = planet.center.z;
      instanceData[base + 3] = planet.radius;
      instanceData[base + 4] = planet.color[0];
      instanceData[base + 5] = planet.color[1];
      instanceData[base + 6] = planet.color[2];
      instanceData[base + 7] = planet.atmosphere;
      instanceData[base + 8] = planet.tiltRad;
      instanceData[base + 9] = planet.spinRad;
      instanceData[base + 10] = planet.surfaceSeed;
      instanceData[base + 11] = planet.surfaceClass;
      // Detail: how many pixels this world covers. Relief shading scales with it — little at
      // thumbnail size, where it would only add speckle, and full strength at ~42 px of radius.
      const distance = Math.max(1e-9, Math.hypot(planet.center.x, planet.center.y, planet.center.z));
      const radiusPx = (planet.radius / distance) * focalPx;
      instanceData[base + 12] = Math.min(1, Math.max(0, radiusPx / 42));
    }
    if (count > 0) device.queue.writeBuffer(instanceBuffer, 0, instanceData, 0, count * INSTANCE_FLOATS);

    return scene;
  }

  function ensureDepth(width: number, height: number): GPUTextureView {
    if (!depth || !depthViewCached || depth.width !== width || depth.height !== height) {
      depth?.destroy();
      depth = device.createTexture({
        label: 'depth',
        size: [width, height],
        format: DEPTH_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      depthViewCached = depth.createView();
    }
    return depthViewCached;
  }

  function ensureGalaxyHdr(
    width: number,
    height: number,
  ): { texture: GPUTexture; view: GPUTextureView; bindGroup: GPUBindGroup } {
    if (
      !galaxyHdr ||
      !galaxyHdrViewCached ||
      !galaxyHdrBindGroup ||
      galaxyHdr.width !== width ||
      galaxyHdr.height !== height
    ) {
      galaxyHdr?.destroy();
      galaxyHdr = device.createTexture({
        label: 'galaxy hdr',
        size: [width, height],
        format: GALAXY_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      galaxyHdrViewCached = galaxyHdr.createView();
      galaxyHdrBindGroup = device.createBindGroup({
        label: 'galaxy hdr view',
        layout: galaxyCompositeTexLayout,
        entries: [{ binding: 0, resource: galaxyHdrViewCached }],
      });
    }
    return { texture: galaxyHdr, view: galaxyHdrViewCached, bindGroup: galaxyHdrBindGroup };
  }

  function ensureFallbackDepart(): GPUTexture {
    if (!fallbackDepartTex) {
      fallbackDepartTex = device.createTexture({
        label: 'tier mask fallback depart',
        size: [1, 1],
        format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture(
        { texture: fallbackDepartTex },
        new Uint8Array([3, 4, 7, 255]),
        { bytesPerRow: 4 },
        { width: 1, height: 1 },
      );
    }
    return fallbackDepartTex;
  }

  function ensureMaskTargets(
    width: number,
    height: number,
  ): {
    sceneView: GPUTextureView;
    hdrView: GPUTextureView;
    compositeBindGroup: GPUBindGroup;
  } {
    const departSource = departureTex ?? ensureFallbackDepart();
    if (
      !maskSceneTex ||
      !maskHdrTex ||
      !maskSceneViewCached ||
      !maskHdrViewCached ||
      !maskCompositeBindGroup ||
      maskSceneTex.width !== width ||
      maskSceneTex.height !== height ||
      maskCompositeDepartRef !== departSource
    ) {
      maskSceneTex?.destroy();
      maskHdrTex?.destroy();
      maskSceneTex = device.createTexture({
        label: 'tier mask dest scene',
        size: [width, height],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      maskHdrTex = device.createTexture({
        label: 'tier mask hdr',
        size: [width, height],
        format: GALAXY_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      maskSceneViewCached = maskSceneTex.createView();
      maskHdrViewCached = maskHdrTex.createView();
      maskCompositeBindGroup = device.createBindGroup({
        label: 'tier mask composite views',
        layout: maskCompositeTexLayout,
        entries: [
          { binding: 0, resource: maskHdrViewCached },
          { binding: 1, resource: departSource.createView() },
          { binding: 2, resource: maskSceneViewCached },
          { binding: 3, resource: maskSampler },
        ],
      });
      maskCompositeDepartRef = departSource;
    }
    return {
      sceneView: maskSceneViewCached,
      hdrView: maskHdrViewCached,
      compositeBindGroup: maskCompositeBindGroup,
    };
  }

  function writeMaskParams(envelope: MaskEnvelope, width: number, height: number): void {
    let focusU = 0.5;
    let focusV = 0.5;
    if (lastScene) {
      const projected = projectPoint(lastScene.viewProjection, lastScene.starCenter);
      if (
        Number.isFinite(projected.w) &&
        projected.w > 0 &&
        Number.isFinite(projected.x) &&
        Number.isFinite(projected.y)
      ) {
        const u = projected.x * 0.5 + 0.5;
        const v = 0.5 - projected.y * 0.5;
        focusU = Math.min(0.8, Math.max(0.2, u));
        focusV = Math.min(0.8, Math.max(0.2, v));
      }
    }

    const starColor = lastScene?.starColor ?? [1.0, 0.94, 0.86];
    maskParams[0] = width;
    maskParams[1] = height;
    maskParams[2] = width / Math.max(1, height);
    maskParams[3] = seed;

    maskParams[4] = envelope.progress;
    maskParams[5] = envelope.method === 'warp' ? 0 : 1;
    maskParams[6] = envelope.elapsedS;
    maskParams[7] = 0;

    maskParams[8] = envelope.departWeight;
    maskParams[9] = envelope.destWeight;
    maskParams[10] = envelope.effectIntensity;
    maskParams[11] = envelope.departPull;

    maskParams[12] = focusU;
    maskParams[13] = focusV;
    maskParams[14] = envelope.destSettle;
    maskParams[15] = 0;

    maskParams[16] = starColor[0];
    maskParams[17] = starColor[1];
    maskParams[18] = starColor[2];
    maskParams[19] = 0;

    device.queue.writeBuffer(maskUniform, 0, maskParams);
  }

  function encodeMaskPasses(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    hdrView: GPUTextureView,
    compositeBindGroup: GPUBindGroup,
  ): void {
    const hdrPass = encoder.beginRenderPass({
      label: 'tier mask hdr pass',
      colorAttachments: [
        {
          view: hdrView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    hdrPass.setPipeline(maskHdrPipeline);
    hdrPass.setBindGroup(0, maskBindGroup);
    hdrPass.draw(3);
    hdrPass.end();

    const compositePass = encoder.beginRenderPass({
      label: 'tier mask composite pass',
      colorAttachments: [
        {
          view: targetView,
          clearValue: { r: 0.012, g: 0.016, b: 0.028, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    compositePass.setPipeline(maskCompositePipeline);
    compositePass.setBindGroup(0, maskBindGroup);
    compositePass.setBindGroup(1, compositeBindGroup);
    compositePass.draw(3);
    compositePass.end();
  }

  function encodePass(
    encoder: GPUCommandEncoder,
    view: GPUTextureView,
    depthView: GPUTextureView,
    hdrView: GPUTextureView | null,
    hdrBindGroup: GPUBindGroup | null,
    useTimestamps: boolean = false,
  ): void {
    const hasHome = Boolean(lastGalaxy && lastGalaxy.count > 0);
    const hasField = Boolean(lastField && lastField.count > 0);
    const hasV2 = Boolean(lastV2Bodies && lastV2Bodies.count > 0);
    const hasHdrPass = Boolean(hdrView && (hasHome || hasField || hasV2));

    if (hasHdrPass && hdrView) {
      const hdrPass = encoder.beginRenderPass({
        label: 'galaxy hdr pass',
        colorAttachments: [
          {
            view: hdrView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
        ...(useTimestamps && timestampQuerySet
          ? {
              timestampWrites: {
                querySet: timestampQuerySet,
                beginningOfPassWriteIndex: 0,
                endOfPassWriteIndex: 1,
              },
            }
          : {}),
      });

      if (hasV2) {
        hdrPass.setPipeline(galaxyBodyPipeline);
        hdrPass.setBindGroup(0, v2BodyBindGroup);
        hdrPass.setVertexBuffer(0, v2BodyBuffer);
        hdrPass.draw(6, lastV2Bodies!.count);
        frameDrawCalls += 1;
      }

      if (hasHome) {
        hdrPass.setPipeline(galaxyPipeline);
        hdrPass.setBindGroup(0, galaxyBindGroup);
        hdrPass.setVertexBuffer(0, galaxyInstanceBuffer);
        hdrPass.draw(6, lastGalaxy!.count);
        frameDrawCalls += 1;
      }

      if (hasField) {
        hdrPass.setPipeline(galaxyPipeline);
        hdrPass.setBindGroup(0, fieldBindGroup);
        hdrPass.setVertexBuffer(0, fieldInstanceBuffer);
        hdrPass.draw(6, lastField!.count);
        frameDrawCalls += 1;
      }
      hdrPass.end();
    }

    const pass = encoder.beginRenderPass({
      label: 'stage0 pass',
      colorAttachments: [
        {
          view,
          clearValue: { r: 0.012, g: 0.016, b: 0.028, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      // Reverse-Z: clear to 0 (infinity) and keep what is nearer.
      depthStencilAttachment: {
        view: depthView,
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
      ...(useTimestamps && timestampQuerySet
        ? {
            timestampWrites: {
              querySet: timestampQuerySet,
              beginningOfPassWriteIndex: 2,
              endOfPassWriteIndex: 3,
            },
          }
        : {}),
    });

    pass.setPipeline(skyPipeline);
    pass.setBindGroup(0, skyBindGroup);
    pass.draw(3);
    frameDrawCalls += 1;

    // Composite the tone-mapped galaxy HDR buffer additively over the sky before the orrery.
    if (
      hdrBindGroup &&
      (lastGalaxy?.count ?? 0) + (lastField?.count ?? 0) + (lastV2Bodies?.count ?? 0) > 0
    ) {
      pass.setPipeline(galaxyCompositePipeline);
      pass.setBindGroup(0, galaxyBindGroup);
      pass.setBindGroup(1, hdrBindGroup);
      pass.draw(3);
      frameDrawCalls += 1;
    }

    if (phenomDrawBindGroups.length > 0 && !options.precision) {
      pass.setPipeline(phenomenonPipeline);
      for (const bindGroup of phenomDrawBindGroups) {
        pass.setBindGroup(0, bindGroup);
        pass.draw(6);
        frameDrawCalls += 1;
      }
    }

    if (system && lastScene) {
      // Orbits first, so the star's glare sits over them and the planets occlude both.
      if (orbitVertexCount > 0) {
        pass.setPipeline(orbitPipeline);
        pass.setBindGroup(0, sceneBindGroup);
        pass.setVertexBuffer(0, orbitBuffer);
        pass.draw(orbitVertexCount);
        frameDrawCalls += 1;
      }

      // The opaque core first: it writes depth, so it is the star's occluder. The additive
      // corona is drawn second and skips the core's radius in the fragment shader.
      pass.setPipeline(starCorePipeline);
      pass.setBindGroup(0, sceneBindGroup);
      pass.draw(6);
      frameDrawCalls += 1;

      pass.setPipeline(starPipeline);
      pass.setBindGroup(0, sceneBindGroup);
      pass.draw(6);
      frameDrawCalls += 1;

      pass.setPipeline(planetPipeline);
      pass.setBindGroup(0, sceneBindGroup);
      pass.setVertexBuffer(0, sphereVertexBuffer);
      pass.setIndexBuffer(sphereIndexBuffer, 'uint16');
      pass.setVertexBuffer(1, instanceBuffer);
      pass.drawIndexed(sphere.indexCount, Math.min(lastScene.planets.length, MAX_PLANETS));
      frameDrawCalls += 1;
    }

    pass.end();
  }

  function resize(): void {
    const dpr = renderPixelRatio();
    const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
  }

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas);
  window.addEventListener('resize', resize);
  resize();

  async function reloadSky(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      const next = await buildSkyPipeline(device, format, source);
      if (disposed || token !== reloadToken) return;
      skyPipeline = next;
      skyBindGroup = createBindGroup(device, skyPipeline, uniformBuffer);
      generation += 1;
      options.onPipeline(generation, null);
      console.info(`[ugb] stage0 rebuilt → pipeline generation ${generation}`);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ugb] stage0 rebuild failed; previous pipeline is still live.\n${message}`);
      options.onPipeline(generation, message);
    }
  }

  async function reloadScene(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      const module = await compileModule(device, 'scene', noiseSource + source);
      const nextPlanet = await buildPlanetPipeline(device, format, module, scenePipelineLayout);
      const nextStar = await buildStarPipeline(device, format, module, scenePipelineLayout);
      const nextStarCore = await buildStarCorePipeline(device, format, module, scenePipelineLayout);
      const nextOrbit = await buildOrbitPipeline(device, format, module, scenePipelineLayout);
      if (disposed || token !== reloadToken) return;
      planetPipeline = nextPlanet;
      starPipeline = nextStar;
      starCorePipeline = nextStarCore;
      orbitPipeline = nextOrbit;
      generation += 1;
      options.onPipeline(generation, null);
      console.info(`[ugb] scene rebuilt → pipeline generation ${generation}`);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ugb] scene rebuild failed; previous pipeline is still live.\n${message}`);
      options.onPipeline(generation, message);
    }
  }

  async function reloadGalaxy(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      const next = await buildGalaxyPipelines(
        device,
        format,
        source,
        galaxyPipelineLayout,
        galaxyCompositePipelineLayout,
      );
      if (disposed || token !== reloadToken) return;
      galaxyPipeline = next.galaxyPipeline;
      galaxyCompositePipeline = next.galaxyCompositePipeline;
      generation += 1;
      options.onPipeline(generation, null);
      console.info(`[ugb] galaxy rebuilt → pipeline generation ${generation}`);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ugb] galaxy rebuild failed; previous pipeline is still live.\n${message}`);
      options.onPipeline(generation, message);
    }
  }

  async function reloadMask(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      const next = await buildTierMaskPipelines(
        device,
        format,
        source,
        maskHdrPipelineLayout,
        maskCompositePipelineLayout,
      );
      if (disposed || token !== reloadToken) return;
      maskHdrPipeline = next.maskHdrPipeline;
      maskCompositePipeline = next.maskCompositePipeline;
      generation += 1;
      options.onPipeline(generation, null);
      console.info(`[ugb] tier-mask rebuilt → pipeline generation ${generation}`);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ugb] tier-mask rebuild failed; previous pipeline is still live.\n${message}`);
      options.onPipeline(generation, message);
    }
  }

  async function reloadBody(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      const next = await buildGalaxyBodyPipeline(
        device,
        noiseSource + source,
        galaxyPipelineLayout,
      );
      if (disposed || token !== reloadToken) return;
      galaxyBodyPipeline = next;
      generation += 1;
      options.onPipeline(generation, null);
      console.info(`[ugb] galaxy-body rebuilt → pipeline generation ${generation}`);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ugb] galaxy-body rebuild failed; previous pipeline is still live.\n${message}`);
      options.onPipeline(generation, message);
    }
  }

  async function reloadPhenomenon(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      const next = await buildPhenomenonPipeline(
        device,
        format,
        noiseSource + source,
        phenomenonPipelineLayout,
      );
      if (disposed || token !== reloadToken) return;
      phenomenonPipeline = next;
      generation += 1;
      options.onPipeline(generation, null);
      console.info(`[ugb] phenomenon rebuilt → pipeline generation ${generation}`);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ugb] phenomenon rebuild failed; previous pipeline is still live.\n${message}`);
      options.onPipeline(generation, message);
    }
  }

  activeReload = {
    sky: reloadSky,
    scene: reloadScene,
    galaxy: reloadGalaxy,
    body: reloadBody,
    phenomenon: reloadPhenomenon,
    mask: reloadMask,
  };

  function render(now: number): void {
    if (disposed) return;
    raf = requestAnimationFrame(render);

    const frameStart = performance.now();
    let frameDeltaMs = 0;

    // Frame-time watchdog (issue 04 D6): a sustained long frame costs the rich tier instead of
    // stalling into a TDR. The EMA ignores the one huge gap a backgrounded tab produces.
    if (lastFrameAt > 0) {
      const delta = now - lastFrameAt;
      if (delta > 0 && delta < 500) {
        frameDeltaMs = delta;
        frameMsEma = frameMsEma === 0 ? delta : frameMsEma * 0.9 + delta * 0.1;
      }
    }
    lastFrameAt = now;
    if (frameMsEma > WATCHDOG_FRAME_MS) longFrameCount += 1;
    else longFrameCount = 0;
    const dropped = nextQualityTier(qualityTier, frameMsEma, longFrameCount);
    if (dropped) {
      qualityTier = dropped;
      longFrameCount = 0;
      // Force the next frame to repack at the smaller, prefix-only count.
      lastGalaxyKey = '';
      options.onTierDrop?.(dropped);
    }

    if (debugSlowFrames > 0) {
      // Debug evidence only: make this frame cost ~45 ms so the watchdog has something to see.
      const until = performance.now() + 45;
      while (performance.now() < until) {
        // busy-wait, deliberately
      }
      debugSlowFrames -= 1;
    }

    frameGalaxyRepacked = false;
    frameV2SkyQueried = false;
    frameV2BodiesRepacked = false;
    frameDrawCalls = 0;

    const time = options.getTime();
    writeParams(time, canvas.width, canvas.height);

    const t0 = performance.now();
    const galaxyFrame = writeGalaxy(time, canvas.width, canvas.height);
    const t1 = performance.now();
    const fieldFrame = writeField(time, canvas.width, canvas.height);
    const t2 = performance.now();
    const v2Bodies = writeV2Bodies(time, canvas.width, canvas.height, galaxyFrame);
    const t3 = performance.now();
    writePhenomenon(time, canvas.width, canvas.height);
    const t4 = performance.now();
    writeScene(time, canvas.width, canvas.height, galaxyFrame?.lod ?? 0);
    const t5 = performance.now();

    const encoder = device.createCommandEncoder({ label: 'stage0 frame' });
    const depthView = ensureDepth(canvas.width, canvas.height);
    const hdrCount =
      (galaxyFrame?.count ?? 0) + (fieldFrame?.count ?? 0) + (v2Bodies?.count ?? 0);
    const hdr = hdrCount > 0 ? ensureGalaxyHdr(canvas.width, canvas.height) : null;
    const swapchainView = context.getCurrentTexture().createView();
    const maskEnv = maskController ? maskController.sample(now) : null;

    let tsSlot: { buffer: GPUBuffer; state: 'idle' | 'pending' } | null = null;
    if (timestampQuerySet && timestampResolveBuffer && !maskEnv) {
      for (const slot of timestampReadbackSlots) {
        if (slot.state === 'idle') {
          tsSlot = slot;
          break;
        }
      }
    }
    const useTimestamps = tsSlot !== null;

    if (maskEnv) {
      const maskTargets = ensureMaskTargets(canvas.width, canvas.height);
      writeMaskParams(maskEnv, canvas.width, canvas.height);
      encodePass(
        encoder,
        maskTargets.sceneView,
        depthView,
        hdr ? hdr.view : null,
        hdr ? hdr.bindGroup : null,
        false,
      );
      encodeMaskPasses(encoder, swapchainView, maskTargets.hdrView, maskTargets.compositeBindGroup);
      frameDrawCalls += 2;
    } else {
      encodePass(
        encoder,
        swapchainView,
        depthView,
        hdr ? hdr.view : null,
        hdr ? hdr.bindGroup : null,
        useTimestamps,
      );
    }

    if (useTimestamps && tsSlot && timestampQuerySet && timestampResolveBuffer) {
      encoder.resolveQuerySet(timestampQuerySet, 0, 4, timestampResolveBuffer, 0);
      encoder.copyBufferToBuffer(timestampResolveBuffer, 0, tsSlot.buffer, 0, 4 * 8);
    }

    device.queue.submit([encoder.finish()]);
    const t6 = performance.now();

    if (useTimestamps && tsSlot) {
      const activeSlot = tsSlot;
      activeSlot.state = 'pending';
      const hadHdrPass = hdrCount > 0;
      void activeSlot.buffer
        .mapAsync(GPUMapMode.READ)
        .then(() => {
          if (disposed) return;
          const stamps = new BigUint64Array(activeSlot.buffer.getMappedRange());
          const hdrNs = hadHdrPass && stamps[1]! >= stamps[0]! ? stamps[1]! - stamps[0]! : 0n;
          const mainNs = stamps[3]! >= stamps[2]! ? stamps[3]! - stamps[2]! : 0n;
          activeSlot.buffer.unmap();
          const hdrMs = hadHdrPass && hdrNs > 0n && hdrNs < 2_000_000_000n ? Number(hdrNs) / 1e6 : null;
          const mainMs = mainNs > 0n && mainNs < 2_000_000_000n ? Number(mainNs) / 1e6 : null;
          perf.recordGpuPassMs(hdrMs, mainMs);
        })
        .catch(() => {
          // Ignore map rejections during teardown or device loss.
        })
        .finally(() => {
          activeSlot.state = 'idle';
        });
    }

    frame += 1;
    if (frame === 1) options.onFirstFrame();

    framesSinceStats += 1;
    const elapsed = now - lastStatsAt;
    if (elapsed >= 250) {
      fps = (framesSinceStats * 1000) / elapsed;
      framesSinceStats = 0;
      lastStatsAt = now;
      options.onStats({ fps, time, frame });
    }

    perf.recordFrame({
      frameDeltaMs,
      cpuFrameMs: t6 - frameStart,
      writeGalaxyMs: t1 - t0,
      writeFieldMs: t2 - t1,
      writeV2BodiesMs: t3 - t2,
      writePhenomenonMs: t4 - t3,
      writeSceneMs: t5 - t4,
      encodeSubmitMs: t6 - t5,
      galaxyRepacked: frameGalaxyRepacked,
      v2SkyQueried: frameV2SkyQueried,
      v2BodiesRepacked: frameV2BodiesRepacked,
      galaxyInstances: galaxyFrame?.count ?? 0,
      fieldInstances: fieldFrame?.count ?? 0,
      v2BodyInstances: v2Bodies?.count ?? 0,
      phenomenaDrawn: options.precision ? 0 : phenomDrawBindGroups.length,
      drawCalls: frameDrawCalls,
      viewportWidth: canvas.width,
      viewportHeight: canvas.height,
      dpr: renderPixelRatio(),
      tier: qualityTier,
      fps,
    });
  }

  function precisionReportAt(): PrecisionReport | null {
    const probe = options.precision;
    if (!probe) return null;
    return precisionReport(probe, canvas.clientWidth, canvas.clientHeight);
  }

  async function sampleFrame(): Promise<RenderSample> {
    if (disposed) throw new Error('The renderer has been disposed.');

    const width = Math.max(1, Math.min(canvas.width, SAMPLE_WIDTH));
    const height = Math.max(1, Math.round((width * canvas.height) / Math.max(1, canvas.width)));
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;

    // Every resource is created inside the try: a failure anywhere below (a lost device, a
    // validation error in encodePass or submit) then still reaches the finally and releases
    // whatever had already been allocated.
    let texture: GPUTexture | undefined;
    let sampleDepth: GPUTexture | undefined;
    let sampleGalaxyHdr: GPUTexture | undefined;
    let sampleMaskScene: GPUTexture | undefined;
    let sampleMaskHdr: GPUTexture | undefined;
    let readback: GPUBuffer | undefined;

    try {
      texture = device.createTexture({
        label: 'stage0 sample',
        size: [width, height],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      sampleDepth = device.createTexture({
        label: 'sample depth',
        size: [width, height],
        format: DEPTH_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      sampleGalaxyHdr = device.createTexture({
        label: 'sample galaxy hdr',
        size: [width, height],
        format: GALAXY_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      const sampleGalaxyBindGroup = device.createBindGroup({
        label: 'sample galaxy hdr view',
        layout: galaxyCompositeTexLayout,
        entries: [{ binding: 0, resource: sampleGalaxyHdr.createView() }],
      });
      readback = device.createBuffer({
        label: 'stage0 readback',
        size: bytesPerRow * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });

      const encoder = device.createCommandEncoder({ label: 'stage0 sample' });
      const time = options.getTime();
      writeParams(time, width, height);
      const galaxyFrame = writeGalaxy(time, width, height);
      writeField(time, width, height);
      writeV2Bodies(time, width, height, galaxyFrame);
      writePhenomenon(time, width, height);
      writeScene(time, width, height, galaxyFrame?.lod ?? 0);

      const maskEnv = maskController ? maskController.peek(performance.now()) : null;
      if (maskEnv) {
        sampleMaskScene = device.createTexture({
          label: 'sample tier mask scene',
          size: [width, height],
          format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        sampleMaskHdr = device.createTexture({
          label: 'sample tier mask hdr',
          size: [width, height],
          format: GALAXY_HDR_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        const departSource = departureTex ?? ensureFallbackDepart();
        const sampleMaskBindGroup = device.createBindGroup({
          label: 'sample tier mask views',
          layout: maskCompositeTexLayout,
          entries: [
            { binding: 0, resource: sampleMaskHdr.createView() },
            { binding: 1, resource: departSource.createView() },
            { binding: 2, resource: sampleMaskScene.createView() },
            { binding: 3, resource: maskSampler },
          ],
        });
        writeMaskParams(maskEnv, width, height);
        encodePass(
          encoder,
          sampleMaskScene.createView(),
          sampleDepth.createView(),
          sampleGalaxyHdr.createView(),
          sampleGalaxyBindGroup,
        );
        encodeMaskPasses(
          encoder,
          texture.createView(),
          sampleMaskHdr.createView(),
          sampleMaskBindGroup,
        );
      } else {
        encodePass(
          encoder,
          texture.createView(),
          sampleDepth.createView(),
          sampleGalaxyHdr.createView(),
          sampleGalaxyBindGroup,
        );
      }
      encoder.copyTextureToBuffer(
        { texture },
        { buffer: readback, bytesPerRow },
        { width, height },
      );
      device.queue.submit([encoder.finish()]);

      await readback.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(readback.getMappedRange());
      const bgra = format.startsWith('bgra');

      let sum = 0;
      let sumSquares = 0;
      let samples = 0;
      for (let y = 0; y < height; y += 1) {
        const rowStart = y * bytesPerRow;
        for (let x = 0; x < width; x += 1) {
          const offset = rowStart + x * 4;
          const c0 = bytes[offset] ?? 0;
          const c1 = bytes[offset + 1] ?? 0;
          const c2 = bytes[offset + 2] ?? 0;
          const red = bgra ? c2 : c0;
          const blue = bgra ? c0 : c2;
          const luminance = (red * 0.2126 + c1 * 0.7152 + blue * 0.0722) / 255;
          sum += luminance;
          sumSquares += luminance * luminance;
          samples += 1;
        }
      }

      const mean = samples > 0 ? sum / samples : 0;
      const variance = samples > 0 ? Math.max(0, sumSquares / samples - mean * mean) : 0;
      return { mean, stdev: Math.sqrt(variance), samples };
    } finally {
      readback?.unmap();
      readback?.destroy();
      texture?.destroy();
      sampleDepth?.destroy();
      sampleGalaxyHdr?.destroy();
      sampleMaskScene?.destroy();
      sampleMaskHdr?.destroy();
    }
  }

  async function captureFramePixels(
    maxWidth: number = 1920,
  ): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> {
    if (disposed) throw new Error('The renderer has been disposed.');

    const srcWidth = Math.max(1, canvas.width);
    const srcHeight = Math.max(1, canvas.height);
    const width = Math.max(1, Math.min(srcWidth, Math.round(maxWidth)));
    const height = Math.max(1, Math.round((width * srcHeight) / srcWidth));
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;

    let texture: GPUTexture | undefined;
    let capDepth: GPUTexture | undefined;
    let capGalaxyHdr: GPUTexture | undefined;
    let capMaskScene: GPUTexture | undefined;
    let capMaskHdr: GPUTexture | undefined;
    let readback: GPUBuffer | undefined;

    try {
      texture = device.createTexture({
        label: 'capture frame target',
        size: [width, height],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      capDepth = device.createTexture({
        label: 'capture depth',
        size: [width, height],
        format: DEPTH_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      capGalaxyHdr = device.createTexture({
        label: 'capture galaxy hdr',
        size: [width, height],
        format: GALAXY_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      const capGalaxyBindGroup = device.createBindGroup({
        label: 'capture galaxy hdr view',
        layout: galaxyCompositeTexLayout,
        entries: [{ binding: 0, resource: capGalaxyHdr.createView() }],
      });
      readback = device.createBuffer({
        label: 'capture pixel readback',
        size: bytesPerRow * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });

      const encoder = device.createCommandEncoder({ label: 'capture frame pixels' });
      const time = options.getTime();
      writeParams(time, width, height);
      const galaxyFrame = writeGalaxy(time, width, height);
      writeField(time, width, height);
      writeV2Bodies(time, width, height, galaxyFrame);
      writePhenomenon(time, width, height);
      writeScene(time, width, height, galaxyFrame?.lod ?? 0);

      const maskEnv = maskController ? maskController.peek(performance.now()) : null;
      if (maskEnv) {
        capMaskScene = device.createTexture({
          label: 'capture mask scene',
          size: [width, height],
          format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        capMaskHdr = device.createTexture({
          label: 'capture mask hdr',
          size: [width, height],
          format: GALAXY_HDR_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        const departSource = departureTex ?? ensureFallbackDepart();
        const capMaskBindGroup = device.createBindGroup({
          label: 'capture mask views',
          layout: maskCompositeTexLayout,
          entries: [
            { binding: 0, resource: capMaskHdr.createView() },
            { binding: 1, resource: departSource.createView() },
            { binding: 2, resource: capMaskScene.createView() },
            { binding: 3, resource: maskSampler },
          ],
        });
        writeMaskParams(maskEnv, width, height);
        encodePass(
          encoder,
          capMaskScene.createView(),
          capDepth.createView(),
          capGalaxyHdr.createView(),
          capGalaxyBindGroup,
        );
        encodeMaskPasses(
          encoder,
          texture.createView(),
          capMaskHdr.createView(),
          capMaskBindGroup,
        );
      } else {
        encodePass(
          encoder,
          texture.createView(),
          capDepth.createView(),
          capGalaxyHdr.createView(),
          capGalaxyBindGroup,
        );
      }
      encoder.copyTextureToBuffer(
        { texture },
        { buffer: readback, bytesPerRow },
        { width, height },
      );
      device.queue.submit([encoder.finish()]);

      await readback.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(readback.getMappedRange());
      const bgra = format.startsWith('bgra');
      const rgba = new Uint8ClampedArray(width * height * 4);

      for (let y = 0; y < height; y += 1) {
        const srcRow = y * bytesPerRow;
        const dstRow = y * width * 4;
        for (let x = 0; x < width; x += 1) {
          const s = srcRow + x * 4;
          const d = dstRow + x * 4;
          if (bgra) {
            rgba[d + 0] = bytes[s + 2] ?? 0;
            rgba[d + 1] = bytes[s + 1] ?? 0;
            rgba[d + 2] = bytes[s + 0] ?? 0;
          } else {
            rgba[d + 0] = bytes[s + 0] ?? 0;
            rgba[d + 1] = bytes[s + 1] ?? 0;
            rgba[d + 2] = bytes[s + 2] ?? 0;
          }
          rgba[d + 3] = 255;
        }
      }

      return { width, height, rgba };
    } finally {
      readback?.unmap();
      readback?.destroy();
      texture?.destroy();
      capDepth?.destroy();
      capGalaxyHdr?.destroy();
      capMaskScene?.destroy();
      capMaskHdr?.destroy();
    }
  }

  function captureSnapshot(): FrameSnapshot | null {
    if (disposed || canvas.width <= 0 || canvas.height <= 0) return null;
    const width = canvas.width;
    const height = canvas.height;
    const snapshotTex = device.createTexture({
      label: 'departure snapshot',
      size: [width, height],
      format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    try {
      const encoder = device.createCommandEncoder({ label: 'capture departure snapshot' });
      const time = options.getTime();
      writeParams(time, width, height);
      const galaxyFrame = writeGalaxy(time, width, height);
      const fieldFrame = writeField(time, width, height);
      const v2Bodies = writeV2Bodies(time, width, height, galaxyFrame);
      writePhenomenon(time, width, height);
      writeScene(time, width, height, galaxyFrame?.lod ?? 0);
      const depthView = ensureDepth(width, height);
      const hdr =
        (galaxyFrame?.count ?? 0) + (fieldFrame?.count ?? 0) + (v2Bodies?.count ?? 0) > 0
          ? ensureGalaxyHdr(width, height)
          : null;
      encodePass(
        encoder,
        snapshotTex.createView(),
        depthView,
        hdr ? hdr.view : null,
        hdr ? hdr.bindGroup : null,
      );
      device.queue.submit([encoder.finish()]);
      return {
        texture: snapshotTex,
        width,
        height,
        deviceId: options.deviceId ?? '',
      };
    } catch (error) {
      snapshotTex.destroy();
      throw error;
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    resizeObserver.disconnect();
    window.removeEventListener('resize', resize);
    depth?.destroy();
    galaxyHdr?.destroy();
    maskSceneTex?.destroy();
    maskHdrTex?.destroy();
    fallbackDepartTex?.destroy();
    releaseDepartureTex();
    uniformBuffer.destroy();
    sceneUniform.destroy();
    galaxyUniform.destroy();
    fieldUniform.destroy();
    v2BodyUniform.destroy();
    phenomenonUniform.destroy();
    for (const slot of nearbyPhenomSlots) {
      slot.uniform.destroy();
    }
    maskUniform.destroy();
    galaxyInstanceBuffer.destroy();
    fieldInstanceBuffer.destroy();
    v2BodyBuffer.destroy();
    sphereVertexBuffer.destroy();
    sphereIndexBuffer.destroy();
    instanceBuffer.destroy();
    orbitBuffer.destroy();
    timestampQuerySet?.destroy();
    timestampResolveBuffer?.destroy();
    for (const slot of timestampReadbackSlots) {
      slot.buffer.destroy();
    }
    if (activeReload && activeReload.sky === reloadSky) activeReload = null;
  }

  options.onReadyToPresent?.();
  raf = requestAnimationFrame(render);

  return {
    get frame() {
      return frame;
    },
    get pipelineGeneration() {
      return generation;
    },
    get fps() {
      return fps;
    },
    get galaxyTier() {
      return qualityTier;
    },
    precisionReport: precisionReportAt,
    sceneFrame: () => lastScene,
    galaxyFrame: () => lastGalaxy,
    fieldHits: () => lastField?.hits ?? [],
    v2FieldHits: () => lastV2Bodies?.hits ?? [],
    fieldReport() {
      const selection = lastFieldSelection;
      const frame = lastField;
      if (!selection || !frame) return null;
      return summarizeField(selection, frame.count);
    },
    forceSlowFrames(frames: number) {
      debugSlowFrames = Math.max(0, Math.floor(frames));
    },
    perfStats: () => perf.snapshot(),
    resetPerf: () => perf.reset(),
    setPhenomenonOpacity(opacity: number) {
      phenomenonOpacity = Math.max(0, Math.min(1, opacity));
    },
    setApproachTarget(target) {
      nearbyPhenomena = target ? [target] : [];
    },
    setNearbyPhenomena(targets) {
      nearbyPhenomena = targets;
    },
    sampleFrame,
    captureFramePixels,
    captureSnapshot,
    interruptMask() {
      maskController?.interrupt();
    },
    isMaskActive() {
      return maskController?.active ?? false;
    },
    dispose,
  };
}

function buildOrbitVertices(system: StarSystem): Float32Array {
  const rings = system.planets.map((planet) =>
    createOrbitRing(displayOrbitRadius(planet, system), ORBIT_SEGMENTS),
  );
  const total = rings.reduce((sum, ring) => sum + ring.length, 0);
  const data = new Float32Array(total);
  let offset = 0;
  for (const ring of rings) {
    data.set(ring, offset);
    offset += ring.length;
  }
  return data;
}

function createBindGroup(
  device: GPUDevice,
  pipeline: GPURenderPipeline,
  uniformBuffer: GPUBuffer,
): GPUBindGroup {
  return device.createBindGroup({
    label: 'stage0 params',
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });
}

async function compileModule(
  device: GPUDevice,
  label: string,
  source: string,
): Promise<GPUShaderModule> {
  device.pushErrorScope('validation');
  const module = device.createShaderModule({ label, code: source });
  const moduleError = await device.popErrorScope();
  if (moduleError) throw new Error(`WGSL compilation failed:\n${moduleError.message}`);

  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((message) => message.type === 'error');
  if (errors.length > 0) {
    const detail = errors
      .map((message) => `line ${message.lineNum}:${message.linePos} — ${message.message}`)
      .join('\n');
    throw new Error(`WGSL compilation failed:\n${detail}`);
  }
  return module;
}

async function guardPipeline(
  device: GPUDevice,
  what: string,
  build: () => Promise<GPURenderPipeline>,
): Promise<GPURenderPipeline> {
  device.pushErrorScope('validation');
  try {
    const pipeline = await build();
    const error = await device.popErrorScope();
    if (error) throw new Error(`Pipeline creation failed (${what}):\n${error.message}`);
    return pipeline;
  } catch (error) {
    await device.popErrorScope().catch(() => null);
    throw error;
  }
}

async function buildSkyPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  source: string,
): Promise<GPURenderPipeline> {
  const module = await compileModule(device, 'stage0', noiseSource + source);
  return guardPipeline(device, 'sky', () =>
    device.createRenderPipelineAsync({
      label: 'stage0',
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
      // The sky is behind everything: it writes no depth, and tests nothing.
      depthStencil: {
        format: DEPTH_FORMAT,
        depthWriteEnabled: false,
        depthCompare: 'always',
      },
    }),
  );
}

/**
 * One instanced additive pass for the whole galaxy. There is no vertex buffer: the six corners
 * are generated in the shader from the camera basis, and each instance carries only a
 * camera-relative centre, a world-space radius and a colour/reveal. The pass writes no depth and
 * tests none, because it is behind the orrery and is drawn before it.
 */
/**
 * Two-stage galaxy pass: accumulate instanced additive impostors into an `rgba16float` HDR
 * texture, then composite additively onto the swapchain through a soft-shoulder tone curve.
 */
async function buildGalaxyPipelines(
  device: GPUDevice,
  format: GPUTextureFormat,
  source: string,
  layout: GPUPipelineLayout,
  compositeLayout: GPUPipelineLayout,
): Promise<{ galaxyPipeline: GPURenderPipeline; galaxyCompositePipeline: GPURenderPipeline }> {
  const module = await compileModule(device, 'galaxy', source);
  const galaxyPipeline = await guardPipeline(device, 'galaxy', () =>
    device.createRenderPipelineAsync({
      label: 'galaxy impostors',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_star',
        buffers: [
          {
            arrayStride: GALAXY_INSTANCE_FLOATS * 4,
            stepMode: 'instance',
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 3 * 4, format: 'float32' },
              { shaderLocation: 2, offset: 4 * 4, format: 'float32x4' },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_star',
        targets: [
          {
            format: GALAXY_HDR_FORMAT,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }),
  );
  const galaxyCompositePipeline = await guardPipeline(device, 'galaxy composite', () =>
    device.createRenderPipelineAsync({
      label: 'galaxy composite',
      layout: compositeLayout,
      vertex: { module, entryPoint: 'vs_composite' },
      fragment: {
        module,
        entryPoint: 'fs_composite',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'always' },
    }),
  );
  return { galaxyPipeline, galaxyCompositePipeline };
}

async function buildGalaxyBodyPipeline(
  device: GPUDevice,
  source: string,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  const module = await compileModule(device, 'galaxy body', source);
  return guardPipeline(device, 'galaxy body', () =>
    device.createRenderPipelineAsync({
      label: 'galaxy body',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_body',
        buffers: [
          {
            arrayStride: BODY_INSTANCE_FLOATS * 4,
            stepMode: 'instance',
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x4' },
              { shaderLocation: 1, offset: 4 * 4, format: 'float32x4' },
              { shaderLocation: 2, offset: 8 * 4, format: 'float32x4' },
              { shaderLocation: 3, offset: 12 * 4, format: 'float32x4' },
              { shaderLocation: 4, offset: 16 * 4, format: 'float32x4' },
              { shaderLocation: 5, offset: 20 * 4, format: 'float32x4' },
              { shaderLocation: 6, offset: 24 * 4, format: 'float32x4' },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_body',
        targets: [
          {
            format: GALAXY_HDR_FORMAT,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }),
  );
}

async function buildPhenomenonPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  source: string,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  const module = await compileModule(device, 'phenomenon', source);
  return guardPipeline(device, 'phenomenon', () =>
    device.createRenderPipelineAsync({
      label: 'v2 phenomenon',
      layout,
      vertex: { module, entryPoint: 'vs_phenomenon' },
      fragment: {
        module,
        entryPoint: 'fs_phenomenon',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'always' },
    }),
  );
}

async function buildPlanetPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'planet', () =>
    device.createRenderPipelineAsync({
      label: 'planet',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_planet',
        buffers: [
          {
            arrayStride: 6 * 4,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 3 * 4, format: 'float32x3' },
            ],
          },
          {
            arrayStride: INSTANCE_FLOATS * 4,
            stepMode: 'instance',
            attributes: [
              { shaderLocation: 2, offset: 0, format: 'float32x4' },
              { shaderLocation: 3, offset: 4 * 4, format: 'float32x4' },
              { shaderLocation: 4, offset: 8 * 4, format: 'float32x4' },
              { shaderLocation: 5, offset: 12 * 4, format: 'float32x4' },
            ],
          },
        ],
      },
      fragment: { module, entryPoint: 'fs_planet', targets: [{ format, blend: ALPHA_BLEND }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      // Reverse-Z: nearer means a larger depth value.
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'greater' },
    }),
  );
}

async function buildStarPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'star', () =>
    device.createRenderPipelineAsync({
      label: 'star corona',
      layout,
      vertex: { module, entryPoint: 'vs_star' },
      fragment: {
        module,
        entryPoint: 'fs_star',
        targets: [
          {
            format,
            // Additive: the corona is glare. The opaque part is the core pass below.
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'always' },
    }),
  );
}

/**
 * The star's opaque core. It is drawn before the corona and the planets, and it is the only part
 * of the star that touches the depth buffer — that is what stops a planet behind the sun from
 * painting over it. It is deliberately a smaller quad than the glare: a depth-writing billboard
 * at the full glare radius would also clip anything nearer than the star's plane, and the dim
 * outer halo is not opaque to begin with.
 */
async function buildStarCorePipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'star core', () =>
    device.createRenderPipelineAsync({
      label: 'star core',
      layout,
      vertex: { module, entryPoint: 'vs_star_core' },
      fragment: { module, entryPoint: 'fs_star_core', targets: [{ format, blend: ALPHA_BLEND }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'greater' },
    }),
  );
}

async function buildOrbitPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'orbit', () =>
    device.createRenderPipelineAsync({
      label: 'orbit',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_orbit',
        buffers: [
          {
            arrayStride: 4 * 4,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              // The ring's radius, for the "is the eye outside this ring?" test.
              { shaderLocation: 1, offset: 3 * 4, format: 'float32' },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_orbit',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'line-list' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
    }),
  );
}

async function buildTierMaskPipelines(
  device: GPUDevice,
  format: GPUTextureFormat,
  source: string,
  hdrLayout: GPUPipelineLayout,
  compositeLayout: GPUPipelineLayout,
): Promise<{ maskHdrPipeline: GPURenderPipeline; maskCompositePipeline: GPURenderPipeline }> {
  const module = await compileModule(device, 'tier-mask', noiseSource + source);
  const maskHdrPipeline = await guardPipeline(device, 'tier mask hdr', () =>
    device.createRenderPipelineAsync({
      label: 'tier mask hdr',
      layout: hdrLayout,
      vertex: { module, entryPoint: 'vs_mask' },
      fragment: {
        module,
        entryPoint: 'fs_mask_hdr',
        targets: [{ format: GALAXY_HDR_FORMAT }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }),
  );
  const maskCompositePipeline = await guardPipeline(device, 'tier mask composite', () =>
    device.createRenderPipelineAsync({
      label: 'tier mask composite',
      layout: compositeLayout,
      vertex: { module, entryPoint: 'vs_mask' },
      fragment: {
        module,
        entryPoint: 'fs_mask_composite',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }),
  );
  return { maskHdrPipeline, maskCompositePipeline };
}

if (import.meta.hot) {
  // Shader edits rebuild the pipeline only. The page, canvas and GPUDevice are untouched,
  // so a hot reload is cheaper than a page reload and cannot duplicate the device.
  import.meta.hot.accept('./stage0.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.sky?.(source);
  });
  import.meta.hot.accept('./scene.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.scene?.(source);
  });
  import.meta.hot.accept('./galaxy.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.galaxy?.(source);
  });
  import.meta.hot.accept('./galaxy-body.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.body?.(source);
  });
  import.meta.hot.accept('./phenomenon.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.phenomenon?.(source);
  });
  import.meta.hot.accept('./tier-mask.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.mask?.(source);
  });
  // The noise module is shared, so an edit to it invalidates the dependent pipelines.
  import.meta.hot.accept('./noise.wgsl?raw', () => {
    if (typeof stage0Source === 'string') void activeReload?.sky?.(stage0Source);
    if (typeof sceneSource === 'string') void activeReload?.scene?.(sceneSource);
    if (typeof galaxyBodySource === 'string') void activeReload?.body?.(galaxyBodySource);
    if (typeof phenomenonSource === 'string') void activeReload?.phenomenon?.(phenomenonSource);
    if (typeof tierMaskSource === 'string') void activeReload?.mask?.(tierMaskSource);
  });
}