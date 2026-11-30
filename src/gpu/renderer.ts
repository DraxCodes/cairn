import stage0Source from './stage0.wgsl?raw';
import sceneSource from './scene.wgsl?raw';
import galaxySource from './galaxy.wgsl?raw';
import galaxyBodySource from './galaxy-body.wgsl?raw';
import phenomenonSource from './phenomenon.wgsl?raw';
import noise3dLutSource from './noise3d-lut.wgsl?raw';
import tierMaskSource from './tier-mask.wgsl?raw';
import noiseSource from './noise.wgsl?raw';
import skyDustSource from './sky-dust.wgsl?raw';
import starSurfaceSource from './star-surface.wgsl?raw';
import starPromVolSource from './star-prominence-vol.wgsl?raw';
import { getOrCreateAtmoLuts } from './atmosphere-lut';
import {
  STAR_ACTIVITY_BYTES,
  STAR_ACTIVITY_FLOATS,
  computeStarRotationAngleRad,
  evaluateStarActivity,
  packStarActivityUniform,
} from './star-activity';
import { createStarCubemapManager } from './star-cubemap';
import { resolveStarMorphology } from './star-morphology';
import { computeHalfResSize, createVolumetricPassManager } from './volumetric-pass';
import type { NebulaHeroDescriptor } from './nebula-volume-format';
import { getOrCreateNebulaVolumeCache, type LoadedNebulaVolume } from './nebula-volume-cache';
import { createNebulaSplatRenderer } from './nebula-splats';
import { createNebulaStarRenderer } from './nebula-stars';
import { getOrCreateProceduralNebulaBaker } from './procedural-nebula-baker';
import {
  computeImpostorBlend,
  computeImpostorBoundR,
  computeImpostorRange,
  getOrCreateNebulaImpostorCache,
  type NebulaImpostorCache,
} from './nebula-impostor-cache';
import {
  getOrCreateBindGroupLayout,
  getOrCreateCachedPipeline,
  getOrCreatePipelineLayout,
  invalidateDevicePipelines,
  shaderCacheKey,
} from './pipeline-cache';
import {
  createPlanetCubemapManager,
  isCubemapBakeableProfile,
  PLANET_CUBEMAP_MIN_DETAIL,
  type PlanetBakeRequest,
  type PlanetMacroOverlayProvider,
} from './planet-cubemap';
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
import {
  GALACTIC_PLANE_NORMAL,
  type Galaxy,
  type GalaxyTier,
} from '../universe/galaxy';
import { sampleKeplerOrbit } from '../universe/kepler';
import {
  mapOrbitRadiusUnits,
  type OrbitScaleMode,
  type StarSystem,
} from '../universe/system';
import { cameraBasis, FOV_Y_RAD, multiply, projectPoint, reverseZProjection, viewFromBasis, type Vec3 } from '../render/camera';
import {
  APPROACH_SYSTEM_MAX_DIST_M,
  BODY_MESH_KIND,
  buildSceneFrame,
  computeApproachSystemLod,
  displayScaleM,
  hasAtmosphereShell,
  type SceneFrame,
  type SceneFrameOptions,
  type ScenePlanet,
} from '../render/system-scene';
import {
  GALAXY_INSTANCE_FLOATS,
  GALAXY_MAX_INSTANCES,
  WATCHDOG_FRAME_MS,
  galaxyLegibility,
  galaxyTransitionWeights,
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
  NEBULA_MORPHOLOGY_CODE,
  PHENOMENON_BYTES,
  PHENOMENON_FLOATS,
  isPhenomenonInFrustum,
  isTransparentLandmarkAnchor,
  phenomenonMaxVisibleDistM,
  selectBudgetedPhenomena,
  writePhenomenonUniform,
  type NebulaVolumeHeroUniforms,
  type V2PhenomenonDescriptor,
} from '../render/v2-phenomenon-scene';
import { LY_M } from '../universe/disc';
import {
  GALAXY_MOTION_CONFIG,
  LOCAL_CELL_SIZE_M,
  SUPER_CELL_SIZE_M,
  cellCoordsForPosition,
  galaxyDiscBasis,
  objectPositionV2,
  rotateGalacticPosition,
  wrapSpinTimeS,
  type GalaxyRecipe,
} from '../universe/v2';
import {
  generateNebulaInterior,
  type NebulaAmbientStar,
} from '../universe/v2/nebula-interior';
import { formatAddress, type Address } from '../frame/address';
import {
  createMaskController,
  type MaskController,
  type MaskEnvelope,
  type MaskMethod,
} from '../render/tier-mask';
import {
  BELT_INSTANCE_FLOATS,
  buildBeltInstances,
  createAsteroidMesh,
  createCometNucleusMesh,
  createIcosphere,
  createKeplerOrbitLine,
  createTriaxialMesh,
} from './mesh';
import { createPerfTracker, type PerfSnapshot, type PerfTracker } from '../render/perf-metrics';
import {
  createPostProcessPipeline,
  type PostEncodeOptions,
  type PostProcessHandle,
} from './postprocess';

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
  /** Optional provider supplying real-data macro surface overlays blended into baked cubemaps. */
  macroOverlayProvider?: PlanetMacroOverlayProvider;
  getTime(): number;
  /** Wall-clock spin time (seconds) driving differential galactic rotation & phenomenon animation. */
  getSpinTime?(): number;
  /** Deterministic simulation rotation/activity time (seconds) driving Living Star rotation & sunspot evolution. */
  getStarActivityTime?(): number;
  /** Continuous native-FPS fluid plasma clock (seconds) driving photospheric boiling, fibrils, spicules & loops. */
  getStarFluidTime?(): number;
  /** When false (interior system / phenomenon scenes), lock stars to the co-moving frame instead of rotating them around the galactic centre. */
  galaxySpinEnabled?: boolean;
  /** Optional fade-in duration (seconds) for the 60k discrete star impostors on cross-galaxy arrival rebase. */
  galaxyStarFadeInS?: number;
  /** Initial orbital spacing mode so frame 0 agrees with the active UI mode. */
  orbitScaleMode?: OrbitScaleMode;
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
  setApproachSystem?(target: ApproachSystem | null): void;
  setNearbyPhenomena?(targets: readonly ApproachPhenomenon[]): void;
  setSystemViewOptions?(options: SceneFrameOptions): void;
  dispose(): void;
}

export interface ApproachSystem {
  readonly system: StarSystem;
  readonly offsetM: Vec3;
}

export interface ApproachPhenomenon {
  readonly desc: V2PhenomenonDescriptor;
  readonly offsetM: Vec3;
  /** Unrotated position relative to `galaxy.stars[0]` so nearby phenomena rotate in lockstep with `galaxy.wgsl`. */
  readonly unrotatedPosM?: Vec3;
  readonly maxVisibleDistM?: number;
  readonly alwaysVisible?: boolean;
}

/** 60 floats: header (12), three probe markers (12), probe meta (4), cam basis (12), galaxy volume (20). */
const PARAMS_BYTES = 240;
const PARAMS_FLOATS = PARAMS_BYTES / 4;

/** 48 floats: view-projection (16), star (8), billboard basis (8), frame meta (4), lod meta (4), star info (4), camera forward (4). */
const SCENE_FLOATS = 48;
const SCENE_BYTES = SCENE_FLOATS * 4;

/** 40 floats: view-projection (16), camera basis (8), meta (4), disc centre+radius (4), disc normal+spin (4), fg_clip (4). */
const GALAXY_FLOATS = 40;
const GALAXY_BYTES = GALAXY_FLOATS * 4;
const MAX_NEARBY_PHENOMENA = 12;

function isVolumetricPhenomenonKind(kind: V2PhenomenonDescriptor['kind']): boolean {
  return kind === 'nebula' || kind === 'supernova';
}

/** 20 floats: viewport (4), timing (4), envelope (4), focus (4), star_color (4). */
const MASK_FLOATS = 20;
const MASK_BYTES = MASK_FLOATS * 4;

/** Per body: centre+radius, colour+atmosphere, tilt+spin+seed+class, detail+ringInfo, visualProfile+oblate+seed2+cubemapSlot. */
const INSTANCE_FLOATS = 20;
const MAX_BODIES = 80;
const RING_INSTANCE_FLOATS = 16;
const MAX_RINGS = 16;
const COMET_INSTANCE_FLOATS = 16;
const MAX_COMETS = 8;
const ORBIT_FLOATS = 8;
const MAX_MOON_ORBIT_VERTICES = 24 * 72 * 2;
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
const SCENE_HDR_FORMAT: GPUTextureFormat = 'rgba16float';

type Reload = {
  sky?: (source: string) => Promise<void>;
  scene?: (source: string) => Promise<void>;
  galaxy?: (source: string) => Promise<void>;
  body?: (source: string) => Promise<void>;
  phenomenon?: (source: string) => Promise<void>;
  mask?: (source: string) => Promise<void>;
  postprocess?: (source: string) => Promise<void>;
  starSurface?: (source: string) => Promise<void>;
  starPromVol?: (source: string) => Promise<void>;
  starCubemap?: (source: string) => Promise<void>;
  volumetricPass?: (source: string) => Promise<void>;
};

let activeReload: Reload | null = null;

interface Noise3dLut {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly sampler: GPUSampler;
}

const noise3dLutCache = new WeakMap<GPUDevice, Promise<Noise3dLut>>();

async function getOrCreateNoise3dLut(device: GPUDevice): Promise<Noise3dLut> {
  const existing = noise3dLutCache.get(device);
  if (existing) return existing;

  const promise = (async () => {
    const texture = device.createTexture({
      label: 'volumetric 128^3 noise lut',
      size: [128, 128, 128],
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const sampler = device.createSampler({
      label: 'volumetric 3d noise sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
    });

    const module = await compileModule(device, 'noise3d-lut', noise3dLutSource);
    const pipeline = await guardPipeline(device, 'noise3d-lut compute', () =>
      device.createComputePipelineAsync({
        label: 'noise3d-lut compute',
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      }),
    );
    const bindGroup = device.createBindGroup({
      label: 'noise3d-lut compute bind',
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: texture.createView() }],
    });
    const encoder = device.createCommandEncoder({ label: 'noise3d-lut gen' });
    const pass = encoder.beginComputePass({ label: 'noise3d-lut pass' });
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
  })();

  noise3dLutCache.set(device, promise);
  return promise;
}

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
  let galaxyCapacity = Math.max(GALAXY_MAX_INSTANCES, (options.galaxy?.stars.length ?? 0) + 512);
  let galaxyInstanceData = new Float32Array(galaxyCapacity * GALAXY_INSTANCE_FLOATS);
  let galaxyInstanceBuffer = device.createBuffer({
    label: 'galaxy instances',
    size: Math.max(4, galaxyInstanceData.byteLength),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const ensureGalaxyBufferCapacity = (requiredCount: number): void => {
    if (requiredCount <= galaxyCapacity) return;
    galaxyCapacity = Math.max(requiredCount + 1024, Math.ceil(galaxyCapacity * 1.5));
    galaxyInstanceData = new Float32Array(galaxyCapacity * GALAXY_INSTANCE_FLOATS);
    galaxyInstanceBuffer.destroy();
    galaxyInstanceBuffer = device.createBuffer({
      label: 'galaxy instances',
      size: Math.max(4, galaxyInstanceData.byteLength),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
  };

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

  // ---- Shared 128³ 3D Noise LUT (sky Milky Way gas/dust + phenomena) --------
  const noiseLut = await getOrCreateNoise3dLut(device);
  const atmoLuts = await getOrCreateAtmoLuts(device);
  const starCubemaps = await createStarCubemapManager(device);
  const volumetricPass = await createVolumetricPassManager(device, SCENE_HDR_FORMAT);
  const planetCubemaps = await createPlanetCubemapManager(device, noiseLut, {
    macroOverlayProvider: options.macroOverlayProvider,
  });
  const phenomenonLutLayout = getOrCreateBindGroupLayout(device, 'phenomenon-lut', () =>
    device.createBindGroupLayout({
      label: 'phenomenon 3d lut layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { viewDimension: '3d', sampleType: 'float' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
      ],
    }),
  );
  const phenomenonLutBindGroup = device.createBindGroup({
    label: 'phenomenon 3d lut bind',
    layout: phenomenonLutLayout,
    entries: [
      { binding: 0, resource: noiseLut.view },
      { binding: 1, resource: noiseLut.sampler },
    ],
  });

  // ---- Sky (deep space + in-galaxy Milky Way gas & dust band) ---------------
  const skyUniformLayout = getOrCreateBindGroupLayout(device, 'sky-uniform', () =>
    device.createBindGroupLayout({
      label: 'stage0 uniform layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    }),
  );
  const skyPipelineLayout = getOrCreatePipelineLayout(device, 'sky-pipeline', () =>
    device.createPipelineLayout({
      bindGroupLayouts: [skyUniformLayout, phenomenonLutLayout],
    }),
  );
  let skyPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('sky', noiseSource + skyDustSource + stage0Source, SCENE_HDR_FORMAT),
    () => buildSkyPipeline(device, SCENE_HDR_FORMAT, stage0Source, skyPipelineLayout),
  );
  let skyBindGroup = device.createBindGroup({
    label: 'stage0 params',
    layout: skyUniformLayout,
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  // ---- Scene (system) -------------------------------------------------------
  let sceneModulePromise: Promise<GPUShaderModule> | null = null;
  const getSceneModule = () =>
    (sceneModulePromise ??= compileModule(device, 'scene', noiseSource + sceneSource));

  const createMeshBuffers = <T extends { readonly vertices: Float32Array; readonly indices: Uint16Array }>(
    label: string,
    mesh: T,
  ) => {
    const vertexBuffer = device.createBuffer({
      label: `${label} vertices`,
      size: mesh.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(vertexBuffer, 0, mesh.vertices);
    const indexBuffer = device.createBuffer({
      label: `${label} indices`,
      size: mesh.indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(indexBuffer, 0, mesh.indices);
    return { mesh, vertexBuffer, indexBuffer };
  };

  // Indexed by BODY_MESH_KIND (0..5): sphere (icosphere 4), asteroidA/B/C, triaxial, cometNucleus.
  const bodyMeshes = [
    createMeshBuffers('planet icosphere', createIcosphere(4)),
    createMeshBuffers('asteroid A', createAsteroidMesh(0, 3)),
    createMeshBuffers('asteroid B', createAsteroidMesh(1, 3)),
    createMeshBuffers('asteroid C', createAsteroidMesh(2, 3)),
    createMeshBuffers('triaxial dwarf', createTriaxialMesh([1.34, 0.72, 1.02], 3)),
    createMeshBuffers('comet nucleus', createCometNucleusMesh(3)),
  ] as const;
  const atmoMesh = createMeshBuffers('atmosphere shell', createIcosphere(4));

  const instanceData = new Float32Array(MAX_BODIES * INSTANCE_FLOATS);
  const instanceBuffer = device.createBuffer({
    label: 'planet instances',
    size: instanceData.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const atmoInstanceData = new Float32Array(MAX_BODIES * INSTANCE_FLOATS);
  const atmoInstanceBuffer = device.createBuffer({
    label: 'atmosphere instances',
    size: atmoInstanceData.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const activeMeshBuckets: Array<{ meshIndex: number; firstInstance: number; instanceCount: number }> = [];
  let atmoInstanceCount = 0;

  const createVertexBuffer = (label: string, data: Float32Array): GPUBuffer => {
    const buf = device.createBuffer({
      label,
      size: Math.max(4, data.byteLength),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    if (data.byteLength > 0) device.queue.writeBuffer(buf, 0, data);
    return buf;
  };

  const ringInstanceData = new Float32Array(MAX_RINGS * RING_INSTANCE_FLOATS);
  const ringInstanceBuffer = device.createBuffer({
    label: 'ring instances',
    size: ringInstanceData.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  const cometInstanceData = new Float32Array(MAX_COMETS * COMET_INSTANCE_FLOATS);
  const cometInstanceBuffer = device.createBuffer({
    label: 'comet instances',
    size: cometInstanceData.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  const moonOrbitData = new Float32Array(MAX_MOON_ORBIT_VERTICES * ORBIT_FLOATS);
  const moonOrbitBuffer = device.createBuffer({
    label: 'moon orbit lines',
    size: moonOrbitData.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  let moonOrbitVertexCount = 0;

  let activeOrbitMode: OrbitScaleMode = options.orbitScaleMode ?? 'orrery';
  let systemViewOptions: SceneFrameOptions = { orbitScaleMode: activeOrbitMode };

  const system = options.system;
  const orbitData = system ? buildOrbitVertices(system, activeOrbitMode) : new Float32Array(0);
  // Eight floats per vertex: xyz, radiusOrMode, rgba.
  let orbitVertexCount = orbitData.length / ORBIT_FLOATS;
  let orbitBuffer = createVertexBuffer('orbit rings', orbitData);

  const beltInit = system ? buildBeltInstances(system, activeOrbitMode) : new Float32Array(0);
  let beltInstanceCount = beltInit.length / BELT_INSTANCE_FLOATS;
  let beltBuffer = createVertexBuffer('minor body belts', beltInit);

  const sceneLayout = getOrCreateBindGroupLayout(device, 'scene-layout', () =>
    device.createBindGroupLayout({
      label: 'scene layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    }),
  );
  const scenePipelineLayout = getOrCreatePipelineLayout(device, 'scene-pipeline', () =>
    device.createPipelineLayout({
      bindGroupLayouts: [
        sceneLayout,
        phenomenonLutLayout,
        atmoLuts.bindGroupLayout,
        planetCubemaps.bindGroupLayout,
      ],
    }),
  );
  const sceneBindGroup = device.createBindGroup({
    label: 'scene params',
    layout: sceneLayout,
    entries: [{ binding: 0, resource: { buffer: sceneUniform } }],
  });

  const companionSceneParams = new Float32Array(SCENE_FLOATS);
  const companionSceneUniform = device.createBuffer({
    label: 'companion star scene params',
    size: SCENE_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const companionSceneBindGroup = device.createBindGroup({
    label: 'companion scene params',
    layout: sceneLayout,
    entries: [{ binding: 0, resource: { buffer: companionSceneUniform } }],
  });
  const companionActivityData = new Float32Array(STAR_ACTIVITY_FLOATS);
  const companionActivityBuffer = device.createBuffer({
    label: 'companion star activity uniform',
    size: STAR_ACTIVITY_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const companionStarBindGroup = starCubemaps.createConsumerBindGroup(companionActivityBuffer);
  const bridgeActivityData = new Float32Array(STAR_ACTIVITY_FLOATS);
  const bridgeActivityBuffer = device.createBuffer({
    label: 'binary tidal bridge uniform',
    size: STAR_ACTIVITY_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const bridgeStarBindGroup = starCubemaps.createConsumerBindGroup(bridgeActivityBuffer);
  let currentStarExoticMode: 0 | 1 | 2 = 0;

  const sceneFullSource = noiseSource + sceneSource;
  let planetPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('scene-planet', sceneFullSource, SCENE_HDR_FORMAT),
    async () => buildPlanetPipeline(device, SCENE_HDR_FORMAT, await getSceneModule(), scenePipelineLayout),
  );
  let atmospherePipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('scene-atmo', sceneFullSource, SCENE_HDR_FORMAT),
    async () => buildAtmospherePipeline(device, SCENE_HDR_FORMAT, await getSceneModule(), scenePipelineLayout),
  );
  let ringPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('scene-ring', sceneFullSource, SCENE_HDR_FORMAT),
    async () => buildRingPipeline(device, SCENE_HDR_FORMAT, await getSceneModule(), scenePipelineLayout),
  );
  let starPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('scene-star', sceneFullSource, SCENE_HDR_FORMAT),
    async () => buildStarPipeline(device, SCENE_HDR_FORMAT, await getSceneModule(), scenePipelineLayout),
  );
  let orbitPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('scene-orbit', sceneFullSource, SCENE_HDR_FORMAT),
    async () => buildOrbitPipeline(device, SCENE_HDR_FORMAT, await getSceneModule(), scenePipelineLayout),
  );
  let beltPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('scene-belt', sceneFullSource, SCENE_HDR_FORMAT),
    async () => buildBeltPipeline(device, SCENE_HDR_FORMAT, await getSceneModule(), scenePipelineLayout),
  );
  let cometPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('scene-comet', sceneFullSource, SCENE_HDR_FORMAT),
    async () => buildCometPipeline(device, SCENE_HDR_FORMAT, await getSceneModule(), scenePipelineLayout),
  );

  let starSurfaceModulePromise: Promise<GPUShaderModule> | null = null;
  const getStarSurfaceModule = () =>
    (starSurfaceModulePromise ??= compileModule(device, 'star-surface', starSurfaceSource));
  const starSurfacePipelineLayout = getOrCreatePipelineLayout(device, 'star-surface-pipeline-v2', () =>
    device.createPipelineLayout({
      bindGroupLayouts: [sceneLayout, phenomenonLutLayout, starCubemaps.bindGroupLayout],
    }),
  );
  let starSurfacePipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('star-surface', starSurfaceSource, SCENE_HDR_FORMAT),
    async () =>
      buildStarSurfacePipeline(device, SCENE_HDR_FORMAT, await getStarSurfaceModule(), starSurfacePipelineLayout),
  );
  let starSpiculePipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('star-spicule', starSurfaceSource, SCENE_HDR_FORMAT),
    async () =>
      buildStarSpiculePipeline(device, SCENE_HDR_FORMAT, await getStarSurfaceModule(), starSurfacePipelineLayout),
  );
  let starRainPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('star-rain', starSurfaceSource, SCENE_HDR_FORMAT),
    async () =>
      buildStarRainPipeline(device, SCENE_HDR_FORMAT, await getStarSurfaceModule(), starSurfacePipelineLayout),
  );
  let starExoticPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('star-exotic', starSurfaceSource, SCENE_HDR_FORMAT),
    async () =>
      buildStarExoticPipeline(device, SCENE_HDR_FORMAT, await getStarSurfaceModule(), starSurfacePipelineLayout),
  );
  let starPulsarVolPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('star-pulsar-vol', starSurfaceSource, SCENE_HDR_FORMAT),
    async () =>
      buildStarPulsarVolPipeline(device, SCENE_HDR_FORMAT, await getStarSurfaceModule(), starSurfacePipelineLayout),
  );

  const volDepthMetaLayout = getOrCreateBindGroupLayout(device, 'vol-prom-depth', () =>
    device.createBindGroupLayout({
      label: 'volumetric prom depth layout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    }),
  );
  const volDepthData = new Float32Array(4);
  const volDepthUniform = device.createBuffer({
    label: 'volumetric prom depth meta',
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  let cachedVolDepthView: GPUTextureView | null = null;
  let cachedVolDepthBg: GPUBindGroup | null = null;
  function getVolDepthBindGroup(depthTexView: GPUTextureView): GPUBindGroup {
    if (cachedVolDepthView !== depthTexView || !cachedVolDepthBg) {
      cachedVolDepthBg = device.createBindGroup({
        label: 'volumetric prom depth bind',
        layout: volDepthMetaLayout,
        entries: [
          { binding: 0, resource: depthTexView },
          { binding: 1, resource: { buffer: volDepthUniform } },
        ],
      });
      cachedVolDepthView = depthTexView;
    }
    return cachedVolDepthBg;
  }

  let starPromVolModulePromise: Promise<GPUShaderModule> | null = null;
  const getStarPromVolModule = () =>
    (starPromVolModulePromise ??= compileModule(device, 'star-prominence-vol', starPromVolSource));
  const starPromVolPipelineLayout = getOrCreatePipelineLayout(device, 'star-prom-vol-pipeline-v2', () =>
    device.createPipelineLayout({
      bindGroupLayouts: [
        sceneLayout,
        starCubemaps.bindGroupLayout,
        phenomenonLutLayout,
        volDepthMetaLayout,
      ],
    }),
  );
  let starPromVolPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('star-prom-vol', starPromVolSource, SCENE_HDR_FORMAT),
    async () =>
      buildStarPromVolPipeline(device, SCENE_HDR_FORMAT, await getStarPromVolModule(), starPromVolPipelineLayout),
  );

  // The galaxy accumulates additively into an offscreen rgba16float buffer, then composites onto
  // the swapchain with a soft-shoulder tone curve so Layer 1/2 scenes and the orrery are untouched.
  const galaxyLayout = getOrCreateBindGroupLayout(device, 'galaxy-layout', () =>
    device.createBindGroupLayout({
      label: 'galaxy layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    }),
  );
  const galaxyCompositeTexLayout = getOrCreateBindGroupLayout(device, 'galaxy-composite-tex', () =>
    device.createBindGroupLayout({
      label: 'galaxy hdr texture layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float' },
        },
      ],
    }),
  );
  const galaxyPipelineLayout = getOrCreatePipelineLayout(device, 'galaxy-pipeline', () =>
    device.createPipelineLayout({
      bindGroupLayouts: [galaxyLayout, skyUniformLayout, phenomenonLutLayout],
    }),
  );
  const galaxyCompositePipelineLayout = getOrCreatePipelineLayout(
    device,
    'galaxy-composite-pipeline',
    () =>
      device.createPipelineLayout({
        bindGroupLayouts: [galaxyLayout, skyUniformLayout, phenomenonLutLayout, galaxyCompositeTexLayout],
      }),
  );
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
  const fgGalaxyParams = new Float32Array(GALAXY_FLOATS);
  const fgGalaxyUniform = device.createBuffer({
    label: 'foreground galaxy params',
    size: GALAXY_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const fgGalaxyBindGroup = device.createBindGroup({
    label: 'foreground galaxy bind',
    layout: galaxyLayout,
    entries: [{ binding: 0, resource: { buffer: fgGalaxyUniform } }],
  });
  const galaxyFullSource = skyDustSource + galaxySource;
  let galaxyPipelinesPromise: Promise<{
    galaxyPipeline: GPURenderPipeline;
    galaxyCompositePipeline: GPURenderPipeline;
    fgStarPipeline: GPURenderPipeline;
  }> | null = null;
  const getGalaxyPipelines = () =>
    (galaxyPipelinesPromise ??= buildGalaxyPipelines(
      device,
      SCENE_HDR_FORMAT,
      galaxySource,
      galaxyPipelineLayout,
      galaxyCompositePipelineLayout,
    ));
  let galaxyPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('galaxy-impostor', galaxyFullSource, GALAXY_HDR_FORMAT),
    async () => (await getGalaxyPipelines()).galaxyPipeline,
  );
  let galaxyCompositePipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('galaxy-composite', galaxyFullSource, SCENE_HDR_FORMAT),
    async () => (await getGalaxyPipelines()).galaxyCompositePipeline,
  );
  let fgStarPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('galaxy-fg', galaxyFullSource, SCENE_HDR_FORMAT),
    async () => (await getGalaxyPipelines()).fgStarPipeline,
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
  const galaxyBodyFullSource = noiseSource + skyDustSource + galaxyBodySource;
  let galaxyBodyPipelinesPromise: Promise<{
    galaxyBodyPipeline: GPURenderPipeline;
    galaxyDustPipeline: GPURenderPipeline;
  }> | null = null;
  const getGalaxyBodyPipelines = () =>
    (galaxyBodyPipelinesPromise ??= buildGalaxyBodyPipelines(
      device,
      galaxyBodyFullSource,
      galaxyPipelineLayout,
    ));
  let galaxyBodyPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('galaxy-body', galaxyBodyFullSource, GALAXY_HDR_FORMAT),
    async () => (await getGalaxyBodyPipelines()).galaxyBodyPipeline,
  );
  let galaxyDustPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('galaxy-dust', galaxyBodyFullSource, GALAXY_HDR_FORMAT),
    async () => (await getGalaxyBodyPipelines()).galaxyDustPipeline,
  );

  // ---- v2 Focal Phenomenon (nebula, black hole, supernova, rogue star, megastructure)
  const phenomenonParams = new Float32Array(PHENOMENON_FLOATS);
  const phenomenonUniform = device.createBuffer({
    label: 'phenomenon params',
    size: PHENOMENON_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const phenomenonLayout = getOrCreateBindGroupLayout(device, 'phenomenon-layout', () =>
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
  const nebulaVolumeCache = getOrCreateNebulaVolumeCache(device, 12);
  const phenomenonPipelineLayout = getOrCreatePipelineLayout(device, 'phenomenon-pipeline', () =>
    device.createPipelineLayout({
      bindGroupLayouts: [phenomenonLayout, phenomenonLutLayout, nebulaVolumeCache.bindGroupLayout],
    }),
  );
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
  const phenomFullSource = noiseSource + phenomenonSource;
  let phenomenonPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('phenomenon-sharp', phenomFullSource, SCENE_HDR_FORMAT),
    () => buildPhenomenonPipeline(device, SCENE_HDR_FORMAT, phenomFullSource, phenomenonPipelineLayout),
  );
  let volPhenomenonPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('phenomenon-vol', phenomFullSource, SCENE_HDR_FORMAT),
    () => buildVolPhenomenonPipeline(device, SCENE_HDR_FORMAT, phenomFullSource, phenomenonPipelineLayout),
  );
  const nebulaImpostorCache: NebulaImpostorCache = await getOrCreateNebulaImpostorCache(
    device,
    SCENE_HDR_FORMAT,
  );
  const nebulaSplatRenderer = await createNebulaSplatRenderer(
    device,
    SCENE_HDR_FORMAT,
    nebulaVolumeCache.bindGroupLayout,
  );
  const nebulaStarRenderer = await createNebulaStarRenderer(
    device,
    SCENE_HDR_FORMAT,
    nebulaVolumeCache.bindGroupLayout,
  );
  const proceduralNebulaBaker = await getOrCreateProceduralNebulaBaker(device, nebulaVolumeCache);
  const postProcess: PostProcessHandle = await createPostProcessPipeline(device, format);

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
  const maskUniformLayout = getOrCreateBindGroupLayout(device, 'tier-mask-uniform', () =>
    device.createBindGroupLayout({
      label: 'tier mask uniform layout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    }),
  );
  const maskCompositeTexLayout = getOrCreateBindGroupLayout(device, 'tier-mask-composite-tex', () =>
    device.createBindGroupLayout({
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
    }),
  );
  const maskHdrPipelineLayout = getOrCreatePipelineLayout(device, 'tier-mask-hdr-pipeline', () =>
    device.createPipelineLayout({
      bindGroupLayouts: [maskUniformLayout],
    }),
  );
  const maskCompositePipelineLayout = getOrCreatePipelineLayout(
    device,
    'tier-mask-composite-pipeline',
    () =>
      device.createPipelineLayout({
        bindGroupLayouts: [maskUniformLayout, maskCompositeTexLayout],
      }),
  );
  const maskBindGroup = device.createBindGroup({
    label: 'tier mask params',
    layout: maskUniformLayout,
    entries: [{ binding: 0, resource: { buffer: maskUniform } }],
  });
  const maskFullSource = noiseSource + tierMaskSource;
  let maskPipelinesPromise: Promise<{
    maskHdrPipeline: GPURenderPipeline;
    maskCompositePipeline: GPURenderPipeline;
  }> | null = null;
  const getMaskPipelines = () =>
    (maskPipelinesPromise ??= buildTierMaskPipelines(
      device,
      format,
      tierMaskSource,
      maskHdrPipelineLayout,
      maskCompositePipelineLayout,
    ));
  let maskHdrPipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('tier-mask-hdr', maskFullSource, GALAXY_HDR_FORMAT),
    async () => (await getMaskPipelines()).maskHdrPipeline,
  );
  let maskCompositePipeline = await getOrCreateCachedPipeline(
    device,
    shaderCacheKey('tier-mask-composite', maskFullSource, format),
    async () => (await getMaskPipelines()).maskCompositePipeline,
  );

  let depth: GPUTexture | null = null;
  let depthViewCached: GPUTextureView | null = null;
  let sceneHdr: GPUTexture | null = null;
  let sceneHdrViewCached: GPUTextureView | null = null;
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
  let lastGalaxyPackMeta = '';
  let lastGalaxyPackCamX = 0;
  let lastGalaxyPackCamY = 0;
  let lastGalaxyPackCamZ = 0;
  let lastField: FieldFrame | null = null;
  let lastFieldKey = '';
  let lastFieldSelectionKey = '';
  /** The addresses held by the last selection, for hysteresis. */
  let lastFieldHeld = new Set<string>();
  let lastV2Bodies: V2BodyFrame | null = null;
  let lastV2HomeOpacity = 0;
  let lastV2BodyKey = '';
  let lastV2SkyKey = '';
  let lastV2Sky: V2SkySelection | null = null;
  let phenomenonOpacity = options.phenomenonOpacity ?? 1;
  let nearbyPhenomena: readonly ApproachPhenomenon[] = [];
  const v2DiscNormal = options.v2GalaxyRecipe
    ? galaxyDiscBasis(options.v2GalaxyRecipe.orientation).normal
    : null;
  const volPhenomDrawBindGroups: GPUBindGroup[] = [];
  const volPhenomVolBindGroups: GPUBindGroup[] = [];
  const volPhenomIsImpostor: boolean[] = [];
  const sharpBehindVolBindGroups: GPUBindGroup[] = [];
  const sharpBehindVolVolBindGroups: GPUBindGroup[] = [];
  const sharpPhenomDrawBindGroups: GPUBindGroup[] = [];
  const sharpPhenomVolBindGroups: GPUBindGroup[] = [];
  let fgStarBindGroupActive = false;
  let lastGalaxyScaleM = 1e15;
  const volBoxGainScratch: [number, number, number, number] = [0, 0, 0, 0];
  const volLightDirScratch: [number, number, number, number] = [0.18, 0.86, 0.48, 1.0];
  let volHeroMetaScratch: NebulaVolumeHeroUniforms | undefined;
  let activePrimaryNebula: {
    key: string;
    desc: V2PhenomenonDescriptor;
    volume: LoadedNebulaVolume | null;
    volBindGroup: GPUBindGroup;
    volBoxGain: readonly [number, number, number, number];
    centerOffsetM: Vec3;
    opacity: number;
    splatOpacity: number;
    distM: number;
  } | null = null;
  let cachedAmbientKey = '';
  let cachedAmbientStars: readonly NebulaAmbientStar[] = [];
  let cachedVolViewProj: Float32Array = new Float32Array(16);
  let cachedVolBasis = cameraBasis(camera.yaw, camera.pitch);
  const prevVolViewProj = new Float32Array(16);
  const prevVolCamPos: { x: number; y: number; z: number } = { x: camera.x, y: camera.y, z: camera.z };
  let prevVolYaw = camera.yaw;
  let prevVolPitch = camera.pitch;
  let prevVolFocalKey = '';
  let prevHadVolPhenom = false;
  const phenomVisibleScratch: Array<{
    target: ApproachPhenomenon;
    dist: number;
    opacity: number;
    liveOffsetM: Vec3;
    alwaysVisible?: boolean;
    areaFrac?: number;
  }> = [];
  const phenomDrawPool = Array.from({ length: (MAX_NEARBY_PHENOMENA + 1) * 2 }, () => ({
    bindGroup: null as unknown as GPUBindGroup,
    volBindGroup: nebulaVolumeCache.fallbackBindGroup,
    dist: 0,
    volumetric: false,
    impostor: false,
  }));
  const phenomDrawListScratch: typeof phenomDrawPool = [];
  let approachSystem: ApproachSystem | null = null;
  let approachOrbitBuffer: GPUBuffer | null = null;
  let approachOrbitVertexCount = 0;
  let approachBeltBuffer: GPUBuffer | null = null;
  let approachBeltInstanceCount = 0;
  let approachOrbitSystemRef: StarSystem | null = null;
  let approachOrbitMode: OrbitScaleMode = activeOrbitMode;
  let activeSceneUsesApproach = false;

  const rebuildApproachBuffers = (targetSystem: StarSystem, mode: OrbitScaleMode): void => {
    approachOrbitBuffer?.destroy();
    const verts = buildOrbitVertices(targetSystem, mode);
    approachOrbitVertexCount = verts.length / ORBIT_FLOATS;
    approachOrbitBuffer = createVertexBuffer('approach orbit rings', verts);

    approachBeltBuffer?.destroy();
    const beltData = buildBeltInstances(targetSystem, mode);
    approachBeltInstanceCount = beltData.length / BELT_INSTANCE_FLOATS;
    approachBeltBuffer = createVertexBuffer('approach minor body belts', beltData);

    approachOrbitSystemRef = targetSystem;
    approachOrbitMode = mode;
  };
  /** The selection and its samples, kept across an orbit: only the packing depends on yaw/pitch. */
  let lastFieldSelection: FieldSelection | null = null;
  let lastFieldSamples: readonly FieldInstance[] = [];
  let qualityTier = options.galaxyTier;
  let debugSlowFrames = 0;
  let lastFrameAt = 0;
  let frameMsEma = 0;
  let longFrameCount = 0;
  const rendererCreatedAtMs = performance.now();
  const galaxyStarFadeInS = options.galaxyStarFadeInS ?? 0;
  let lastGalaxyStarFade = galaxyStarFadeInS > 0 ? 0 : 1;

  function currentGalaxyStarFade(): number {
    if (!(galaxyStarFadeInS > 0)) return 1;
    const t = Math.max(0, Math.min(1, (performance.now() - rendererCreatedAtMs) / 1000 / galaxyStarFadeInS));
    return t * t * (3 - 2 * t);
  }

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
        count: 6,
      });
      timestampResolveBuffer = device.createBuffer({
        label: 'perf timestamp resolve',
        size: 6 * 8,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      for (let i = 0; i < 2; i += 1) {
        timestampReadbackSlots.push({
          buffer: device.createBuffer({
            label: `perf timestamp readback ${i}`,
            size: 6 * 8,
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

  function writeParams(
    time: number,
    width: number,
    height: number,
    _galaxyIdentity = 0,
    frameSpinTime = 0,
  ): void {
    const v2Recipe = options.v2GalaxyRecipe ?? null;
    const spinEnabled = Boolean(v2Recipe && options.galaxySpinEnabled !== false);
    const spinRadPerS = spinEnabled ? GALAXY_MOTION_CONFIG.angularSpeedRadPerS : 0;
    const spinTime = spinEnabled
      ? frameSpinTime
      : v2Recipe
        ? 0
        : time;

    params[0] = width;
    params[1] = height;
    params[2] = time;
    params[3] = seed;
    params[4] = camera.x;
    params[5] = camera.y;
    params[6] = camera.z;
    params[7] = v2Recipe ? v2Recipe.armCount : 4;
    params[8] = camera.yaw;
    params[9] = camera.pitch;
    params[10] = spinRadPerS;
    params[11] = spinTime;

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

    const basis = cameraBasis(camera.yaw, camera.pitch);
    const aspect = width / Math.max(1, height);
    const tanHalfFovY = Math.tan(FOV_Y_RAD * 0.5);

    let bandIntensity = 0;
    let galUX = 1;
    let galUY = 0;
    let galUZ = 0;
    let normX = 0;
    let normY = 1;
    let normZ = 0;
    let dustOpacity = 0.85;
    let diskThickness = 0.065;
    let coreCol: readonly [number, number, number] = [1.0, 0.92, 0.82];
    let armCol: readonly [number, number, number] = [0.56, 0.72, 0.96];
    let hiiDensity = 0.55;
    let bulgeFactor = 1.0;
    let roGalX = 0.55;
    let roGalY = 0;
    let roGalZ = 0;
    let spiralPitch = 2.35;

    if (options.galaxy && !probe) {
      const viewCam = galaxyViewCamera();
      if (v2Recipe) {
        const gBasis = galaxyDiscBasis(v2Recipe.orientation);
        galUX = gBasis.u.x;
        galUY = gBasis.u.y;
        galUZ = gBasis.u.z;
        normX = gBasis.normal.x;
        normY = gBasis.normal.y;
        normZ = gBasis.normal.z;
      } else {
        const n = v2DiscNormal ?? GALACTIC_PLANE_NORMAL;
        normX = n.x;
        normY = n.y;
        normZ = n.z;
        let ux = 1 - normX * normX;
        let uy = -normX * normY;
        let uz = -normX * normZ;
        let uLen = Math.hypot(ux, uy, uz);
        if (uLen <= 1e-6) {
          ux = -normZ * normX;
          uy = -normZ * normY;
          uz = 1 - normZ * normZ;
          uLen = Math.hypot(ux, uy, uz);
        }
        if (uLen > 1e-6) {
          galUX = ux / uLen;
          galUY = uy / uLen;
          galUZ = uz / uLen;
        }
      }

      // `v = cross(u, normal)` matches `galaxyDiscBasis` handedness.
      const galVX = galUY * normZ - galUZ * normY;
      const galVY = galUZ * normX - galUX * normZ;
      const galVZ = galUX * normY - galUY * normX;

      const rGal = Math.max(options.galaxy.radius, 1);
      const rx = (viewCam.x - options.galaxy.centre.x) / rGal;
      const ry = (viewCam.y - options.galaxy.centre.y) / rGal;
      const rz = (viewCam.z - options.galaxy.centre.z) / rGal;

      roGalX = rx * galUX + ry * galUY + rz * galUZ;
      roGalY = rx * normX + ry * normY + rz * normZ;
      roGalZ = rx * galVX + ry * galVY + rz * galVZ;

      const distNorm = Math.hypot(roGalX, roGalY, roGalZ);
      const axialNorm = Math.abs(roGalY);
      bandIntensity = galaxyTransitionWeights(
        distNorm,
        axialNorm,
        v2Recipe?.morphology === 'elliptical',
      ).bandIntensity;
      dustOpacity = v2Recipe
        ? v2Recipe.morphology === 'elliptical'
          ? 0.08
          : v2Recipe.dustOpacity
        : 0.85;
      if (v2Recipe) {
        diskThickness = Math.max(0.035, Math.min(0.16, v2Recipe.diskThicknessFraction));
        coreCol = v2Recipe.coreColor;
        armCol = v2Recipe.outerArmColor;
        hiiDensity = v2Recipe.hiiDensity;
        bulgeFactor = v2Recipe.morphology === 'irregular' ? 0.35 : 1.0;
        spiralPitch = v2Recipe.spiralPitch;
      }
    }

    params[28] = basis.right.x;
    params[29] = basis.right.y;
    params[30] = basis.right.z;
    params[31] = tanHalfFovY;
    params[32] = basis.up.x;
    params[33] = basis.up.y;
    params[34] = basis.up.z;
    params[35] = aspect;
    params[36] = basis.forward.x;
    params[37] = basis.forward.y;
    params[38] = basis.forward.z;
    params[39] = bandIntensity;
    params[40] = galUX;
    params[41] = galUY;
    params[42] = galUZ;
    params[43] = dustOpacity;
    params[44] = normX;
    params[45] = normY;
    params[46] = normZ;
    params[47] = diskThickness;
    params[48] = coreCol[0];
    params[49] = coreCol[1];
    params[50] = coreCol[2];
    params[51] = hiiDensity;
    params[52] = armCol[0];
    params[53] = armCol[1];
    params[54] = armCol[2];
    params[55] = bulgeFactor;
    params[56] = roGalX;
    params[57] = roGalY;
    params[58] = roGalZ;
    params[59] = spiralPitch;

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
    params.fill(0, 36, 40);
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

  function writeGalaxy(
    time: number,
    width: number,
    height: number,
    frameSpinTime?: number,
  ): GalaxyFrame | null {
    const galaxy = options.galaxy;
    if (!galaxy) {
      lastGalaxy = null;
      lastGalaxyKey = '';
      lastGalaxyPackMeta = '';
      return null;
    }

    const v2Recipe = options.v2GalaxyRecipe ?? null;
    const spinEnabled = Boolean(v2Recipe && options.galaxySpinEnabled !== false);
    const spinTime = spinEnabled
      ? (frameSpinTime ?? wrapSpinTimeS(options.getSpinTime?.() ?? 0))
      : v2Recipe
        ? 0
        : time;
    const viewCam = galaxyViewCamera();

    const starFade = currentGalaxyStarFade();

    // Repack instances only when camera moves significantly relative to galaxy distances, or
    // viewport/tier changes; orbiting inside a star system only updates the 144-byte uniform.
    const key = `${viewCam.x},${viewCam.y},${viewCam.z},${viewCam.yaw},${viewCam.pitch},${width},${height},${qualityTier}`;
    if (key !== lastGalaxyKey || !lastGalaxy) {
      const aspect = width / Math.max(1, height);
      const scaleM = system ? displayScaleM(system) : 1e15;
      lastGalaxyScaleM = scaleM;
      const metaKey = `${width},${height},${qualityTier},${scaleM}`;
      const camDistM = Math.hypot(viewCam.x, viewCam.y, viewCam.z);
      const camDeltaM = Math.hypot(
        viewCam.x - lastGalaxyPackCamX,
        viewCam.y - lastGalaxyPackCamY,
        viewCam.z - lastGalaxyPackCamZ,
      );
      const repackThresholdM = Math.max(0.005 * LY_M, camDistM * 0.001);
      const canReuseInstances =
        Boolean(lastGalaxy) &&
        galaxy.version === 2 &&
        metaKey === lastGalaxyPackMeta &&
        camDeltaM < repackThresholdM;

      const discMotion = {
        centreUnits: {
          x: (galaxy.centre.x - viewCam.x) / scaleM,
          y: (galaxy.centre.y - viewCam.y) / scaleM,
          z: (galaxy.centre.z - viewCam.z) / scaleM,
        },
        radiusUnits: galaxy.radius / scaleM,
        normal: v2Recipe ? galaxyDiscBasis(v2Recipe.orientation).normal : GALACTIC_PLANE_NORMAL,
        spinRadPerS: spinEnabled ? GALAXY_MOTION_CONFIG.angularSpeedRadPerS : 0,
      };

      if (canReuseInstances && lastGalaxy) {
        const basis = cameraBasis(viewCam.yaw, viewCam.pitch);
        const viewProjection = multiply(reverseZProjection(aspect, NEAR_UNITS), viewFromBasis(basis));
        const next: GalaxyFrame = {
          ...lastGalaxy,
          viewProjection,
          cameraRight: basis.right,
          cameraUp: basis.up,
        };
        writeFrameInfo(
          galaxyParams,
          next,
          {
            resolve: next.resolve,
            gain: next.gain * starFade,
            exposure: next.exposure,
            time: spinTime,
          },
          discMotion,
        );
        device.queue.writeBuffer(galaxyUniform, 0, galaxyParams);
        lastGalaxy = next;
        lastGalaxyKey = key;
        lastGalaxyStarFade = starFade;
      } else {
        frameGalaxyRepacked = true;
        ensureGalaxyBufferCapacity(galaxy.stars.length + 512);
        const discNormal = v2Recipe ? galaxyDiscBasis(v2Recipe.orientation).normal : GALACTIC_PLANE_NORMAL;
        const legibility = galaxyLegibility(galaxy, viewCam, height, discNormal);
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

        writeFrameInfo(
          galaxyParams,
          next,
          {
            resolve: next.resolve,
            gain: next.gain * starFade,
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
        lastGalaxyPackMeta = metaKey;
        lastGalaxyPackCamX = viewCam.x;
        lastGalaxyPackCamY = viewCam.y;
        lastGalaxyPackCamZ = viewCam.z;
        lastGalaxyStarFade = starFade;
      }
    } else if (spinEnabled || starFade < 1 || lastGalaxyStarFade < 1) {
      galaxyParams[25] = lastGalaxy.gain * starFade;
      galaxyParams[27] = spinTime;
      device.queue.writeBuffer(galaxyUniform, 0, galaxyParams);
      lastGalaxyStarFade = starFade;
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
    _galaxyFrame: GalaxyFrame | null,
    frameSpinTime?: number,
  ): V2BodyFrame | null {
    const origin = options.v2GalaxyAddress ?? null;
    if (!origin || options.precision) {
      lastV2Bodies = null;
      lastV2HomeOpacity = 0;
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
    const spinEnabled = Boolean(v2Recipe && options.galaxySpinEnabled !== false);
    const spinTime = spinEnabled
      ? (frameSpinTime ?? wrapSpinTimeS(options.getSpinTime?.() ?? 0))
      : v2Recipe
        ? 0
        : time;
    let homeBodyOpacity = 0;
    if (options.galaxy) {
      const n = v2DiscNormal ?? GALACTIC_PLANE_NORMAL;
      const rGal = Math.max(options.galaxy.radius, 1);
      const rx = (viewCam.x - options.galaxy.centre.x) / rGal;
      const ry = (viewCam.y - options.galaxy.centre.y) / rGal;
      const rz = (viewCam.z - options.galaxy.centre.z) / rGal;
      const distNorm = Math.hypot(rx, ry, rz);
      const axialNorm = Math.abs(rx * n.x + ry * n.y + rz * n.z);
      homeBodyOpacity = galaxyTransitionWeights(
        distNorm,
        axialNorm,
        v2Recipe?.morphology === 'elliptical',
      ).homeBodyOpacity;
    }
    const camKeyX = homeBodyOpacity > 0.005 ? viewCam.x : Math.round(viewCam.x / 1e16);
    const camKeyY = homeBodyOpacity > 0.005 ? viewCam.y : Math.round(viewCam.y / 1e16);
    const camKeyZ = homeBodyOpacity > 0.005 ? viewCam.z : Math.round(viewCam.z / 1e16);
    const key = `${camKeyX},${camKeyY},${camKeyZ},${width},${height},${viewCam.yaw},${viewCam.pitch},${homeBodyOpacity.toFixed(3)},${options.seed},${origin.levels.join('.')}`;
    if (key !== lastV2BodyKey || !lastV2Bodies) {
      frameV2BodiesRepacked = true;
      const scaleM = system ? displayScaleM(system) : options.phenomenon ? options.phenomenon.radiusM : 1e15;
      lastV2HomeOpacity = homeBodyOpacity;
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
              spinRadPerS: spinEnabled ? GALAXY_MOTION_CONFIG.angularSpeedRadPerS : 0,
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
    } else if (spinEnabled) {
      v2BodyParams[27] = spinTime;
      device.queue.writeBuffer(v2BodyUniform, 0, v2BodyParams);
    }

    return lastV2Bodies;
  }

  function computeLocalLightDir(desc: V2PhenomenonDescriptor, isPrimary: boolean): void {
    const lodFlag = isPrimary ? 1.0 : 0.35;
    const lights = desc.lights;
    let best = lights?.[0];
    if (lights && lights.length > 1) {
      for (let i = 1; i < lights.length; i += 1) {
        const cand = lights[i]!;
        if (cand.pos.y > (best?.pos.y ?? -Infinity)) {
          best = cand;
        }
      }
    }
    if (!best || best.pos.y <= 0.05) {
      volLightDirScratch[0] = -0.16;
      volLightDirScratch[1] = 0.92;
      volLightDirScratch[2] = 0.34;
      volLightDirScratch[3] = lodFlag;
      return;
    }
    const len = Math.hypot(best.pos.x, best.pos.y, best.pos.z);
    if (len < 1e-6) {
      volLightDirScratch[0] = -0.16;
      volLightDirScratch[1] = 0.92;
      volLightDirScratch[2] = 0.34;
      volLightDirScratch[3] = lodFlag;
      return;
    }
    const wx = best.pos.x / len;
    const wy = best.pos.y / len;
    const wz = best.pos.z / len;
    const heroYaw = desc.subkindCode === NEBULA_MORPHOLOGY_CODE.horsehead ? 0.14 : 0.42;
    const heroPitch = desc.subkindCode === NEBULA_MORPHOLOGY_CODE.horsehead ? -0.08 : -0.26;
    const fzX = Math.sin(heroYaw) * Math.cos(heroPitch);
    const fzY = -Math.sin(heroPitch);
    const fzZ = Math.cos(heroYaw) * Math.cos(heroPitch);
    // cross((0,1,0), fz) = (fzZ, 0, -fzX)
    const fxLen = Math.hypot(fzZ, fzX) || 1;
    const fxX = fzZ / fxLen;
    const fxZ = -fzX / fxLen;
    // fy = cross(fz, fx)
    const fyX = fzY * fxZ;
    const fyY = fzZ * fxX - fzX * fxZ;
    const fyZ = -fzY * fxX;
    volLightDirScratch[0] = wx * fxX + wz * fxZ;
    volLightDirScratch[1] = wx * fyX + wy * fyY + wz * fyZ;
    volLightDirScratch[2] = wx * fzX + wy * fzY + wz * fzZ;
    volLightDirScratch[3] = lodFlag;
  }

  function resolveBakedVolume(
    desc: V2PhenomenonDescriptor,
    isPrimary: boolean,
  ): { readonly bindGroup: GPUBindGroup; readonly volume: LoadedNebulaVolume | null } {
    if (desc.kind === 'nebula') {
      let loaded: LoadedNebulaVolume | null = null;
      if (desc.renderAsset?.kind === 'nebula-volume' && desc.renderAsset.uri) {
        loaded = nebulaVolumeCache.getOrRequest(desc.renderAsset.uri);
      } else {
        loaded = proceduralNebulaBaker.getOrBake(desc, noiseLut.texture, noiseLut.sampler, isPrimary);
      }
      if (loaded) {
        volBoxGainScratch[0] = loaded.header.aspectX;
        volBoxGainScratch[1] = loaded.header.aspectY;
        volBoxGainScratch[2] = loaded.header.aspectZ;
        volBoxGainScratch[3] = loaded.header.emissionGain;
        computeLocalLightDir(desc, isPrimary);
        const heroes: readonly NebulaHeroDescriptor[] = isPrimary ? (loaded.header.heroes ?? []) : [];
        volHeroMetaScratch = {
          heroes,
          heroTileSize: loaded.header.heroH || 128,
          primaryLightDir: volLightDirScratch,
          hasHeroTint: loaded.hasHeroTint,
        };
        return { bindGroup: loaded.bindGroup, volume: loaded };
      }
    }
    volBoxGainScratch[0] = 0;
    volBoxGainScratch[1] = 0;
    volBoxGainScratch[2] = 0;
    volBoxGainScratch[3] = 0;
    volLightDirScratch[0] = -0.16;
    volLightDirScratch[1] = 0.92;
    volLightDirScratch[2] = 0.34;
    volLightDirScratch[3] = isPrimary ? 1.0 : 0.35;
    volHeroMetaScratch = {
      heroes: [],
      heroTileSize: 128,
      primaryLightDir: volLightDirScratch,
      hasHeroTint: false,
    };
    return { bindGroup: nebulaVolumeCache.fallbackBindGroup, volume: null };
  }

  function writePhenomenon(
    time: number,
    width: number,
    height: number,
    frameSpinTime?: number,
  ): void {
    volPhenomDrawBindGroups.length = 0;
    volPhenomVolBindGroups.length = 0;
    volPhenomIsImpostor.length = 0;
    sharpBehindVolBindGroups.length = 0;
    sharpBehindVolVolBindGroups.length = 0;
    sharpPhenomDrawBindGroups.length = 0;
    sharpPhenomVolBindGroups.length = 0;
    activePrimaryNebula = null;
    proceduralNebulaBaker.beginFrame(frame);
    nebulaImpostorCache.beginFrame(frame);
    const clearFgStarClip = (): void => {
      if (galaxyParams[36] !== 0) {
        galaxyParams.fill(0, 36, 40);
        device.queue.writeBuffer(galaxyUniform, 36 * 4, galaxyParams, 36, 4);
      }
    };
    fgStarBindGroupActive = false;
    if (options.precision) {
      clearFgStarClip();
      return;
    }
    const phenom = options.phenomenon ?? null;
    if (!phenom && nearbyPhenomena.length === 0) {
      clearFgStarClip();
      return;
    }

    const aspect = width / Math.max(1, height);
    const animTime = frameSpinTime ?? (options.getSpinTime ? wrapSpinTimeS(options.getSpinTime()) : time);
    const basis = cameraBasis(camera.yaw, camera.pitch);
    const viewProj = multiply(reverseZProjection(aspect, NEAR_UNITS), viewFromBasis(basis));
    cachedVolViewProj.set(viewProj);
    cachedVolBasis = basis;
    const sharedView = { basis, viewProj };
    const systemExposureCap =
      lastScene !== null ? 0.22 + 0.78 * Math.max(0, Math.min(1, lastScene.lod)) : 1;
    const nonNebulaCap = phenom && phenom.kind !== 'nebula' ? 0.42 : 1;
    const bgGasExposureCap = Math.min(systemExposureCap, nonNebulaCap);
    const galaxySpinActive = Boolean(
      options.v2GalaxyRecipe &&
        options.galaxy &&
        v2DiscNormal &&
        options.galaxySpinEnabled !== false &&
        animTime !== 0,
    );
    const nodeOffX = options.nodeOffsetM?.x ?? 0;
    const nodeOffY = options.nodeOffsetM?.y ?? 0;
    const nodeOffZ = options.nodeOffsetM?.z ?? 0;
    const drawList = phenomDrawListScratch;
    drawList.length = 0;
    let nearestVolCutoffM = Infinity;
    const considerVolCutoff = (dist: number, radiusM: number, opacity: number, kind: V2PhenomenonDescriptor['kind']): void => {
      if (!isVolumetricPhenomenonKind(kind) || opacity <= 0.08 || dist >= 1_500 * LY_M) return;
      const cutM = Math.max(0.05 * LY_M, dist - radiusM * 0.30);
      if (cutM < nearestVolCutoffM) nearestVolCutoffM = cutM;
    };
    const pushDrawEntry = (
      bindGroup: GPUBindGroup,
      volBindGroup: GPUBindGroup,
      dist: number,
      volumetric: boolean,
      impostor: boolean = false,
    ): void => {
      const slot = phenomDrawPool[drawList.length];
      if (!slot) return;
      slot.bindGroup = bindGroup;
      slot.volBindGroup = volBindGroup;
      slot.dist = dist;
      slot.volumetric = volumetric;
      slot.impostor = impostor;
      drawList.push(slot);
    };

    const enqueuePhenomenon = (
      desc: V2PhenomenonDescriptor,
      uniformBuf: GPUBuffer,
      uniformData: Float32Array,
      liveBindGroup: GPUBindGroup,
      rawOpacity: number,
      dist: number,
      centerOffsetM?: Vec3,
      isPrimary: boolean = false,
    ): void => {
      const { bindGroup: volBg, volume } = resolveBakedVolume(desc, isPrimary);
      const volumetric = isVolumetricPhenomenonKind(desc.kind);
      let liveOpacity = rawOpacity;
      let splatDistFade = 1;
      let impostorOnly = false;

      if (desc.kind === 'nebula' && dist > 1e-6) {
        const hasBaked = volBoxGainScratch[3]! > 0.001;
        const rBound = computeImpostorBoundR(hasBaked, [
          volBoxGainScratch[0]!,
          volBoxGainScratch[1]!,
          volBoxGainScratch[2]!,
        ]);
        const distR = dist / Math.max(desc.radiusM, 1);
        const { startR } = computeImpostorRange(rBound);
        const fadeEndR = startR * 0.90;
        const fadeSpanR = Math.max(0.5, startR * 0.42);
        const st = Math.max(0, Math.min(1, (fadeEndR - distR) / fadeSpanR));
        splatDistFade = st * st * (3 - 2 * st);

        const impBlend = computeImpostorBlend(distR, rBound);
        if (impBlend > 0.001) {
          const offset = centerOffsetM ?? { x: 0, y: 0, z: 0 };
          const dir: Vec3 = {
            x: (offset.x - camera.x) / dist,
            y: (offset.y - camera.y) / dist,
            z: (offset.z - camera.z) / dist,
          };
          const impCmd = nebulaImpostorCache.requestAndPrepareDraw(
            {
              key: formatAddress(desc.address),
              frameIndex: frame,
              desc,
              camera,
              centerOffsetM: offset,
              animTime,
              dir,
              distR,
              rBound,
              bakedAssetReady: hasBaked,
              volBindGroup: volBg,
              volumeBoxGain: volBoxGainScratch,
              volumeHeroMeta: volHeroMetaScratch,
            },
            viewProj,
            rawOpacity * impBlend,
          );
          if (impCmd) {
            pushDrawEntry(impCmd.drawBindGroup, volBg, dist, true, true);
            if (impBlend >= 0.999) {
              impostorOnly = true;
            } else {
              liveOpacity = rawOpacity * (1 - impBlend);
            }
          }
        }
      }

      if (isPrimary && desc.kind === 'nebula' && (!activePrimaryNebula || dist < activePrimaryNebula.distM)) {
        activePrimaryNebula = {
          key: formatAddress(desc.address),
          desc,
          volume,
          volBindGroup: volBg,
          volBoxGain: [
            volBoxGainScratch[0]!,
            volBoxGainScratch[1]!,
            volBoxGainScratch[2]!,
            volBoxGainScratch[3]!,
          ],
          centerOffsetM: centerOffsetM ?? { x: 0, y: 0, z: 0 },
          opacity: rawOpacity,
          splatOpacity: impostorOnly ? 0 : liveOpacity * splatDistFade,
          distM: dist,
        };
      }

      if (impostorOnly) {
        return;
      }

      const temporalMod = volumetric ? (frame % 64) + 1 : 0;
      writePhenomenonUniform(
        uniformData,
        desc,
        camera,
        aspect,
        animTime,
        liveOpacity,
        centerOffsetM,
        sharedView,
        volBoxGainScratch,
        volHeroMetaScratch,
        temporalMod,
      );
      device.queue.writeBuffer(uniformBuf, 0, uniformData);
      pushDrawEntry(liveBindGroup, volBg, dist, volumetric, false);
    };

    if (phenom && !isTransparentLandmarkAnchor(phenom)) {
      const dist = Math.sqrt(camera.x * camera.x + camera.y * camera.y + camera.z * camera.z);
      considerVolCutoff(dist, phenom.radiusM, phenomenonOpacity, phenom.kind);
      enqueuePhenomenon(
        phenom,
        phenomenonUniform,
        phenomenonParams,
        phenomenonBindGroup,
        phenomenonOpacity,
        dist,
        undefined,
        true,
      );
    }
    if (nearbyPhenomena.length > 0) {
      const visible = phenomVisibleScratch;
      visible.length = 0;
      const tanHalfFovY = Math.tan(FOV_Y_RAD * 0.5);
      const rightX = basis.right.x;
      const rightY = basis.right.y;
      const rightZ = basis.right.z;
      const upX = basis.up.x;
      const upY = basis.up.y;
      const upZ = basis.up.z;
      const fwdX = basis.forward.x;
      const fwdY = basis.forward.y;
      const fwdZ = basis.forward.z;
      const camX = camera.x;
      const camY = camera.y;
      const camZ = camera.z;

      for (let idx = 0; idx < nearbyPhenomena.length; idx += 1) {
        const target = nearbyPhenomena[idx]!;
        let liveOffsetM = target.offsetM;
        if (galaxySpinActive && target.unrotatedPosM && options.galaxy && v2DiscNormal) {
          const rot = rotateGalacticPosition(
            target.unrotatedPosM,
            options.galaxy.centre,
            v2DiscNormal,
            options.galaxy.radius,
            animTime,
          );
          liveOffsetM = {
            x: rot.x - nodeOffX,
            y: rot.y - nodeOffY,
            z: rot.z - nodeOffZ,
          };
        }
        const dx = liveOffsetM.x - camX;
        const dy = liveOffsetM.y - camY;
        const dz = liveOffsetM.z - camZ;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const rawMax = phenomenonMaxVisibleDistM(target.desc);
        const maxDist =
          target.maxVisibleDistM !== undefined ? Math.min(rawMax, target.maxVisibleDistM) : rawMax;
        if (!target.alwaysVisible && dist >= maxDist) continue;
        const forwardDot = dx * fwdX + dy * fwdY + dz * fwdZ;
        const rightDot = dx * rightX + dy * rightY + dz * rightZ;
        const upDot = dx * upX + dy * upY + dz * upZ;
        const boundR =
          target.desc.radiusM *
          (target.desc.kind === 'black-hole' ? 4.2 : target.desc.kind === 'nebula' ? 5.2 : 3.6);
        if (
          !target.alwaysVisible &&
          !isPhenomenonInFrustum(rightDot, upDot, forwardDot, dist, boundR, tanHalfFovY, aspect)
        ) {
          continue;
        }
        let distFade: number;
        if (target.alwaysVisible) {
          distFade = 1;
        } else if (dist >= maxDist) {
          distFade = 0;
        } else if (target.maxVisibleDistM !== undefined) {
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
        const isImmersedNebula = target.desc.kind === 'nebula' && dist < target.desc.radiusM * 2.25;
        const outsideBackT =
          target.desc.kind === 'nebula'
            ? Math.max(0, Math.min(1, (dist / Math.max(target.desc.radiusM, 1) - 2.05) / 0.55))
            : 1;
        const rawBackFade =
          forwardDot < 0 ? Math.max(0, 1 + forwardDot / (target.desc.radiusM * 3)) : 1;
        const backFade = 1 - outsideBackT * (1 - rawBackFade);
        const insideFade =
          target.desc.kind === 'nebula'
            ? target.alwaysVisible
              ? 1
              : 0.85 + 0.15 * Math.min(1, dist / (target.desc.radiusM * 1.8))
            : 1;
        const isBgGas =
          !target.alwaysVisible &&
          (target.desc.kind === 'nebula' || target.desc.kind === 'supernova');
        const focusCap = isImmersedNebula ? Math.max(bgGasExposureCap, 0.95) : isBgGas ? bgGasExposureCap : 1;
        visible.push({
          target,
          dist,
          opacity: distFade * backFade * insideFade * focusCap,
          liveOffsetM,
          alwaysVisible: target.alwaysVisible,
        });
      }
      const mainDist = Math.hypot(camera.x, camera.y, camera.z);
      const effectiveSlots =
        phenom?.kind === 'black-hole' && mainDist < phenom.radiusM * 14
          ? 3
          : MAX_NEARBY_PHENOMENA;
      const selected = selectBudgetedPhenomena(visible, effectiveSlots, 0.65);
      const anchorMode = Boolean(phenom && isTransparentLandmarkAnchor(phenom));
      let primaryNearbyIdx = -1;
      if (anchorMode) {
        let bestD = Infinity;
        for (let i = 0; i < selected.length; i += 1) {
          const e = selected[i]!;
          if (
            e.target.desc.kind === 'nebula' &&
            e.opacity > 0.001 &&
            !isTransparentLandmarkAnchor(e.target.desc) &&
            e.dist < bestD
          ) {
            bestD = e.dist;
            primaryNearbyIdx = i;
          }
        }
      }
      for (let i = 0; i < selected.length; i += 1) {
        const entry = selected[i]!;
        if (entry.opacity <= 0.001 || isTransparentLandmarkAnchor(entry.target.desc)) continue;
        const slot = nearbyPhenomSlots[i]!;
        considerVolCutoff(entry.dist, entry.target.desc.radiusM, entry.opacity, entry.target.desc.kind);
        const isApproachHero = Boolean(entry.alwaysVisible && entry.target.desc.kind === 'nebula');
        enqueuePhenomenon(
          entry.target.desc,
          slot.uniform,
          slot.params,
          slot.bindGroup,
          entry.opacity,
          entry.dist,
          entry.liveOffsetM,
          i === primaryNearbyIdx || isApproachHero,
        );
      }
    }

    drawList.sort((a, b) => b.dist - a.dist);
    let nearestVolDist = Infinity;
    for (let i = 0; i < drawList.length; i += 1) {
      const entry = drawList[i]!;
      if (entry.volumetric) {
        volPhenomDrawBindGroups.push(entry.bindGroup);
        volPhenomVolBindGroups.push(entry.volBindGroup);
        volPhenomIsImpostor.push(entry.impostor);
        if (entry.dist < nearestVolDist) nearestVolDist = entry.dist;
      }
    }
    for (let i = 0; i < drawList.length; i += 1) {
      const entry = drawList[i]!;
      if (entry.volumetric) continue;
      if (volPhenomDrawBindGroups.length > 0 && entry.dist > nearestVolDist) {
        sharpBehindVolBindGroups.push(entry.bindGroup);
        sharpBehindVolVolBindGroups.push(entry.volBindGroup);
      } else {
        sharpPhenomDrawBindGroups.push(entry.bindGroup);
        sharpPhenomVolBindGroups.push(entry.volBindGroup);
      }
    }

    if (
      volPhenomDrawBindGroups.length > 0 &&
      nearestVolCutoffM < 1_500 * LY_M &&
      lastGalaxy !== null &&
      lastGalaxy.count > 0 &&
      lastGalaxyScaleM > 0
    ) {
      const fgCutoffUnits = nearestVolCutoffM / lastGalaxyScaleM;
      galaxyParams[36] = fgCutoffUnits;
      galaxyParams[37] = 0;
      device.queue.writeBuffer(galaxyUniform, 36 * 4, galaxyParams, 36, 4);

      fgGalaxyParams.set(galaxyParams);
      fgGalaxyParams[36] = 0;
      fgGalaxyParams[37] = fgCutoffUnits;
      fgGalaxyParams[38] = 0;
      fgGalaxyParams[39] = 0;
      device.queue.writeBuffer(fgGalaxyUniform, 0, fgGalaxyParams);
      fgStarBindGroupActive = true;
    } else if (galaxyParams[36] !== 0) {
      galaxyParams.fill(0, 36, 40);
      device.queue.writeBuffer(galaxyUniform, 36 * 4, galaxyParams, 36, 4);
    }
  }

  function packBodyInstance(
    dest: Float32Array,
    base: number,
    body: ScenePlanet,
    detail: number,
    cubemapSlot: number = -1,
  ): void {
    dest[base + 0] = body.center.x;
    dest[base + 1] = body.center.y;
    dest[base + 2] = body.center.z;
    dest[base + 3] = body.radius;
    dest[base + 4] = body.color[0];
    dest[base + 5] = body.color[1];
    dest[base + 6] = body.color[2];
    dest[base + 7] = body.atmosphere;
    dest[base + 8] = body.tiltRad;
    dest[base + 9] = body.spinRad;
    dest[base + 10] = body.surfaceSeed;
    dest[base + 11] = body.surfaceClass;
    dest[base + 12] = detail;
    dest[base + 13] = body.ringInnerRatio;
    dest[base + 14] = body.ringOuterRatio;
    dest[base + 15] = body.ringOpacity * (body.ringStyle >= 0.5 ? 1 : -1);
    dest[base + 16] = body.visualProfile;
    dest[base + 17] = body.oblateness;
    dest[base + 18] = body.surfaceSeed * 0.73 + 0.19;
    dest[base + 19] = cubemapSlot;
  }

  const systemCacheIds = new WeakMap<StarSystem, number>();
  let nextSystemCacheId = 1;
  const getSystemCacheId = (sys: StarSystem): number => {
    let id = systemCacheIds.get(sys);
    if (id === undefined) {
      id = nextSystemCacheId;
      nextSystemCacheId += 1;
      systemCacheIds.set(sys, id);
    }
    return id;
  };

  function writeScene(
    time: number,
    width: number,
    height: number,
    lod: number,
    frameSpinTime: number = time,
  ): SceneFrame | null {
    let useApproach = false;
    let relCam = camera;
    let sceneLod = lod;
    let activeSystem = system;

    if (approachSystem) {
      const relX = camera.x - approachSystem.offsetM.x;
      const relY = camera.y - approachSystem.offsetM.y;
      const relZ = camera.z - approachSystem.offsetM.z;
      const approachDistM = Math.hypot(relX, relY, relZ);
      const homeDistM = Math.hypot(camera.x, camera.y, camera.z);
      if (approachDistM < APPROACH_SYSTEM_MAX_DIST_M && (!system || approachDistM < homeDistM)) {
        useApproach = true;
        activeSystem = approachSystem.system;
        relCam = { ...camera, x: relX, y: relY, z: relZ };
        sceneLod = computeApproachSystemLod(approachDistM, displayScaleM(activeSystem));
      }
    }

    let homeExitVis = 1;
    if (!useApproach && activeSystem && options.v2GalaxyAddress) {
      const homeDistM = Math.hypot(camera.x, camera.y, camera.z);
      if (lod < 0.05 && homeDistM >= APPROACH_SYSTEM_MAX_DIST_M * 1.1) {
        activeSystem = null;
      } else {
        const departLod = computeApproachSystemLod(homeDistM, displayScaleM(activeSystem));
        sceneLod = Math.max(lod, departLod);
        if (homeDistM > 22 * LY_M) {
          const t = Math.max(
            0,
            Math.min(1, (homeDistM - 22 * LY_M) / (APPROACH_SYSTEM_MAX_DIST_M - 22 * LY_M)),
          );
          homeExitVis = 1 - t * t * (3 - 2 * t);
        }
      }
    }

    if (!activeSystem) {
      activeSceneUsesApproach = false;
      moonOrbitVertexCount = 0;
      currentStarExoticMode = 0;
      lastScene = null;
      return null;
    }
    activeSceneUsesApproach = useApproach;
    const aspect = width / Math.max(1, height);
    const scene = buildSceneFrame(
      activeSystem,
      relCam,
      time,
      aspect,
      height,
      sceneLod,
      useApproach ? { orbitScaleMode: activeOrbitMode } : systemViewOptions,
    );
    lastScene = scene;

    sceneParams.set(scene.viewProjection, 0);
    sceneParams[16] = scene.starCenter.x;
    sceneParams[17] = scene.starCenter.y;
    sceneParams[18] = scene.starCenter.z;
    sceneParams[19] = scene.starRadius;
    sceneParams[20] = scene.starColor[0];
    sceneParams[21] = scene.starColor[1];
    sceneParams[22] = scene.starColor[2];
    sceneParams[23] = scene.starCoreRadius;

    const starMorph = resolveStarMorphology(activeSystem.star);
    currentStarExoticMode = starMorph.exoticMode;
    const basis = cameraBasis(camera.yaw, camera.pitch);
    sceneParams[24] = basis.right.x;
    sceneParams[25] = basis.right.y;
    sceneParams[26] = basis.right.z;
    sceneParams[27] = starMorph.windStyle;
    sceneParams[28] = basis.up.x;
    sceneParams[29] = basis.up.y;
    sceneParams[30] = basis.up.z;
    sceneParams[31] = starMorph.oblateness;

    sceneParams[32] = time;
    sceneParams[33] = scene.bodies.length;
    sceneParams[34] = scene.nearUnits;
    sceneParams[35] = aspect;
    sceneParams[36] = scene.lod;
    sceneParams[37] = height / (2 * Math.tan(FOV_Y_RAD / 2));
    sceneParams[38] = 0;
    sceneParams[39] = lod;
    const firstPlanet = activeSystem.planets[0];
    const starIdentityKey = `${options.seed}|${activeSystem.star.class}|${activeSystem.star.archetype ?? 'main-sequence'}|${activeSystem.star.spectralType ?? ''}|${Math.round(activeSystem.star.temperatureK)}|${activeSystem.star.radiusM.toExponential(4)}|${activeSystem.planets.length}|${firstPlanet?.name ?? 'solo'}|${firstPlanet ? firstPlanet.semiMajorAxisM.toExponential(4) : '0'}`;
    const starSeed = seedUnit(starIdentityKey);
    const rawStarRotTimeS = options.getStarActivityTime ? options.getStarActivityTime() : time;
    const starRotTimeS = Number.isFinite(rawStarRotTimeS) ? rawStarRotTimeS : 0;
    const starFluidTimeS = wrapSpinTimeS(
      options.getStarFluidTime
        ? options.getStarFluidTime()
        : frameSpinTime !== 0
          ? frameSpinTime
          : time,
    );
    const starRotRad = computeStarRotationAngleRad(starRotTimeS, starSeed);

    sceneParams[40] = scene.starTemperatureK;
    sceneParams[41] = starFluidTimeS;
    sceneParams[42] = starSeed;
    sceneParams[43] = homeExitVis;
    sceneParams[44] = basis.forward.x;
    sceneParams[45] = basis.forward.y;
    sceneParams[46] = basis.forward.z;
    sceneParams[47] = starRotRad;
    device.queue.writeBuffer(sceneUniform, 0, sceneParams);
    starCubemaps.updateActivity(
      starSeed,
      scene.starTemperatureK,
      starRotTimeS,
      starFluidTimeS,
      scene.lod < 0.76,
      false,
      starMorph,
    );

    if (scene.companionStar && scene.lod < 0.76) {
      const comp = scene.companionStar;
      const compMorph = resolveStarMorphology(comp.star);
      companionSceneParams.set(sceneParams);
      companionSceneParams[16] = comp.center.x;
      companionSceneParams[17] = comp.center.y;
      companionSceneParams[18] = comp.center.z;
      companionSceneParams[19] = comp.glareRadius;
      companionSceneParams[20] = comp.star.color[0];
      companionSceneParams[21] = comp.star.color[1];
      companionSceneParams[22] = comp.star.color[2];
      companionSceneParams[23] = comp.coreRadius;
      companionSceneParams[27] = compMorph.windStyle;
      companionSceneParams[31] = compMorph.oblateness;
      companionSceneParams[40] = comp.star.temperatureK;
      companionSceneParams[42] = seedUnit(`${starIdentityKey}|companion`);
      companionSceneParams[47] = comp.spinRad;
      device.queue.writeBuffer(companionSceneUniform, 0, companionSceneParams);

      const compActivity = evaluateStarActivity(
        companionSceneParams[42],
        comp.star.temperatureK,
        starRotTimeS,
        starFluidTimeS,
        {
          ...compMorph,
          spotSuppression: Math.max(compMorph.spotSuppression, 0.92),
        },
      );
      packStarActivityUniform(companionActivityData, compActivity);
      device.queue.writeBuffer(companionActivityBuffer, 0, companionActivityData);

      if (comp.tidalBridge) {
        bridgeActivityData.fill(0);
        bridgeActivityData[12] = starMorph.windStyle;
        bridgeActivityData[15] = 3.0;
        bridgeActivityData[16] = comp.center.x - scene.starCenter.x;
        bridgeActivityData[17] = comp.center.y - scene.starCenter.y;
        bridgeActivityData[18] = comp.center.z - scene.starCenter.z;
        bridgeActivityData[19] = comp.coreRadius;
        device.queue.writeBuffer(bridgeActivityBuffer, 0, bridgeActivityData);
      }
    }

    const count = Math.min(scene.bodies.length, MAX_BODIES);
    instanceData.fill(0);
    atmoInstanceData.fill(0);
    activeMeshBuckets.length = 0;
    atmoInstanceCount = 0;
    const focalPx = height / (2 * Math.tan(FOV_Y_RAD / 2));

    const buckets: Array<Array<{ body: ScenePlanet; detail: number; bodyKey: string | null }>> =
      Array.from({ length: bodyMeshes.length }, () => []);
    const bakeRequests: PlanetBakeRequest[] = [];
    const systemPrefix = `${options.seed}:sys${getSystemCacheId(activeSystem)}:`;

    for (let index = 0; index < count; index += 1) {
      const body = scene.bodies[index]!;
      const distance = Math.max(1e-9, Math.hypot(body.center.x, body.center.y, body.center.z));
      const radiusPx = (body.radius / distance) * focalPx;
      const detail = Math.min(1, Math.max(0, radiusPx / 42));
      const meshIdx =
        body.meshKind >= BODY_MESH_KIND.sphere && body.meshKind < bodyMeshes.length
          ? body.meshKind
          : BODY_MESH_KIND.sphere;
      let bodyKey: string | null = null;
      if (isCubemapBakeableProfile(body.visualProfile, meshIdx) && detail >= PLANET_CUBEMAP_MIN_DETAIL) {
        bodyKey = `${systemPrefix}${body.id}`;
        bakeRequests.push({
          bodyKey,
          id: body.id,
          profile: body.visualProfile,
          meshKind: meshIdx,
          detail,
          surfaceSeed: body.surfaceSeed,
          color: body.color,
        });
      }
      buckets[meshIdx]!.push({ body, detail, bodyKey });

      if (hasAtmosphereShell(body)) {
        packBodyInstance(atmoInstanceData, atmoInstanceCount * INSTANCE_FLOATS, body, detail, -1);
        atmoInstanceCount += 1;
      }
    }

    const readyCubemaps = planetCubemaps.prepareFrame(frame, bakeRequests);

    let cursor = 0;
    for (let meshIndex = 0; meshIndex < buckets.length; meshIndex += 1) {
      const entries = buckets[meshIndex]!;
      if (entries.length === 0) continue;
      const firstInstance = cursor;
      for (const entry of entries) {
        const cubemapSlot = entry.bodyKey !== null ? (readyCubemaps.get(entry.bodyKey) ?? -1) : -1;
        packBodyInstance(instanceData, cursor * INSTANCE_FLOATS, entry.body, entry.detail, cubemapSlot);
        cursor += 1;
      }
      activeMeshBuckets.push({ meshIndex, firstInstance, instanceCount: entries.length });
    }

    if (count > 0) device.queue.writeBuffer(instanceBuffer, 0, instanceData, 0, count * INSTANCE_FLOATS);
    if (atmoInstanceCount > 0) {
      device.queue.writeBuffer(
        atmoInstanceBuffer,
        0,
        atmoInstanceData,
        0,
        atmoInstanceCount * INSTANCE_FLOATS,
      );
    }

    const ringCount = Math.min(scene.rings.length, MAX_RINGS);
    if (ringCount > 0) {
      ringInstanceData.fill(0);
      for (let i = 0; i < ringCount; i += 1) {
        const ring = scene.rings[i]!;
        const base = i * RING_INSTANCE_FLOATS;
        ringInstanceData[base + 0] = ring.center.x;
        ringInstanceData[base + 1] = ring.center.y;
        ringInstanceData[base + 2] = ring.center.z;
        ringInstanceData[base + 3] = ring.outerRadius;
        ringInstanceData[base + 4] = ring.color[0];
        ringInstanceData[base + 5] = ring.color[1];
        ringInstanceData[base + 6] = ring.color[2];
        ringInstanceData[base + 7] = ring.opacity;
        ringInstanceData[base + 8] = ring.tiltRad;
        ringInstanceData[base + 9] = ring.innerNorm;
        ringInstanceData[base + 10] = ring.planetRadius;
        ringInstanceData[base + 11] = ring.style;
        ringInstanceData[base + 12] = ring.seed;
      }
      device.queue.writeBuffer(ringInstanceBuffer, 0, ringInstanceData, 0, ringCount * RING_INSTANCE_FLOATS);
    }

    const cometCount = Math.min(scene.comets.length, MAX_COMETS);
    if (cometCount > 0) {
      cometInstanceData.fill(0);
      for (let i = 0; i < cometCount; i += 1) {
        const comet = scene.comets[i]!;
        const base = i * COMET_INSTANCE_FLOATS;
        cometInstanceData[base + 0] = comet.center.x;
        cometInstanceData[base + 1] = comet.center.y;
        cometInstanceData[base + 2] = comet.center.z;
        cometInstanceData[base + 3] = comet.comaRadius;
        cometInstanceData[base + 4] = comet.tailDir.x;
        cometInstanceData[base + 5] = comet.tailDir.y;
        cometInstanceData[base + 6] = comet.tailDir.z;
        cometInstanceData[base + 7] = comet.tailLength;
        cometInstanceData[base + 8] = comet.tailTint[0];
        cometInstanceData[base + 9] = comet.tailTint[1];
        cometInstanceData[base + 10] = comet.tailTint[2];
        cometInstanceData[base + 11] = comet.intensity;
        cometInstanceData[base + 12] = comet.dustTint[0];
        cometInstanceData[base + 13] = comet.dustTint[1];
        cometInstanceData[base + 14] = comet.dustTint[2];
        cometInstanceData[base + 15] = comet.seed;
      }
      device.queue.writeBuffer(cometInstanceBuffer, 0, cometInstanceData, 0, cometCount * COMET_INSTANCE_FLOATS);
    }

    moonOrbitVertexCount = 0;
    if (scene.moonOrbits.length > 0) {
      let floatOffset = 0;
      for (const mOrbit of scene.moonOrbits) {
        const segs = mOrbit.points.length;
        if (segs < 3 || moonOrbitVertexCount + segs * 2 > MAX_MOON_ORBIT_VERTICES) break;
        const [r, g, b, a] = mOrbit.focused
          ? [0.64, 0.80, 1.0, 0.52]
          : [0.46, 0.62, 0.82, 0.28];
        for (let i = 0; i < segs; i += 1) {
          const p0 = mOrbit.points[i]!;
          const p1 = mOrbit.points[(i + 1) % segs]!;
          moonOrbitData[floatOffset++] = mOrbit.parentCenter.x + p0.x;
          moonOrbitData[floatOffset++] = mOrbit.parentCenter.y + p0.y;
          moonOrbitData[floatOffset++] = mOrbit.parentCenter.z + p0.z;
          moonOrbitData[floatOffset++] = -mOrbit.orbitRadiusUnits;
          moonOrbitData[floatOffset++] = r;
          moonOrbitData[floatOffset++] = g;
          moonOrbitData[floatOffset++] = b;
          moonOrbitData[floatOffset++] = a;

          moonOrbitData[floatOffset++] = mOrbit.parentCenter.x + p1.x;
          moonOrbitData[floatOffset++] = mOrbit.parentCenter.y + p1.y;
          moonOrbitData[floatOffset++] = mOrbit.parentCenter.z + p1.z;
          moonOrbitData[floatOffset++] = -mOrbit.orbitRadiusUnits;
          moonOrbitData[floatOffset++] = r;
          moonOrbitData[floatOffset++] = g;
          moonOrbitData[floatOffset++] = b;
          moonOrbitData[floatOffset++] = a;
          moonOrbitVertexCount += 2;
        }
      }
      if (moonOrbitVertexCount > 0) {
        device.queue.writeBuffer(moonOrbitBuffer, 0, moonOrbitData, 0, moonOrbitVertexCount * ORBIT_FLOATS);
      }
    }

    return scene;
  }

  function ensureDepth(width: number, height: number): GPUTextureView {
    if (!depth || !depthViewCached || depth.width !== width || depth.height !== height) {
      depth?.destroy();
      depth = device.createTexture({
        label: 'depth',
        size: [width, height],
        format: DEPTH_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      depthViewCached = depth.createView();
    }
    return depthViewCached;
  }

  function ensureSceneHdr(width: number, height: number): GPUTextureView {
    if (!sceneHdr || !sceneHdrViewCached || sceneHdr.width !== width || sceneHdr.height !== height) {
      sceneHdr?.destroy();
      sceneHdr = device.createTexture({
        label: 'scene hdr',
        size: [width, height],
        format: SCENE_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      sceneHdrViewCached = sceneHdr.createView();
    }
    return sceneHdrViewCached;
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
          clearValue: { r: 0.003, g: 0.004, b: 0.008, a: 1 },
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
    targetView: GPUTextureView,
    depthView: GPUTextureView,
    sceneHdrView: GPUTextureView,
    hdrView: GPUTextureView | null,
    hdrBindGroup: GPUBindGroup | null,
    width: number,
    height: number,
    postOpts: PostEncodeOptions,
    useTimestamps: boolean = false,
  ): void {
    planetCubemaps.encodePendingBakes(encoder);
    starCubemaps.encodePendingUpdates(encoder);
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

      hdrPass.setBindGroup(1, skyBindGroup);
      hdrPass.setBindGroup(2, phenomenonLutBindGroup);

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

      if (hasV2 && hasHome && Boolean(options.v2GalaxyRecipe) && lastV2HomeOpacity > 0.005) {
        hdrPass.setPipeline(galaxyDustPipeline);
        hdrPass.setBindGroup(0, v2BodyBindGroup);
        hdrPass.setVertexBuffer(0, v2BodyBuffer);
        hdrPass.draw(6, 1, 0, 0);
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

    const hasVolPhenom = volPhenomDrawBindGroups.length > 0 && !options.precision;
    let pass = encoder.beginRenderPass({
      label: 'stage0 pass',
      colorAttachments: [
        {
          view: sceneHdrView,
          clearValue: { r: 0.00035, g: 0.00055, b: 0.0013, a: 1 },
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
            timestampWrites: hasVolPhenom
              ? {
                  querySet: timestampQuerySet,
                  beginningOfPassWriteIndex: 2,
                }
              : {
                  querySet: timestampQuerySet,
                  beginningOfPassWriteIndex: 2,
                  endOfPassWriteIndex: 3,
                },
          }
        : {}),
    });

    pass.setPipeline(skyPipeline);
    pass.setBindGroup(0, skyBindGroup);
    pass.setBindGroup(1, phenomenonLutBindGroup);
    pass.draw(3);
    frameDrawCalls += 1;

    // Composite the tone-mapped galaxy HDR buffer additively over the sky before the orrery.
    if (
      hdrBindGroup &&
      (lastGalaxy?.count ?? 0) + (lastField?.count ?? 0) + (lastV2Bodies?.count ?? 0) > 0
    ) {
      pass.setPipeline(galaxyCompositePipeline);
      pass.setBindGroup(0, galaxyBindGroup);
      pass.setBindGroup(1, skyBindGroup);
      pass.setBindGroup(2, phenomenonLutBindGroup);
      pass.setBindGroup(3, hdrBindGroup);
      pass.draw(3);
      frameDrawCalls += 1;
    }

    const encodePhenomenonBatch = (
      targetPass: GPURenderPassEncoder,
      pipeline: GPURenderPipeline,
      drawGroups: readonly GPUBindGroup[],
      volGroups: readonly GPUBindGroup[],
    ): void => {
      targetPass.setPipeline(pipeline);
      targetPass.setBindGroup(1, phenomenonLutBindGroup);
      for (let idx = 0; idx < drawGroups.length; idx += 1) {
        targetPass.setBindGroup(0, drawGroups[idx]!);
        targetPass.setBindGroup(2, volGroups[idx]!);
        targetPass.draw(6);
        frameDrawCalls += 1;
      }
    };

    if (sharpBehindVolBindGroups.length > 0 && !options.precision) {
      encodePhenomenonBatch(pass, phenomenonPipeline, sharpBehindVolBindGroups, sharpBehindVolVolBindGroups);
    }

    if (hasVolPhenom) {
      pass.end();
      nebulaImpostorCache.encodePendingBakes(encoder, volPhenomenonPipeline, phenomenonLutBindGroup);

      const { pass: volPass } = volumetricPass.beginAdaptivePass(encoder, width, height);
      let activeVolPipeline: GPURenderPipeline | null = null;
      for (let idx = 0; idx < volPhenomDrawBindGroups.length; idx += 1) {
        const isImpostor = volPhenomIsImpostor[idx] === true;
        const targetPipeline = isImpostor ? nebulaImpostorCache.drawPipeline : volPhenomenonPipeline;
        if (activeVolPipeline !== targetPipeline) {
          volPass.setPipeline(targetPipeline);
          if (isImpostor) {
            volPass.setBindGroup(1, nebulaImpostorCache.atlasBindGroup);
          } else {
            volPass.setBindGroup(1, phenomenonLutBindGroup);
          }
          activeVolPipeline = targetPipeline;
        }
        volPass.setBindGroup(0, volPhenomDrawBindGroups[idx]!);
        if (!isImpostor) {
          volPass.setBindGroup(2, volPhenomVolBindGroups[idx]!);
        }
        volPass.draw(6);
        frameDrawCalls += 1;
      }

      if (
        activePrimaryNebula &&
        activePrimaryNebula.volume?.splatData &&
        activePrimaryNebula.volume.splatData.length > 0 &&
        activePrimaryNebula.splatOpacity > 0.004
      ) {
        const cOff = activePrimaryNebula.centerOffsetM;
        const drawnSplats = nebulaSplatRenderer.encode(volPass, {
          splatData: activePrimaryNebula.volume.splatData,
          viewProj: cachedVolViewProj,
          cameraPosM: {
            x: camera.x - cOff.x,
            y: camera.y - cOff.y,
            z: camera.z - cOff.z,
          },
          radiusM: activePrimaryNebula.desc.radiusM,
          basis: cachedVolBasis,
          subkind: activePrimaryNebula.desc.subkindCode,
          opacity: activePrimaryNebula.splatOpacity,
          volBoxGain: activePrimaryNebula.volBoxGain,
          volumeBindGroup: activePrimaryNebula.volBindGroup,
        });
        if (drawnSplats > 0) {
          frameDrawCalls += 1;
        }
      }
      volPass.end();

      const phenomOpt = options.phenomenon ?? null;
      const focalKey = activePrimaryNebula?.key ?? (phenomOpt ? formatAddress(phenomOpt.address) : 'none');
      const focalDistM = Math.max(
        Math.hypot(camera.x, camera.y, camera.z),
        (activePrimaryNebula?.desc.radiusM ?? phenomOpt?.radiusM ?? LY_M) * 0.40,
      );
      const reprojDeltaUnits: Vec3 = {
        x: (camera.x - prevVolCamPos.x) / focalDistM,
        y: (camera.y - prevVolCamPos.y) / focalDistM,
        z: (camera.z - prevVolCamPos.z) / focalDistM,
      };
      const rotDelta = Math.abs(camera.yaw - prevVolYaw) + Math.abs(camera.pitch - prevVolPitch);
      const posDelta = Math.hypot(reprojDeltaUnits.x, reprojDeltaUnits.y, reprojDeltaUnits.z);
      const resetHistory =
        !prevHadVolPhenom || focalKey !== prevVolFocalKey || posDelta > 0.35 || rotDelta > 0.35;
      const blendAlpha = Math.min(0.48, Math.max(0.16, 0.16 + rotDelta * 3.0 + posDelta * 3.6));

      volumetricPass.encodeTemporalResolve(encoder, {
        fullWidth: width,
        fullHeight: height,
        prevViewProj: prevVolViewProj,
        currBasis: cachedVolBasis,
        tanHalfFovY: Math.tan(FOV_Y_RAD * 0.5),
        aspect: width / Math.max(1, height),
        blendAlpha,
        reprojDeltaUnits,
        resetHistory,
      });
      frameDrawCalls += 1;

      prevVolViewProj.set(cachedVolViewProj);
      prevVolCamPos.x = camera.x;
      prevVolCamPos.y = camera.y;
      prevVolCamPos.z = camera.z;
      prevVolYaw = camera.yaw;
      prevVolPitch = camera.pitch;
      prevVolFocalKey = focalKey;
      prevHadVolPhenom = true;

      volumetricPass.encodeBilateralUpsample(
        encoder,
        sceneHdrView,
        depthView,
        width,
        height,
        NEAR_UNITS,
        'adaptive',
      );
      frameDrawCalls += 1;

      pass = encoder.beginRenderPass({
        label: 'stage0 pass post-vol',
        colorAttachments: [
          {
            view: sceneHdrView,
            loadOp: 'load',
            storeOp: 'store',
          },
        ],
        depthStencilAttachment: {
          view: depthView,
          depthLoadOp: 'load',
          depthStoreOp: 'store',
        },
        ...(useTimestamps && timestampQuerySet
          ? {
              timestampWrites: {
                querySet: timestampQuerySet,
                endOfPassWriteIndex: 3,
              },
            }
          : {}),
      });
    } else if (prevHadVolPhenom) {
      volumetricPass.resetTemporalHistory();
      prevHadVolPhenom = false;
    }

    if (fgStarBindGroupActive && lastGalaxy && lastGalaxy.count > 0 && !options.precision) {
      pass.setPipeline(fgStarPipeline);
      pass.setBindGroup(0, fgGalaxyBindGroup);
      pass.setBindGroup(1, skyBindGroup);
      pass.setBindGroup(2, phenomenonLutBindGroup);
      pass.setVertexBuffer(0, galaxyInstanceBuffer);
      pass.draw(6, lastGalaxy.count);
      frameDrawCalls += 1;
    }

    if (activePrimaryNebula && activePrimaryNebula.opacity > 0.02 && !options.precision) {
      if (cachedAmbientKey !== activePrimaryNebula.key) {
        cachedAmbientKey = activePrimaryNebula.key;
        cachedAmbientStars = generateNebulaInterior(
          options.seed,
          activePrimaryNebula.desc.address,
        ).ambientStars;
      }
      if (cachedAmbientStars.length > 0) {
        const cOff = activePrimaryNebula.centerOffsetM;
        const drawnStars = nebulaStarRenderer.encode(pass, {
          cacheKey: activePrimaryNebula.key,
          ambientStars: cachedAmbientStars,
          viewProj: cachedVolViewProj,
          cameraPosRelNebulaM: {
            x: camera.x - cOff.x,
            y: camera.y - cOff.y,
            z: camera.z - cOff.z,
          },
          radiusM: activePrimaryNebula.desc.radiusM,
          basis: cachedVolBasis,
          subkind: activePrimaryNebula.desc.subkindCode,
          opacity: activePrimaryNebula.opacity,
          volBoxActive: [
            activePrimaryNebula.volBoxGain[0],
            activePrimaryNebula.volBoxGain[1],
            activePrimaryNebula.volBoxGain[2],
            activePrimaryNebula.volBoxGain[3] > 0.001 ? 1 : 0,
          ],
          volumeBindGroup: activePrimaryNebula.volBindGroup,
          viewportWidth: width,
          viewportHeight: height,
        });
        if (drawnStars > 0) {
          frameDrawCalls += 1;
        }
      }
    }

    if (sharpPhenomDrawBindGroups.length > 0 && !options.precision) {
      encodePhenomenonBatch(pass, phenomenonPipeline, sharpPhenomDrawBindGroups, sharpPhenomVolBindGroups);
    }

    if ((system || activeSceneUsesApproach) && lastScene) {
      pass.setBindGroup(0, sceneBindGroup);
      pass.setBindGroup(1, phenomenonLutBindGroup);
      pass.setBindGroup(2, atmoLuts.bindGroup);
      pass.setBindGroup(3, planetCubemaps.bindGroup);

      const activeOrbitBuffer = activeSceneUsesApproach ? approachOrbitBuffer : orbitBuffer;
      const activeOrbitCount = activeSceneUsesApproach ? approachOrbitVertexCount : orbitVertexCount;
      // Orbits first, so the star's glare sits over them and the planets occlude both.
      if (activeOrbitBuffer && activeOrbitCount > 0 && lastScene.lod < 0.50) {
        pass.setPipeline(orbitPipeline);
        pass.setVertexBuffer(0, activeOrbitBuffer);
        pass.draw(activeOrbitCount);
        frameDrawCalls += 1;
      }

      if (moonOrbitVertexCount > 0 && lastScene.lod < 0.50) {
        pass.setPipeline(orbitPipeline);
        pass.setVertexBuffer(0, moonOrbitBuffer);
        pass.draw(moonOrbitVertexCount);
        frameDrawCalls += 1;
      }

      const activeBeltBuffer = activeSceneUsesApproach ? approachBeltBuffer : beltBuffer;
      const activeBeltCount = activeSceneUsesApproach ? approachBeltInstanceCount : beltInstanceCount;
      if (activeBeltBuffer && activeBeltCount > 0 && lastScene.lod < 0.65) {
        pass.setPipeline(beltPipeline);
        pass.setVertexBuffer(0, activeBeltBuffer);
        pass.draw(6, activeBeltCount);
        frameDrawCalls += 1;
      }

      // The opaque 3D living-star surface first (writing reverse-Z depth so far planets and
      // back-hemisphere volumetric prominences occlude accurately).
      if (lastScene.lod < 0.76) {
        const starMesh = bodyMeshes[BODY_MESH_KIND.sphere]!;
        pass.setBindGroup(2, starCubemaps.bindGroup);
        pass.setPipeline(starSurfacePipeline);
        pass.setVertexBuffer(0, starMesh.vertexBuffer);
        pass.setIndexBuffer(starMesh.indexBuffer, 'uint16');
        pass.drawIndexed(starMesh.mesh.indexCount);
        frameDrawCalls += 1;
        pass.setBindGroup(2, atmoLuts.bindGroup);
      }

      pass.setPipeline(starPipeline);
      pass.draw(6);
      frameDrawCalls += 1;

      if (lastScene.companionStar && lastScene.lod < 0.76) {
        const starMesh = bodyMeshes[BODY_MESH_KIND.sphere]!;
        pass.setBindGroup(0, companionSceneBindGroup);
        pass.setBindGroup(2, companionStarBindGroup);
        pass.setPipeline(starSurfacePipeline);
        pass.setVertexBuffer(0, starMesh.vertexBuffer);
        pass.setIndexBuffer(starMesh.indexBuffer, 'uint16');
        pass.drawIndexed(starMesh.mesh.indexCount);
        frameDrawCalls += 1;

        pass.setBindGroup(2, atmoLuts.bindGroup);
        pass.setPipeline(starPipeline);
        pass.draw(6);
        frameDrawCalls += 1;

        pass.setBindGroup(0, sceneBindGroup);
      }

      if (lastScene.lod < 0.70) {
        if (activeMeshBuckets.length > 0) {
          pass.setPipeline(planetPipeline);
          pass.setVertexBuffer(1, instanceBuffer);
          for (const bucket of activeMeshBuckets) {
            const entry = bodyMeshes[bucket.meshIndex]!;
            pass.setVertexBuffer(0, entry.vertexBuffer);
            pass.setIndexBuffer(entry.indexBuffer, 'uint16');
            pass.drawIndexed(entry.mesh.indexCount, bucket.instanceCount, 0, 0, bucket.firstInstance);
            frameDrawCalls += 1;
          }
        }

        // Draw additive spicule horizon AFTER opaque planets so background planets are visible
        // beneath spicules while foreground transiting planets cleanly depth-occlude them.
        if (lastScene.lod < 0.62 && currentStarExoticMode !== 1) {
          const starMesh = bodyMeshes[BODY_MESH_KIND.sphere]!;
          pass.setBindGroup(2, starCubemaps.bindGroup);
          pass.setPipeline(starSpiculePipeline);
          pass.setVertexBuffer(0, starMesh.vertexBuffer);
          pass.setIndexBuffer(starMesh.indexBuffer, 'uint16');
          pass.drawIndexed(starMesh.mesh.indexCount);
          frameDrawCalls += 1;
          pass.setBindGroup(2, atmoLuts.bindGroup);
        }

        if (currentStarExoticMode === 1) {
          const starMesh = bodyMeshes[BODY_MESH_KIND.sphere]!;
          pass.setBindGroup(2, starCubemaps.bindGroup);
          pass.setPipeline(starPulsarVolPipeline);
          pass.setVertexBuffer(0, starMesh.vertexBuffer);
          pass.setIndexBuffer(starMesh.indexBuffer, 'uint16');
          pass.drawIndexed(starMesh.mesh.indexCount);
          frameDrawCalls += 1;
          pass.setBindGroup(2, atmoLuts.bindGroup);
        } else if (currentStarExoticMode === 2) {
          pass.setBindGroup(2, starCubemaps.bindGroup);
          pass.setPipeline(starExoticPipeline);
          pass.draw(18);
          frameDrawCalls += 1;
          pass.setBindGroup(2, atmoLuts.bindGroup);
        }

        if (lastScene.companionStar?.tidalBridge && lastScene.lod < 0.65) {
          pass.setBindGroup(2, bridgeStarBindGroup);
          pass.setPipeline(starExoticPipeline);
          pass.draw(6);
          frameDrawCalls += 1;
          pass.setBindGroup(2, atmoLuts.bindGroup);
        }

        if (atmoInstanceCount > 0) {
          pass.setPipeline(atmospherePipeline);
          pass.setVertexBuffer(0, atmoMesh.vertexBuffer);
          pass.setIndexBuffer(atmoMesh.indexBuffer, 'uint16');
          pass.setVertexBuffer(1, atmoInstanceBuffer);
          pass.drawIndexed(atmoMesh.mesh.indexCount, atmoInstanceCount);
          frameDrawCalls += 1;
        }

        const ringCount = Math.min(lastScene.rings.length, MAX_RINGS);
        if (ringCount > 0) {
          pass.setPipeline(ringPipeline);
          pass.setVertexBuffer(0, ringInstanceBuffer);
          pass.draw(6, ringCount);
          frameDrawCalls += 1;
        }

        const cometCount = Math.min(lastScene.comets.length, MAX_COMETS);
        if (cometCount > 0) {
          pass.setPipeline(cometPipeline);
          pass.setVertexBuffer(0, cometInstanceBuffer);
          pass.draw(6, cometCount);
          frameDrawCalls += 1;
        }
      }
    }

    pass.end();

    if (
      (system || activeSceneUsesApproach) &&
      lastScene &&
      lastScene.lod < 0.62 &&
      currentStarExoticMode !== 1 &&
      !options.precision
    ) {
      const half = computeHalfResSize(width, height);
      volDepthData[0] = width;
      volDepthData[1] = height;
      volDepthData[2] = half.width;
      volDepthData[3] = half.height;
      device.queue.writeBuffer(volDepthUniform, 0, volDepthData);

      const { pass: volPass } = volumetricPass.beginHalfResPass(encoder, width, height);
      const starMesh = bodyMeshes[BODY_MESH_KIND.sphere]!;
      volPass.setPipeline(starPromVolPipeline);
      volPass.setBindGroup(0, sceneBindGroup);
      volPass.setBindGroup(1, starCubemaps.bindGroup);
      volPass.setBindGroup(2, phenomenonLutBindGroup);
      volPass.setBindGroup(3, getVolDepthBindGroup(depthView));
      volPass.setVertexBuffer(0, starMesh.vertexBuffer);
      volPass.setIndexBuffer(starMesh.indexBuffer, 'uint16');
      volPass.drawIndexed(starMesh.mesh.indexCount);
      volPass.end();
      frameDrawCalls += 1;

      volumetricPass.encodeBilateralUpsample(
        encoder,
        sceneHdrView,
        depthView,
        width,
        height,
        lastScene.nearUnits,
      );
      frameDrawCalls += 1;

      if (lastScene.lod < 0.46) {
        const rainPass = encoder.beginRenderPass({
          label: 'star coronal rain pass',
          colorAttachments: [
            {
              view: sceneHdrView,
              loadOp: 'load',
              storeOp: 'store',
            },
          ],
          depthStencilAttachment: {
            view: depthView,
            depthLoadOp: 'load',
            depthStoreOp: 'store',
          },
        });
        rainPass.setPipeline(starRainPipeline);
        rainPass.setBindGroup(0, sceneBindGroup);
        rainPass.setBindGroup(1, phenomenonLutBindGroup);
        rainPass.setBindGroup(2, starCubemaps.bindGroup);
        rainPass.draw(6, 2048);
        rainPass.end();
        frameDrawCalls += 1;
      }
    }

    postProcess.encode(encoder, sceneHdrView, targetView, width, height, {
      ...postOpts,
      timestampQuerySet: useTimestamps ? timestampQuerySet : null,
      timestampStartIndex: 4,
      timestampEndIndex: 5,
    });
    frameDrawCalls += postOpts.exposureMode === 'bypass' ? 1 : 12;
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
      invalidateDevicePipelines(device, 'sky|');
      const next = await buildSkyPipeline(device, SCENE_HDR_FORMAT, source, skyPipelineLayout);
      if (disposed || token !== reloadToken) return;
      skyPipeline = next;
      skyBindGroup = device.createBindGroup({
        label: 'stage0 params',
        layout: skyUniformLayout,
        entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
      });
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
      invalidateDevicePipelines(device, 'scene-');
      const module = await compileModule(device, 'scene', noiseSource + source);
      const nextPlanet = await buildPlanetPipeline(device, SCENE_HDR_FORMAT, module, scenePipelineLayout);
      const nextAtmo = await buildAtmospherePipeline(device, SCENE_HDR_FORMAT, module, scenePipelineLayout);
      const nextRing = await buildRingPipeline(device, SCENE_HDR_FORMAT, module, scenePipelineLayout);
      const nextStar = await buildStarPipeline(device, SCENE_HDR_FORMAT, module, scenePipelineLayout);
      const nextOrbit = await buildOrbitPipeline(device, SCENE_HDR_FORMAT, module, scenePipelineLayout);
      const nextBelt = await buildBeltPipeline(device, SCENE_HDR_FORMAT, module, scenePipelineLayout);
      const nextComet = await buildCometPipeline(device, SCENE_HDR_FORMAT, module, scenePipelineLayout);
      if (disposed || token !== reloadToken) return;
      planetPipeline = nextPlanet;
      atmospherePipeline = nextAtmo;
      ringPipeline = nextRing;
      starPipeline = nextStar;
      orbitPipeline = nextOrbit;
      beltPipeline = nextBelt;
      cometPipeline = nextComet;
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
      invalidateDevicePipelines(device, 'galaxy-');
      const next = await buildGalaxyPipelines(
        device,
        SCENE_HDR_FORMAT,
        source,
        galaxyPipelineLayout,
        galaxyCompositePipelineLayout,
      );
      if (disposed || token !== reloadToken) return;
      galaxyPipeline = next.galaxyPipeline;
      galaxyCompositePipeline = next.galaxyCompositePipeline;
      fgStarPipeline = next.fgStarPipeline;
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
      invalidateDevicePipelines(device, 'tier-mask-');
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
      invalidateDevicePipelines(device, 'galaxy-body|');
      invalidateDevicePipelines(device, 'galaxy-dust|');
      const next = await buildGalaxyBodyPipelines(
        device,
        noiseSource + skyDustSource + source,
        galaxyPipelineLayout,
      );
      if (disposed || token !== reloadToken) return;
      galaxyBodyPipeline = next.galaxyBodyPipeline;
      galaxyDustPipeline = next.galaxyDustPipeline;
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
      invalidateDevicePipelines(device, 'phenomenon-');
      const fullSource = noiseSource + source;
      const [nextSharp, nextVol] = await Promise.all([
        buildPhenomenonPipeline(device, SCENE_HDR_FORMAT, fullSource, phenomenonPipelineLayout),
        buildVolPhenomenonPipeline(device, SCENE_HDR_FORMAT, fullSource, phenomenonPipelineLayout),
      ]);
      if (disposed || token !== reloadToken) return;
      phenomenonPipeline = nextSharp;
      volPhenomenonPipeline = nextVol;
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

  async function reloadPostprocess(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      await postProcess.reload(source);
      if (disposed || token !== reloadToken) return;
      generation += 1;
      options.onPipeline(generation, null);
      console.info(`[ugb] postprocess rebuilt → pipeline generation ${generation}`);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ugb] postprocess rebuild failed; previous pipeline is still live.\n${message}`);
      options.onPipeline(generation, message);
    }
  }

  async function reloadStarSurface(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      invalidateDevicePipelines(device, 'star-surface|');
      invalidateDevicePipelines(device, 'star-spicule|');
      invalidateDevicePipelines(device, 'star-rain|');
      invalidateDevicePipelines(device, 'star-exotic|');
      invalidateDevicePipelines(device, 'star-pulsar-vol|');
      const mod = await compileModule(device, 'star-surface', source);
      const nextSurf = await buildStarSurfacePipeline(
        device,
        SCENE_HDR_FORMAT,
        mod,
        starSurfacePipelineLayout,
      );
      const nextSpic = await buildStarSpiculePipeline(
        device,
        SCENE_HDR_FORMAT,
        mod,
        starSurfacePipelineLayout,
      );
      const nextRain = await buildStarRainPipeline(
        device,
        SCENE_HDR_FORMAT,
        mod,
        starSurfacePipelineLayout,
      );
      const nextExotic = await buildStarExoticPipeline(
        device,
        SCENE_HDR_FORMAT,
        mod,
        starSurfacePipelineLayout,
      );
      const nextPulsarVol = await buildStarPulsarVolPipeline(
        device,
        SCENE_HDR_FORMAT,
        mod,
        starSurfacePipelineLayout,
      );
      if (disposed || token !== reloadToken) return;
      starSurfacePipeline = nextSurf;
      starSpiculePipeline = nextSpic;
      starRainPipeline = nextRain;
      starExoticPipeline = nextExotic;
      starPulsarVolPipeline = nextPulsarVol;
      generation += 1;
      options.onPipeline(generation, null);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
      options.onPipeline(generation, message);
    }
  }

  async function reloadStarPromVol(source: string): Promise<void> {
    const token = ++reloadToken;
    try {
      invalidateDevicePipelines(device, 'star-prom-vol|');
      const mod = await compileModule(device, 'star-prominence-vol', source);
      const next = await buildStarPromVolPipeline(
        device,
        SCENE_HDR_FORMAT,
        mod,
        starPromVolPipelineLayout,
      );
      if (disposed || token !== reloadToken) return;
      starPromVolPipeline = next;
      generation += 1;
      options.onPipeline(generation, null);
    } catch (error) {
      if (disposed || token !== reloadToken) return;
      const message = error instanceof Error ? error.message : String(error);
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
    postprocess: reloadPostprocess,
    starSurface: reloadStarSurface,
    starPromVol: reloadStarPromVol,
    starCubemap: async (source: string) => {
      const token = ++reloadToken;
      try {
        await starCubemaps.reload(source);
        if (disposed || token !== reloadToken) return;
        generation += 1;
        options.onPipeline(generation, null);
      } catch (error) {
        if (disposed || token !== reloadToken) return;
        options.onPipeline(generation, error instanceof Error ? error.message : String(error));
      }
    },
    volumetricPass: async (source: string) => {
      const token = ++reloadToken;
      try {
        await volumetricPass.reload(source);
        if (disposed || token !== reloadToken) return;
        generation += 1;
        options.onPipeline(generation, null);
      } catch (error) {
        if (disposed || token !== reloadToken) return;
        options.onPipeline(generation, error instanceof Error ? error.message : String(error));
      }
    },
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
    const frameSpinTime = options.getSpinTime ? wrapSpinTimeS(options.getSpinTime()) : time;

    const t0 = performance.now();
    const galaxyFrame = writeGalaxy(time, canvas.width, canvas.height, frameSpinTime);
    writeParams(time, canvas.width, canvas.height, galaxyFrame?.identity ?? 0, frameSpinTime);
    const t1 = performance.now();
    const fieldFrame = writeField(time, canvas.width, canvas.height);
    const t2 = performance.now();
    const v2Bodies = writeV2Bodies(time, canvas.width, canvas.height, galaxyFrame, frameSpinTime);
    const t3 = performance.now();
    writeScene(time, canvas.width, canvas.height, galaxyFrame?.lod ?? 0, frameSpinTime);
    const t4 = performance.now();
    writePhenomenon(time, canvas.width, canvas.height, frameSpinTime);
    const t5 = performance.now();

    const encoder = device.createCommandEncoder({ label: 'stage0 frame' });
    const depthView = ensureDepth(canvas.width, canvas.height);
    const sceneHdrView = ensureSceneHdr(canvas.width, canvas.height);
    const hdrCount =
      (galaxyFrame?.count ?? 0) + (fieldFrame?.count ?? 0) + (v2Bodies?.count ?? 0);
    const hdr = hdrCount > 0 ? ensureGalaxyHdr(canvas.width, canvas.height) : null;
    const swapchainView = context.getCurrentTexture().createView();
    const maskEnv = maskController ? maskController.sample(now) : null;
    const postOpts: PostEncodeOptions = {
      dtS: frameDeltaMs > 0 ? frameDeltaMs / 1000 : 1 / 60,
      exposureMode: options.precision ? 'bypass' : 'auto',
      adaptExposure: !options.precision,
    };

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
        sceneHdrView,
        hdr ? hdr.view : null,
        hdr ? hdr.bindGroup : null,
        canvas.width,
        canvas.height,
        postOpts,
        false,
      );
      encodeMaskPasses(encoder, swapchainView, maskTargets.hdrView, maskTargets.compositeBindGroup);
      frameDrawCalls += 2;
    } else {
      encodePass(
        encoder,
        swapchainView,
        depthView,
        sceneHdrView,
        hdr ? hdr.view : null,
        hdr ? hdr.bindGroup : null,
        canvas.width,
        canvas.height,
        postOpts,
        useTimestamps,
      );
    }

    if (useTimestamps && tsSlot && timestampQuerySet && timestampResolveBuffer) {
      encoder.resolveQuerySet(timestampQuerySet, 0, 6, timestampResolveBuffer, 0);
      encoder.copyBufferToBuffer(timestampResolveBuffer, 0, tsSlot.buffer, 0, 6 * 8);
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
          const postNs = stamps[5]! >= stamps[4]! ? stamps[5]! - stamps[4]! : 0n;
          activeSlot.buffer.unmap();
          const hdrMs = hadHdrPass && hdrNs > 0n && hdrNs < 2_000_000_000n ? Number(hdrNs) / 1e6 : null;
          const mainMs = mainNs > 0n && mainNs < 2_000_000_000n ? Number(mainNs) / 1e6 : null;
          const postMs = postNs > 0n && postNs < 2_000_000_000n ? Number(postNs) / 1e6 : null;
          perf.recordGpuPassMs(hdrMs, mainMs, postMs);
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
      writePhenomenonMs: t5 - t4,
      writeSceneMs: t4 - t3,
      encodeSubmitMs: t6 - t5,
      galaxyRepacked: frameGalaxyRepacked,
      v2SkyQueried: frameV2SkyQueried,
      v2BodiesRepacked: frameV2BodiesRepacked,
      galaxyInstances: galaxyFrame?.count ?? 0,
      fieldInstances: fieldFrame?.count ?? 0,
      v2BodyInstances: v2Bodies?.count ?? 0,
      phenomenaDrawn: options.precision
        ? 0
        : volPhenomDrawBindGroups.length +
          sharpBehindVolBindGroups.length +
          sharpPhenomDrawBindGroups.length,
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
    let sampleSceneHdr: GPUTexture | undefined;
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
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      sampleSceneHdr = device.createTexture({
        label: 'sample scene hdr',
        size: [width, height],
        format: SCENE_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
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
      const spinTime = options.getSpinTime ? wrapSpinTimeS(options.getSpinTime()) : time;
      const galaxyFrame = writeGalaxy(time, width, height, spinTime);
      writeParams(time, width, height, galaxyFrame?.identity ?? 0, spinTime);
      writeField(time, width, height);
      writeV2Bodies(time, width, height, galaxyFrame);
      writePhenomenon(time, width, height);
      writeScene(time, width, height, galaxyFrame?.lod ?? 0, spinTime);

      const postOpts: PostEncodeOptions = {
        dtS: 0,
        exposureMode: options.precision ? 'bypass' : 'fixed',
        adaptExposure: false,
      };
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
          sampleSceneHdr.createView(),
          sampleGalaxyHdr.createView(),
          sampleGalaxyBindGroup,
          width,
          height,
          postOpts,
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
          sampleSceneHdr.createView(),
          sampleGalaxyHdr.createView(),
          sampleGalaxyBindGroup,
          width,
          height,
          postOpts,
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
      sampleSceneHdr?.destroy();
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
    let capSceneHdr: GPUTexture | undefined;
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
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      capSceneHdr = device.createTexture({
        label: 'capture scene hdr',
        size: [width, height],
        format: SCENE_HDR_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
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
      const spinTime = options.getSpinTime ? wrapSpinTimeS(options.getSpinTime()) : time;
      const galaxyFrame = writeGalaxy(time, width, height, spinTime);
      writeParams(time, width, height, galaxyFrame?.identity ?? 0, spinTime);
      writeField(time, width, height);
      writeV2Bodies(time, width, height, galaxyFrame);
      writePhenomenon(time, width, height);
      writeScene(time, width, height, galaxyFrame?.lod ?? 0, spinTime);

      const postOpts: PostEncodeOptions = {
        dtS: 0,
        exposureMode: options.precision ? 'bypass' : 'auto',
        adaptExposure: false,
      };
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
          capSceneHdr.createView(),
          capGalaxyHdr.createView(),
          capGalaxyBindGroup,
          width,
          height,
          postOpts,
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
          capSceneHdr.createView(),
          capGalaxyHdr.createView(),
          capGalaxyBindGroup,
          width,
          height,
          postOpts,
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
      capSceneHdr?.destroy();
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
      const spinTime = options.getSpinTime ? wrapSpinTimeS(options.getSpinTime()) : time;
      const galaxyFrame = writeGalaxy(time, width, height, spinTime);
      writeParams(time, width, height, galaxyFrame?.identity ?? 0, spinTime);
      const fieldFrame = writeField(time, width, height);
      const v2Bodies = writeV2Bodies(time, width, height, galaxyFrame);
      writePhenomenon(time, width, height);
      writeScene(time, width, height, galaxyFrame?.lod ?? 0, spinTime);
      const depthView = ensureDepth(width, height);
      const sceneHdrView = ensureSceneHdr(width, height);
      const hdr =
        (galaxyFrame?.count ?? 0) + (fieldFrame?.count ?? 0) + (v2Bodies?.count ?? 0) > 0
          ? ensureGalaxyHdr(width, height)
          : null;
      encodePass(
        encoder,
        snapshotTex.createView(),
        depthView,
        sceneHdrView,
        hdr ? hdr.view : null,
        hdr ? hdr.bindGroup : null,
        width,
        height,
        {
          dtS: 0,
          exposureMode: options.precision ? 'bypass' : 'auto',
          adaptExposure: false,
        },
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
    sceneHdr?.destroy();
    galaxyHdr?.destroy();
    postProcess.dispose();
    nebulaSplatRenderer.dispose();
    nebulaStarRenderer.dispose();
    planetCubemaps.dispose();
    starCubemaps.dispose();
    volumetricPass.dispose();
    volDepthUniform.destroy();
    maskSceneTex?.destroy();
    maskHdrTex?.destroy();
    fallbackDepartTex?.destroy();
    releaseDepartureTex();
    uniformBuffer.destroy();
    sceneUniform.destroy();
    companionSceneUniform.destroy();
    companionActivityBuffer.destroy();
    bridgeActivityBuffer.destroy();
    galaxyUniform.destroy();
    fieldUniform.destroy();
    fgGalaxyUniform.destroy();
    v2BodyUniform.destroy();
    phenomenonUniform.destroy();
    // `nebulaVolumeCache` is device-scoped (`getOrCreateNebulaVolumeCache`) and intentionally
    // preserved across renderer rebuilds so decoded .cvol GPU textures survive travel arrivals.
    for (const slot of nearbyPhenomSlots) {
      slot.uniform.destroy();
    }
    maskUniform.destroy();
    galaxyInstanceBuffer.destroy();
    fieldInstanceBuffer.destroy();
    v2BodyBuffer.destroy();
    for (const entry of bodyMeshes) {
      entry.vertexBuffer.destroy();
      entry.indexBuffer.destroy();
    }
    atmoMesh.vertexBuffer.destroy();
    atmoMesh.indexBuffer.destroy();
    instanceBuffer.destroy();
    atmoInstanceBuffer.destroy();
    ringInstanceBuffer.destroy();
    cometInstanceBuffer.destroy();
    moonOrbitBuffer.destroy();
    beltBuffer.destroy();
    orbitBuffer.destroy();
    approachOrbitBuffer?.destroy();
    approachOrbitBuffer = null;
    approachBeltBuffer?.destroy();
    approachBeltBuffer = null;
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
    setApproachSystem(target) {
      approachSystem = target;
      if (!target) return;
      if (target.system !== approachOrbitSystemRef || activeOrbitMode !== approachOrbitMode) {
        rebuildApproachBuffers(target.system, activeOrbitMode);
      }
    },
    setNearbyPhenomena(targets) {
      nearbyPhenomena = targets;
    },
    setSystemViewOptions(nextOpts) {
      systemViewOptions = nextOpts;
      const nextMode = nextOpts.orbitScaleMode ?? 'orrery';
      if (nextMode !== activeOrbitMode) {
        activeOrbitMode = nextMode;
        if (system) {
          orbitBuffer.destroy();
          const verts = buildOrbitVertices(system, activeOrbitMode);
          orbitVertexCount = verts.length / ORBIT_FLOATS;
          orbitBuffer = createVertexBuffer('orbit rings', verts);

          beltBuffer.destroy();
          const beltData = buildBeltInstances(system, activeOrbitMode);
          beltInstanceCount = beltData.length / BELT_INSTANCE_FLOATS;
          beltBuffer = createVertexBuffer('minor body belts', beltData);
        }
        if (approachSystem) {
          rebuildApproachBuffers(approachSystem.system, activeOrbitMode);
        }
      }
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

function buildOrbitVertices(system: StarSystem, mode: OrbitScaleMode = 'orrery'): Float32Array {
  const outermost = system.planets[system.planets.length - 1];
  if (!outermost) return new Float32Array(0);
  const scaleM = outermost.semiMajorAxisM;
  const mapDist = (realDistM: number): number => mapOrbitRadiusUnits(realDistM, scaleM, mode);

  const lines: Float32Array[] = [];
  for (const planet of system.planets) {
    const pts = sampleKeplerOrbit(planet, ORBIT_SEGMENTS, mapDist);
    const radiusUnits = mapDist(planet.semiMajorAxisM);
    lines.push(createKeplerOrbitLine(pts, radiusUnits, [0.44, 0.56, 0.74, 0.44]));
  }
  for (const dwarf of system.dwarfPlanets ?? []) {
    const pts = sampleKeplerOrbit(dwarf, 144, mapDist);
    const visRadius = Math.min(mapDist(dwarf.semiMajorAxisM), 0.92);
    lines.push(createKeplerOrbitLine(pts, visRadius, [0.52, 0.50, 0.74, 0.26]));
  }
  for (const comet of system.comets ?? []) {
    const pts = sampleKeplerOrbit(comet, 192, mapDist);
    const visRadius = Math.min(mapDist(comet.semiMajorAxisM), 0.85);
    lines.push(createKeplerOrbitLine(pts, visRadius, [0.38, 0.62, 0.84, 0.22]));
  }

  const total = lines.reduce((sum, line) => sum + line.length, 0);
  const data = new Float32Array(total);
  let offset = 0;
  for (const line of lines) {
    data.set(line, offset);
    offset += line.length;
  }
  return data;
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

async function guardPipeline<T>(
  device: GPUDevice,
  what: string,
  build: () => Promise<T>,
): Promise<T> {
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
  pipelineLayout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  const module = await compileModule(device, 'stage0', noiseSource + skyDustSource + source);
  return guardPipeline(device, 'sky', () =>
    device.createRenderPipelineAsync({
      label: 'stage0',
      layout: pipelineLayout,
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
): Promise<{
  galaxyPipeline: GPURenderPipeline;
  galaxyCompositePipeline: GPURenderPipeline;
  fgStarPipeline: GPURenderPipeline;
}> {
  const module = await compileModule(device, 'galaxy', skyDustSource + source);
  const starVertex: GPUVertexState = {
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
  };
  const galaxyPipeline = await guardPipeline(device, 'galaxy', () =>
    device.createRenderPipelineAsync({
      label: 'galaxy impostors',
      layout,
      vertex: starVertex,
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
  const fgStarPipeline = await guardPipeline(device, 'galaxy fg stars', () =>
    device.createRenderPipelineAsync({
      label: 'galaxy foreground stars',
      layout,
      vertex: starVertex,
      fragment: {
        module,
        entryPoint: 'fs_star_fg',
        targets: [
          {
            format: SCENE_HDR_FORMAT,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'always' },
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
  return { galaxyPipeline, galaxyCompositePipeline, fgStarPipeline };
}

async function buildGalaxyBodyPipelines(
  device: GPUDevice,
  source: string,
  layout: GPUPipelineLayout,
): Promise<{ galaxyBodyPipeline: GPURenderPipeline; galaxyDustPipeline: GPURenderPipeline }> {
  const module = await compileModule(device, 'galaxy body', source);
  const bodyVertex: GPUVertexState = {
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
  };

  const galaxyBodyPipeline = await guardPipeline(device, 'galaxy body', () =>
    device.createRenderPipelineAsync({
      label: 'galaxy body',
      layout,
      vertex: bodyVertex,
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

  const galaxyDustPipeline = await guardPipeline(device, 'galaxy dust', () =>
    device.createRenderPipelineAsync({
      label: 'galaxy dust',
      layout,
      vertex: bodyVertex,
      fragment: {
        module,
        entryPoint: 'fs_dust',
        targets: [
          {
            format: GALAXY_HDR_FORMAT,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }),
  );

  return { galaxyBodyPipeline, galaxyDustPipeline };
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

async function buildVolPhenomenonPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  source: string,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  const module = await compileModule(device, 'phenomenon-vol', source);
  return guardPipeline(device, 'phenomenon-vol', () =>
    device.createRenderPipelineAsync({
      label: 'v2 volumetric phenomenon half-res',
      layout,
      vertex: { module, entryPoint: 'vs_phenomenon' },
      fragment: {
        module,
        entryPoint: 'fs_phenomenon_vol',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    }),
  );
}

const PLANET_VERTEX_BUFFERS: GPUVertexBufferLayout[] = [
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
      { shaderLocation: 6, offset: 16 * 4, format: 'float32x4' },
    ],
  },
];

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
        buffers: PLANET_VERTEX_BUFFERS,
      },
      fragment: { module, entryPoint: 'fs_planet', targets: [{ format, blend: ALPHA_BLEND }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      // Reverse-Z: nearer means a larger depth value.
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'greater' },
    }),
  );
}

async function buildAtmospherePipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'atmosphere', () =>
    device.createRenderPipelineAsync({
      label: 'planet atmosphere shell',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_atmosphere',
        buffers: PLANET_VERTEX_BUFFERS,
      },
      fragment: {
        module,
        entryPoint: 'fs_atmosphere',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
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
 * The star's opaque 3D icosphere photosphere. It is drawn before prominences, corona, and planets
 * and writes depth so back-hemisphere prominences and far planets behind the sun are properly occluded.
 */
async function buildStarSurfacePipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'star surface', () =>
    device.createRenderPipelineAsync({
      label: 'star surface',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_star_surface',
        buffers: [
          {
            arrayStride: 6 * 4,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x3' },
              { shaderLocation: 1, offset: 3 * 4, format: 'float32x3' },
            ],
          },
        ],
      },
      fragment: { module, entryPoint: 'fs_star_surface', targets: [{ format, blend: ALPHA_BLEND }] },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'front' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'greater' },
    }),
  );
}

async function buildStarSpiculePipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'star spicules', () =>
    device.createRenderPipelineAsync({
      label: 'star spicules',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_star_spicules',
        buffers: [
          {
            arrayStride: 6 * 4,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_star_spicules',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'front' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
    }),
  );
}

async function buildStarRainPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'star rain', () =>
    device.createRenderPipelineAsync({
      label: 'star coronal rain',
      layout,
      vertex: { module, entryPoint: 'vs_star_rain' },
      fragment: {
        module,
        entryPoint: 'fs_star_rain',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
    }),
  );
}

async function buildStarExoticPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'star exotic', () =>
    device.createRenderPipelineAsync({
      label: 'star exotic phenomena',
      layout,
      vertex: { module, entryPoint: 'vs_star_exotic' },
      fragment: {
        module,
        entryPoint: 'fs_star_exotic',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
    }),
  );
}

async function buildStarPulsarVolPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'star pulsar vol', () =>
    device.createRenderPipelineAsync({
      label: 'star pulsar volumetric magnetosphere',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_star_pulsar_vol',
        buffers: [
          {
            arrayStride: 6 * 4,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_star_pulsar_vol',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'front' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'always' },
    }),
  );
}

async function buildStarPromVolPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'star prominence vol', () =>
    device.createRenderPipelineAsync({
      label: 'star prominence vol',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_star_prom_vol',
        buffers: [
          {
            arrayStride: 6 * 4,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_star_prom_vol',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'front' },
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
            arrayStride: ORBIT_FLOATS * 4,
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x4' },
              { shaderLocation: 1, offset: 4 * 4, format: 'float32x4' },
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
            blend: ALPHA_BLEND,
          },
        ],
      },
      primitive: { topology: 'line-list' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
    }),
  );
}

async function buildRingPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'ring', () =>
    device.createRenderPipelineAsync({
      label: 'planetary rings',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_ring',
        buffers: [
          {
            arrayStride: RING_INSTANCE_FLOATS * 4,
            stepMode: 'instance',
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x4' },
              { shaderLocation: 1, offset: 4 * 4, format: 'float32x4' },
              { shaderLocation: 2, offset: 8 * 4, format: 'float32x4' },
              { shaderLocation: 3, offset: 12 * 4, format: 'float32x4' },
            ],
          },
        ],
      },
      fragment: { module, entryPoint: 'fs_ring', targets: [{ format, blend: ALPHA_BLEND }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
    }),
  );
}

async function buildBeltPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'belt', () =>
    device.createRenderPipelineAsync({
      label: 'minor body belts',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_belt',
        buffers: [
          {
            arrayStride: BELT_INSTANCE_FLOATS * 4,
            stepMode: 'instance',
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x4' },
              { shaderLocation: 1, offset: 4 * 4, format: 'float32x4' },
              { shaderLocation: 2, offset: 8 * 4, format: 'float32x4' },
            ],
          },
        ],
      },
      fragment: { module, entryPoint: 'fs_belt', targets: [{ format, blend: ALPHA_BLEND }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater' },
    }),
  );
}

async function buildCometPipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
  module: GPUShaderModule,
  layout: GPUPipelineLayout,
): Promise<GPURenderPipeline> {
  return guardPipeline(device, 'comet', () =>
    device.createRenderPipelineAsync({
      label: 'comet tails',
      layout,
      vertex: {
        module,
        entryPoint: 'vs_comet',
        buffers: [
          {
            arrayStride: COMET_INSTANCE_FLOATS * 4,
            stepMode: 'instance',
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x4' },
              { shaderLocation: 1, offset: 4 * 4, format: 'float32x4' },
              { shaderLocation: 2, offset: 8 * 4, format: 'float32x4' },
              { shaderLocation: 3, offset: 12 * 4, format: 'float32x4' },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs_comet',
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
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
  import.meta.hot.accept('./postprocess.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.postprocess?.(source);
  });
  import.meta.hot.accept('./star-surface.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.starSurface?.(source);
  });
  import.meta.hot.accept('./star-prominence-vol.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.starPromVol?.(source);
  });
  import.meta.hot.accept('./star-cubemap.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.starCubemap?.(source);
  });
  import.meta.hot.accept('./volumetric-pass.wgsl?raw', (module) => {
    const source = (module as { default?: unknown } | undefined)?.default;
    if (typeof source === 'string') void activeReload?.volumetricPass?.(source);
  });
  // The noise & sky-dust modules are shared, so an edit to either invalidates dependent pipelines.
  import.meta.hot.accept('./noise.wgsl?raw', () => {
    if (typeof stage0Source === 'string') void activeReload?.sky?.(stage0Source);
    if (typeof sceneSource === 'string') void activeReload?.scene?.(sceneSource);
    if (typeof galaxyBodySource === 'string') void activeReload?.body?.(galaxyBodySource);
    if (typeof phenomenonSource === 'string') void activeReload?.phenomenon?.(phenomenonSource);
    if (typeof tierMaskSource === 'string') void activeReload?.mask?.(tierMaskSource);
  });
  import.meta.hot.accept('./sky-dust.wgsl?raw', () => {
    if (typeof stage0Source === 'string') void activeReload?.sky?.(stage0Source);
    if (typeof galaxySource === 'string') void activeReload?.galaxy?.(galaxySource);
    if (typeof galaxyBodySource === 'string') void activeReload?.body?.(galaxyBodySource);
  });
}