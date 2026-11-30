/**
 * Device-scoped cache for GPUBindGroupLayout, GPUPipelineLayout, and compiled GPURenderPipeline
 * instances so `createRenderer()` across same-galaxy travel arrivals reuses warm pipelines instead
 * of recompiling ~15 WGSL shaders every transition.
 *
 * Keys incorporate shader source length + FNV-1a hash + render-target format so HMR shader edits
 * or format changes miss automatically, and `invalidateDevicePipelines` supports explicit HMR.
 */

import { fnv1a32 } from '../lib/hash';

interface DevicePipelineStore {
  readonly bindGroupLayouts: Map<string, GPUBindGroupLayout>;
  readonly pipelineLayouts: Map<string, GPUPipelineLayout>;
  readonly pipelines: Map<string, Promise<GPURenderPipeline>>;
}

const deviceStores = new WeakMap<GPUDevice, DevicePipelineStore>();

function getStore(device: GPUDevice): DevicePipelineStore {
  let store = deviceStores.get(device);
  if (!store) {
    store = {
      bindGroupLayouts: new Map(),
      pipelineLayouts: new Map(),
      pipelines: new Map(),
    };
    deviceStores.set(device, store);
  }
  return store;
}

export function shaderCacheKey(name: string, source: string, format: string = ''): string {
  const hash = fnv1a32(source).toString(16);
  return `${name}|${format}|${source.length}|${hash}`;
}

export function getOrCreateBindGroupLayout(
  device: GPUDevice,
  key: string,
  create: () => GPUBindGroupLayout,
): GPUBindGroupLayout {
  const store = getStore(device);
  const hit = store.bindGroupLayouts.get(key);
  if (hit) return hit;
  const created = create();
  store.bindGroupLayouts.set(key, created);
  return created;
}

export function getOrCreatePipelineLayout(
  device: GPUDevice,
  key: string,
  create: () => GPUPipelineLayout,
): GPUPipelineLayout {
  const store = getStore(device);
  const hit = store.pipelineLayouts.get(key);
  if (hit) return hit;
  const created = create();
  store.pipelineLayouts.set(key, created);
  return created;
}

export function getOrCreateCachedPipeline(
  device: GPUDevice,
  key: string,
  build: () => Promise<GPURenderPipeline>,
): Promise<GPURenderPipeline> {
  const store = getStore(device);
  const existing = store.pipelines.get(key);
  if (existing) return existing;

  const pending = build().catch((err) => {
    if (store.pipelines.get(key) === pending) {
      store.pipelines.delete(key);
    }
    throw err;
  });
  store.pipelines.set(key, pending);
  return pending;
}

export function invalidateDevicePipelines(device: GPUDevice, keyPrefix?: string): void {
  const store = deviceStores.get(device);
  if (!store) return;
  if (!keyPrefix) {
    store.pipelines.clear();
    return;
  }
  for (const key of store.pipelines.keys()) {
    if (key.startsWith(keyPrefix)) {
      store.pipelines.delete(key);
    }
  }
}
