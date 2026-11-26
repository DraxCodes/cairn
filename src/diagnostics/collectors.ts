/**
 * Built-in metric collectors plugging into `DiagnosticsRegistry`.
 */

import type { MetricCollector } from './types';

interface NavigatorWithMemory extends Navigator {
  readonly deviceMemory?: number;
}

interface PerformanceWithMemory extends Performance {
  readonly memory?: {
    readonly usedJSHeapSize: number;
    readonly totalJSHeapSize: number;
    readonly jsHeapSizeLimit: number;
  };
}

const BYTES_PER_MIB = 1024 * 1024;

export function createPerfCollector(): MetricCollector {
  return {
    id: 'perf',
    label: 'Performance Telemetry',
    collect(ctx) {
      const snap = ctx.getPerfSnapshot();
      if (!snap) {
        return { ready: false };
      }
      return { ready: true, ...snap };
    },
  };
}

export function createSceneStateCollector(): MetricCollector {
  return {
    id: 'scene',
    label: 'Scene & Camera State',
    collect(ctx) {
      const scene = ctx.getSceneState();
      return {
        seed: scene.seed,
        epoch: scene.epoch,
        address: scene.address,
        from: scene.from,
        clockSeconds: scene.clockSeconds,
        clockPaused: scene.clockPaused,
        camera: {
          x: scene.camera.x,
          y: scene.camera.y,
          z: scene.camera.z,
          yaw: scene.camera.yaw,
          pitch: scene.camera.pitch,
          target: scene.camera.target,
        },
        drive: scene.driveId,
        driveManualOverride: scene.driveManualOverride,
        flight: scene.flightStatus,
        scene: scene.sceneDescription,
        gpu: scene.gpuDescription,
        pipelineGeneration: scene.pipelineGeneration,
        shaderError: scene.shaderError,
        galaxy: scene.galaxySummary,
      };
    },
  };
}

export function createMemoryCollector(): MetricCollector {
  return {
    id: 'memory',
    label: 'Memory & Environment',
    collect() {
      const mem = (performance as PerformanceWithMemory).memory;
      const nav = navigator as NavigatorWithMemory;
      return {
        jsHeapUsedMB: mem ? Number((mem.usedJSHeapSize / BYTES_PER_MIB).toFixed(2)) : null,
        jsHeapTotalMB: mem ? Number((mem.totalJSHeapSize / BYTES_PER_MIB).toFixed(2)) : null,
        jsHeapLimitMB: mem ? Number((mem.jsHeapSizeLimit / BYTES_PER_MIB).toFixed(2)) : null,
        hardwareConcurrency: typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : null,
        deviceMemoryGB: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      };
    },
  };
}
