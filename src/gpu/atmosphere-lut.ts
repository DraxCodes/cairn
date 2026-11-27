/**
 * Precomputed Hillaire / UE5 Sky-Atmosphere LUTs (`transmittance` 256×64×8 + `multiscatter`
 * 32×32×8 in `rgba16float`) covering 8 distinct planetary atmospheric archetypes.
 */

import atmoLutSource from './atmosphere-lut.wgsl?raw';

export const ATMO_ARCHETYPE_COUNT = 8;
export const ATMO_TRANS_WIDTH = 256;
export const ATMO_TRANS_HEIGHT = 64;
export const ATMO_MS_SIZE = 32;
export const ATMO_R_BOTTOM_KM = 6360;
export const ATMO_R_TOP_KM = 6460;
export const ATMO_ARCHETYPE_FLOATS = 16;

export const ATMO_ARCHETYPE = Object.freeze({
  earth: 0,
  venus: 1,
  mars: 2,
  gasGiant: 3,
  uranus: 4,
  neptune: 5,
  titan: 6,
  tenuousN2: 7,
} as const);

export interface AtmoArchetypeSpec {
  readonly id: keyof typeof ATMO_ARCHETYPE;
  readonly rayleighBetaKm: readonly [number, number, number];
  readonly rayleighScaleHeightKm: number;
  readonly mieBetaScatKm: readonly [number, number, number];
  readonly mieScaleHeightKm: number;
  readonly mieExtinctionMultiplier: number;
  readonly absorptionBetaKm: readonly [number, number, number];
  readonly absorptionPeakKm: number;
  readonly absorptionWidthKm: number;
  readonly mieG: number;
  readonly visualGain: number;
}

export const ATMO_ARCHETYPES: readonly AtmoArchetypeSpec[] = Object.freeze([
  {
    id: 'earth',
    rayleighBetaKm: [0.005802, 0.013558, 0.0331],
    rayleighScaleHeightKm: 8.0,
    mieBetaScatKm: [0.003996, 0.003996, 0.003996],
    mieScaleHeightKm: 1.2,
    mieExtinctionMultiplier: 1.11,
    absorptionBetaKm: [0.00065, 0.001881, 0.000085],
    absorptionPeakKm: 25,
    absorptionWidthKm: 15,
    mieG: 0.8,
    visualGain: 1.0,
  },
  {
    id: 'venus',
    rayleighBetaKm: [0.016, 0.014, 0.009],
    rayleighScaleHeightKm: 14,
    mieBetaScatKm: [0.012, 0.01, 0.006],
    mieScaleHeightKm: 8,
    mieExtinctionMultiplier: 1.12,
    absorptionBetaKm: [0.0002, 0.0008, 0.0045],
    absorptionPeakKm: 45,
    absorptionWidthKm: 30,
    mieG: 0.65,
    visualGain: 0.62,
  },
  {
    id: 'mars',
    rayleighBetaKm: [0.0022, 0.0046, 0.0095],
    rayleighScaleHeightKm: 11,
    mieBetaScatKm: [0.014, 0.0068, 0.0036],
    mieScaleHeightKm: 16,
    mieExtinctionMultiplier: 1.28,
    absorptionBetaKm: [0.0004, 0.0014, 0.0032],
    absorptionPeakKm: 12,
    absorptionWidthKm: 18,
    mieG: 0.68,
    visualGain: 1.2,
  },
  {
    id: 'gasGiant',
    rayleighBetaKm: [0.0085, 0.0072, 0.0052],
    rayleighScaleHeightKm: 12,
    mieBetaScatKm: [0.0045, 0.0038, 0.0028],
    mieScaleHeightKm: 7,
    mieExtinctionMultiplier: 1.1,
    absorptionBetaKm: [0.0002, 0.0004, 0.0012],
    absorptionPeakKm: 30,
    absorptionWidthKm: 25,
    mieG: 0.62,
    visualGain: 0.28,
  },
  {
    id: 'uranus',
    rayleighBetaKm: [0.0045, 0.0155, 0.022],
    rayleighScaleHeightKm: 12,
    mieBetaScatKm: [0.0025, 0.0032, 0.0036],
    mieScaleHeightKm: 5,
    mieExtinctionMultiplier: 1.08,
    absorptionBetaKm: [0.0062, 0.0009, 0.0002],
    absorptionPeakKm: 22,
    absorptionWidthKm: 24,
    mieG: 0.68,
    visualGain: 0.85,
  },
  {
    id: 'neptune',
    rayleighBetaKm: [0.0038, 0.0125, 0.032],
    rayleighScaleHeightKm: 11,
    mieBetaScatKm: [0.0022, 0.0028, 0.0038],
    mieScaleHeightKm: 4.5,
    mieExtinctionMultiplier: 1.08,
    absorptionBetaKm: [0.0088, 0.0016, 0.0002],
    absorptionPeakKm: 22,
    absorptionWidthKm: 24,
    mieG: 0.72,
    visualGain: 0.9,
  },
  {
    id: 'titan',
    rayleighBetaKm: [0.006, 0.008, 0.015],
    rayleighScaleHeightKm: 18,
    mieBetaScatKm: [0.024, 0.0125, 0.0035],
    mieScaleHeightKm: 22,
    mieExtinctionMultiplier: 1.32,
    absorptionBetaKm: [0.0006, 0.0042, 0.0135],
    absorptionPeakKm: 28,
    absorptionWidthKm: 28,
    mieG: 0.64,
    visualGain: 1.1,
  },
  {
    id: 'tenuousN2',
    rayleighBetaKm: [0.0026, 0.0068, 0.0185],
    rayleighScaleHeightKm: 18,
    mieBetaScatKm: [0.0024, 0.0034, 0.0052],
    mieScaleHeightKm: 10,
    mieExtinctionMultiplier: 1.08,
    absorptionBetaKm: [0.0001, 0.0002, 0.0001],
    absorptionPeakKm: 30,
    absorptionWidthKm: 20,
    mieG: 0.76,
    visualGain: 1.15,
  },
]);

/** Map `BODY_VISUAL_PROFILE` integer id (0..14) to its `ATMO_ARCHETYPE` array layer (0..7). */
export function profileToAtmoArchetype(visualProfile: number): number {
  const profile = Math.round(visualProfile);
  if (profile === 1) return ATMO_ARCHETYPE.venus;
  if (profile === 3) return ATMO_ARCHETYPE.mars;
  if (profile === 4 || profile === 5) return ATMO_ARCHETYPE.gasGiant;
  if (profile === 6) return ATMO_ARCHETYPE.uranus;
  if (profile === 7) return ATMO_ARCHETYPE.neptune;
  if (profile === 11) return ATMO_ARCHETYPE.titan;
  if (profile === 9 || profile === 12) return ATMO_ARCHETYPE.tenuousN2;
  return ATMO_ARCHETYPE.earth;
}

/** Pack the 8 `ATMO_ARCHETYPES` into a 128-float uniform buffer matching `AtmoArchetypeTable`. */
export function packAtmoArchetypeTable(): Float32Array {
  const out = new Float32Array(ATMO_ARCHETYPE_COUNT * ATMO_ARCHETYPE_FLOATS);
  for (let i = 0; i < ATMO_ARCHETYPE_COUNT; i += 1) {
    const spec = ATMO_ARCHETYPES[i]!;
    const base = i * ATMO_ARCHETYPE_FLOATS;
    out[base + 0] = spec.rayleighBetaKm[0];
    out[base + 1] = spec.rayleighBetaKm[1];
    out[base + 2] = spec.rayleighBetaKm[2];
    out[base + 3] = spec.rayleighScaleHeightKm;
    out[base + 4] = spec.mieBetaScatKm[0];
    out[base + 5] = spec.mieBetaScatKm[1];
    out[base + 6] = spec.mieBetaScatKm[2];
    out[base + 7] = spec.mieScaleHeightKm;
    out[base + 8] = spec.absorptionBetaKm[0];
    out[base + 9] = spec.absorptionBetaKm[1];
    out[base + 10] = spec.absorptionBetaKm[2];
    out[base + 11] = spec.mieExtinctionMultiplier;
    out[base + 12] = spec.absorptionPeakKm;
    out[base + 13] = spec.absorptionWidthKm;
    out[base + 14] = spec.mieG;
    out[base + 15] = spec.visualGain;
  }
  return out;
}

/** Inverse Hillaire transmittance UV `(u, v) ∈ [0, 1]` → `(rKm, muS)`. */
export function atmoTransmittanceUvToRMu(u: number, v: number): readonly [number, number] {
  const xMu = Math.min(1, Math.max(0, (u * ATMO_TRANS_WIDTH - 0.5) / (ATMO_TRANS_WIDTH - 1)));
  const xR = Math.min(1, Math.max(0, (v * ATMO_TRANS_HEIGHT - 0.5) / (ATMO_TRANS_HEIGHT - 1)));
  const hMax = Math.sqrt(Math.max(ATMO_R_TOP_KM ** 2 - ATMO_R_BOTTOM_KM ** 2, 0));
  const rho = hMax * xR;
  const rKm = Math.sqrt(rho * rho + ATMO_R_BOTTOM_KM * ATMO_R_BOTTOM_KM);
  const dMin = ATMO_R_TOP_KM - rKm;
  const dMax = rho + hMax;
  const d = dMin + xMu * (dMax - dMin);
  const mu =
    d > 1e-5
      ? Math.min(1, Math.max(-1, (hMax * hMax - rho * rho - d * d) / (2 * rKm * d)))
      : 1;
  return [rKm, mu];
}

/** Forward Hillaire transmittance mapping `(rKm, muS)` → texel-centered UV `(u, v) ∈ [0, 1]`. */
export function atmoRMuToTransmittanceUv(rKm: number, muS: number): readonly [number, number] {
  const rC = Math.min(ATMO_R_TOP_KM, Math.max(ATMO_R_BOTTOM_KM, rKm));
  const muC = Math.min(1, Math.max(-1, muS));
  const hMax = Math.sqrt(Math.max(ATMO_R_TOP_KM ** 2 - ATMO_R_BOTTOM_KM ** 2, 0));
  const rho = Math.sqrt(Math.max(rC * rC - ATMO_R_BOTTOM_KM * ATMO_R_BOTTOM_KM, 0));
  const disc = Math.max(0, rC * rC * (muC * muC - 1) + ATMO_R_TOP_KM * ATMO_R_TOP_KM);
  const d = Math.max(0, -rC * muC + Math.sqrt(disc));
  const dMin = ATMO_R_TOP_KM - rC;
  const dMax = rho + hMax;
  const xMu = Math.min(1, Math.max(0, (d - dMin) / Math.max(dMax - dMin, 1e-6)));
  const xR = Math.min(1, Math.max(0, rho / Math.max(hMax, 1e-6)));
  return [
    (0.5 + xMu * (ATMO_TRANS_WIDTH - 1)) / ATMO_TRANS_WIDTH,
    (0.5 + xR * (ATMO_TRANS_HEIGHT - 1)) / ATMO_TRANS_HEIGHT,
  ];
}

export interface AtmoLutBundle {
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly bindGroup: GPUBindGroup;
  readonly transTexture: GPUTexture;
  readonly msTexture: GPUTexture;
  readonly paramsBuffer: GPUBuffer;
  readonly sampler: GPUSampler;
}

const atmoLutCache = new WeakMap<GPUDevice, Promise<AtmoLutBundle>>();

/**
 * Compile and precompute the 2D-array Hillaire transmittance + multiple-scattering LUTs once per
 * `GPUDevice` and return the cached read bind group + layout for `scene.wgsl`.
 */
export async function createAtmoLuts(device: GPUDevice): Promise<AtmoLutBundle> {
  const tableData = packAtmoArchetypeTable();
  const paramsBuffer = device.createBuffer({
    label: 'hillaire atmosphere archetype table',
    size: tableData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(paramsBuffer, 0, tableData);

  const transTexture = device.createTexture({
    label: 'hillaire transmittance lut',
    size: [ATMO_TRANS_WIDTH, ATMO_TRANS_HEIGHT, ATMO_ARCHETYPE_COUNT],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  const msTexture = device.createTexture({
    label: 'hillaire multiscatter lut',
    size: [ATMO_MS_SIZE, ATMO_MS_SIZE, ATMO_ARCHETYPE_COUNT],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  const sampler = device.createSampler({
    label: 'hillaire lut linear sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });

  const transArrayView = transTexture.createView({ dimension: '2d-array' });
  const msArrayView = msTexture.createView({ dimension: '2d-array' });

  const tableLayout = device.createBindGroupLayout({
    label: 'hillaire compute uniform layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'uniform' },
      },
    ],
  });
  const transOutLayout = device.createBindGroupLayout({
    label: 'hillaire trans out layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' },
      },
    ],
  });
  const emptyLayout = device.createBindGroupLayout({
    label: 'hillaire empty layout',
    entries: [],
  });
  const msIoLayout = device.createBindGroupLayout({
    label: 'hillaire multiscatter io layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '2d-array' },
      },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' },
      },
    ],
  });

  const module = device.createShaderModule({ label: 'hillaire atmo lut compute', code: atmoLutSource });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length > 0) {
    throw new Error(`WGSL compilation failed (atmosphere-lut): ${errors.map((e) => e.message).join('; ')}`);
  }

  const transPipeline = await device.createComputePipelineAsync({
    label: 'hillaire transmittance compute',
    layout: device.createPipelineLayout({ bindGroupLayouts: [tableLayout, transOutLayout] }),
    compute: { module, entryPoint: 'cs_transmittance' },
  });
  const msPipeline = await device.createComputePipelineAsync({
    label: 'hillaire multiscatter compute',
    layout: device.createPipelineLayout({ bindGroupLayouts: [tableLayout, emptyLayout, msIoLayout] }),
    compute: { module, entryPoint: 'cs_multiscatter' },
  });

  const tableBg = device.createBindGroup({
    layout: tableLayout,
    entries: [{ binding: 0, resource: { buffer: paramsBuffer } }],
  });
  const transOutBg = device.createBindGroup({
    layout: transOutLayout,
    entries: [{ binding: 0, resource: transArrayView }],
  });
  const emptyBg = device.createBindGroup({
    layout: emptyLayout,
    entries: [],
  });
  const msIoBg = device.createBindGroup({
    layout: msIoLayout,
    entries: [
      { binding: 0, resource: transArrayView },
      { binding: 1, resource: sampler },
      { binding: 2, resource: msArrayView },
    ],
  });

  const encoder = device.createCommandEncoder({ label: 'precompute hillaire atmo luts' });
  const transPass = encoder.beginComputePass();
  transPass.setPipeline(transPipeline);
  transPass.setBindGroup(0, tableBg);
  transPass.setBindGroup(1, transOutBg);
  transPass.dispatchWorkgroups(Math.ceil(ATMO_TRANS_WIDTH / 8), Math.ceil(ATMO_TRANS_HEIGHT / 8), ATMO_ARCHETYPE_COUNT);
  transPass.end();

  const msPass = encoder.beginComputePass();
  msPass.setPipeline(msPipeline);
  msPass.setBindGroup(0, tableBg);
  msPass.setBindGroup(1, emptyBg);
  msPass.setBindGroup(2, msIoBg);
  msPass.dispatchWorkgroups(Math.ceil(ATMO_MS_SIZE / 8), Math.ceil(ATMO_MS_SIZE / 8), ATMO_ARCHETYPE_COUNT);
  msPass.end();
  device.queue.submit([encoder.finish()]);

  const bindGroupLayout = device.createBindGroupLayout({
    label: 'scene hillaire atmosphere lut layout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d-array' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d-array' },
      },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });

  const bindGroup = device.createBindGroup({
    label: 'scene hillaire atmosphere luts',
    layout: bindGroupLayout,
    entries: [
      { binding: 0, resource: transArrayView },
      { binding: 1, resource: msArrayView },
      { binding: 2, resource: sampler },
      { binding: 3, resource: { buffer: paramsBuffer } },
    ],
  });

  return {
    bindGroupLayout,
    bindGroup,
    transTexture,
    msTexture,
    paramsBuffer,
    sampler,
  };
}

/** Device-scoped singleton precomputed Hillaire LUTs (matches `noise3dLutCache` lifetime). */
export async function getOrCreateAtmoLuts(device: GPUDevice): Promise<AtmoLutBundle> {
  const existing = atmoLutCache.get(device);
  if (existing) return existing;
  const pending = createAtmoLuts(device).catch((err) => {
    atmoLutCache.delete(device);
    throw err;
  });
  atmoLutCache.set(device, pending);
  return pending;
}
