/**
 * Lightweight, zero-per-frame-allocation performance telemetry collector for CPU frame stages,
 * spatial picking/phenomenon scans, draw stats, memory, and optional WebGPU timestamp passes.
 */

import type { GalaxyTier } from '../universe/galaxy';

export interface PerfFrameInput {
  readonly frameDeltaMs: number;
  readonly cpuFrameMs: number;
  readonly writeGalaxyMs: number;
  readonly writeFieldMs: number;
  readonly writeV2BodiesMs: number;
  readonly writePhenomenonMs: number;
  readonly writeSceneMs: number;
  readonly encodeSubmitMs: number;
  readonly galaxyRepacked: boolean;
  readonly v2SkyQueried: boolean;
  readonly v2BodiesRepacked: boolean;
  readonly galaxyInstances: number;
  readonly fieldInstances: number;
  readonly v2BodyInstances: number;
  readonly phenomenaDrawn: number;
  readonly drawCalls: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly dpr: number;
  readonly tier: GalaxyTier;
  readonly fps: number;
}

export interface PerfSnapshot {
  readonly fps: number;
  readonly frames: number;
  readonly frameDeltaMs: number;
  readonly frameDeltaP50Ms: number;
  readonly frameDeltaP95Ms: number;
  readonly frameDeltaMaxMs: number;

  readonly cpuFrameMs: number;
  readonly writeGalaxyMs: number;
  readonly writeFieldMs: number;
  readonly writeV2BodiesMs: number;
  readonly writePhenomenonMs: number;
  readonly writeSceneMs: number;
  readonly encodeSubmitMs: number;
  readonly pickMs: number;
  readonly pickMaxMs: number;
  readonly syncPhenomenaMs: number;

  readonly galaxyRepacks: number;
  readonly v2SkyQueries: number;
  readonly v2BodyRepacks: number;
  readonly pickCount: number;
  readonly syncPhenomenaCount: number;

  readonly galaxyInstances: number;
  readonly fieldInstances: number;
  readonly v2BodyInstances: number;
  readonly phenomenaDrawn: number;
  readonly drawCalls: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly dpr: number;
  readonly tier: GalaxyTier;

  readonly gpuTimestampSupported: boolean;
  readonly gpuHdrPassMs: number | null;
  readonly gpuMainPassMs: number | null;
  readonly gpuPostPassMs: number | null;
  readonly gpuTotalPassMs: number | null;

  readonly jsHeapUsedMB: number | null;
  readonly jsHeapTotalMB: number | null;
  readonly jsHeapLimitMB: number | null;
}

export interface PerfTracker {
  setGpuTimestampSupported(supported: boolean): void;
  recordFrame(input: PerfFrameInput): void;
  recordPick(ms: number): void;
  recordSyncPhenomena(ms: number): void;
  recordGpuPassMs(hdrMs: number | null, mainMs: number | null, postMs?: number | null): void;
  snapshot(): PerfSnapshot;
  reset(): void;
}

interface PerformanceWithMemory extends Performance {
  readonly memory?: {
    readonly usedJSHeapSize: number;
    readonly totalJSHeapSize: number;
    readonly jsHeapSizeLimit: number;
  };
}

const RING_CAPACITY = 120;
const EMA_ALPHA = 0.12;
const BYTES_PER_MIB = 1024 * 1024;

function updateEma(prev: number, next: number, count: number): number {
  if (count <= 1) return next;
  return prev * (1 - EMA_ALPHA) + next * EMA_ALPHA;
}

function readHeapMemory(): {
  jsHeapUsedMB: number | null;
  jsHeapTotalMB: number | null;
  jsHeapLimitMB: number | null;
} {
  const mem = (performance as PerformanceWithMemory).memory;
  if (!mem) {
    return { jsHeapUsedMB: null, jsHeapTotalMB: null, jsHeapLimitMB: null };
  }
  return {
    jsHeapUsedMB: Number((mem.usedJSHeapSize / BYTES_PER_MIB).toFixed(2)),
    jsHeapTotalMB: Number((mem.totalJSHeapSize / BYTES_PER_MIB).toFixed(2)),
    jsHeapLimitMB: Number((mem.jsHeapSizeLimit / BYTES_PER_MIB).toFixed(2)),
  };
}

export function createPerfTracker(): PerfTracker {
  const deltaRing = new Float64Array(RING_CAPACITY);
  const scratchSort = new Float64Array(RING_CAPACITY);

  let ringHead = 0;
  let ringCount = 0;

  let fps = 0;
  let frames = 0;
  let lastFrameDeltaMs = 0;
  let frameDeltaMaxMs = 0;

  let cpuFrameMs = 0;
  let writeGalaxyMs = 0;
  let writeFieldMs = 0;
  let writeV2BodiesMs = 0;
  let writePhenomenonMs = 0;
  let writeSceneMs = 0;
  let encodeSubmitMs = 0;

  let pickMs = 0;
  let pickMaxMs = 0;
  let pickCount = 0;

  let syncPhenomenaMs = 0;
  let syncPhenomenaCount = 0;

  let galaxyRepacks = 0;
  let v2SkyQueries = 0;
  let v2BodyRepacks = 0;

  let galaxyInstances = 0;
  let fieldInstances = 0;
  let v2BodyInstances = 0;
  let phenomenaDrawn = 0;
  let drawCalls = 0;
  let viewportWidth = 0;
  let viewportHeight = 0;
  let dpr = 1;
  let tier: GalaxyTier = 'rich';

  let gpuTimestampSupported = false;
  let gpuHdrPassMs: number | null = null;
  let gpuMainPassMs: number | null = null;
  let gpuPostPassMs: number | null = null;
  let gpuTimingCount = 0;

  return {
    setGpuTimestampSupported(supported: boolean): void {
      gpuTimestampSupported = supported;
    },

    recordFrame(input: PerfFrameInput): void {
      frames += 1;
      fps = input.fps;

      if (input.frameDeltaMs > 0 && Number.isFinite(input.frameDeltaMs)) {
        lastFrameDeltaMs = input.frameDeltaMs;
        if (input.frameDeltaMs > frameDeltaMaxMs) {
          frameDeltaMaxMs = input.frameDeltaMs;
        }
        deltaRing[ringHead] = input.frameDeltaMs;
        ringHead = (ringHead + 1) % RING_CAPACITY;
        if (ringCount < RING_CAPACITY) ringCount += 1;
      }

      cpuFrameMs = updateEma(cpuFrameMs, input.cpuFrameMs, frames);
      writeGalaxyMs = updateEma(writeGalaxyMs, input.writeGalaxyMs, frames);
      writeFieldMs = updateEma(writeFieldMs, input.writeFieldMs, frames);
      writeV2BodiesMs = updateEma(writeV2BodiesMs, input.writeV2BodiesMs, frames);
      writePhenomenonMs = updateEma(writePhenomenonMs, input.writePhenomenonMs, frames);
      writeSceneMs = updateEma(writeSceneMs, input.writeSceneMs, frames);
      encodeSubmitMs = updateEma(encodeSubmitMs, input.encodeSubmitMs, frames);

      if (input.galaxyRepacked) galaxyRepacks += 1;
      if (input.v2SkyQueried) v2SkyQueries += 1;
      if (input.v2BodiesRepacked) v2BodyRepacks += 1;

      galaxyInstances = input.galaxyInstances;
      fieldInstances = input.fieldInstances;
      v2BodyInstances = input.v2BodyInstances;
      phenomenaDrawn = input.phenomenaDrawn;
      drawCalls = input.drawCalls;
      viewportWidth = input.viewportWidth;
      viewportHeight = input.viewportHeight;
      dpr = input.dpr;
      tier = input.tier;
    },

    recordPick(ms: number): void {
      if (!Number.isFinite(ms) || ms < 0) return;
      pickCount += 1;
      pickMs = updateEma(pickMs, ms, pickCount);
      if (ms > pickMaxMs) pickMaxMs = ms;
    },

    recordSyncPhenomena(ms: number): void {
      if (!Number.isFinite(ms) || ms < 0) return;
      syncPhenomenaCount += 1;
      syncPhenomenaMs = updateEma(syncPhenomenaMs, ms, syncPhenomenaCount);
    },

    recordGpuPassMs(
      hdrMs: number | null,
      mainMs: number | null,
      postMs: number | null = null,
    ): void {
      const validHdr = hdrMs !== null && Number.isFinite(hdrMs) && hdrMs >= 0 ? hdrMs : null;
      const validMain = mainMs !== null && Number.isFinite(mainMs) && mainMs >= 0 ? mainMs : null;
      const validPost = postMs !== null && Number.isFinite(postMs) && postMs >= 0 ? postMs : null;
      if (validHdr === null && validMain === null && validPost === null) return;
      gpuTimingCount += 1;
      if (validHdr !== null) {
        gpuHdrPassMs =
          gpuHdrPassMs === null || gpuTimingCount <= 1
            ? validHdr
            : gpuHdrPassMs * (1 - EMA_ALPHA) + validHdr * EMA_ALPHA;
      } else if (hdrMs === null) {
        gpuHdrPassMs = null;
      }
      if (validMain !== null) {
        gpuMainPassMs =
          gpuMainPassMs === null || gpuTimingCount <= 1
            ? validMain
            : gpuMainPassMs * (1 - EMA_ALPHA) + validMain * EMA_ALPHA;
      }
      if (validPost !== null) {
        gpuPostPassMs =
          gpuPostPassMs === null || gpuTimingCount <= 1
            ? validPost
            : gpuPostPassMs * (1 - EMA_ALPHA) + validPost * EMA_ALPHA;
      }
    },

    snapshot(): PerfSnapshot {
      let frameDeltaP50Ms = 0;
      let frameDeltaP95Ms = 0;
      if (ringCount > 0) {
        for (let i = 0; i < ringCount; i += 1) {
          scratchSort[i] = deltaRing[i]!;
        }
        const view = scratchSort.subarray(0, ringCount);
        view.sort();
        frameDeltaP50Ms = view[Math.floor((ringCount - 1) * 0.5)]!;
        frameDeltaP95Ms = view[Math.floor((ringCount - 1) * 0.95)]!;
      }

      const mem = readHeapMemory();
      const gpuTotalPassMs =
        gpuHdrPassMs !== null || gpuMainPassMs !== null || gpuPostPassMs !== null
          ? (gpuHdrPassMs ?? 0) + (gpuMainPassMs ?? 0) + (gpuPostPassMs ?? 0)
          : null;

      return {
        fps,
        frames,
        frameDeltaMs: lastFrameDeltaMs,
        frameDeltaP50Ms,
        frameDeltaP95Ms,
        frameDeltaMaxMs,
        cpuFrameMs,
        writeGalaxyMs,
        writeFieldMs,
        writeV2BodiesMs,
        writePhenomenonMs,
        writeSceneMs,
        encodeSubmitMs,
        pickMs,
        pickMaxMs,
        syncPhenomenaMs,
        galaxyRepacks,
        v2SkyQueries,
        v2BodyRepacks,
        pickCount,
        syncPhenomenaCount,
        galaxyInstances,
        fieldInstances,
        v2BodyInstances,
        phenomenaDrawn,
        drawCalls,
        viewportWidth,
        viewportHeight,
        dpr,
        tier,
        gpuTimestampSupported,
        gpuHdrPassMs,
        gpuMainPassMs,
        gpuPostPassMs,
        gpuTotalPassMs,
        jsHeapUsedMB: mem.jsHeapUsedMB,
        jsHeapTotalMB: mem.jsHeapTotalMB,
        jsHeapLimitMB: mem.jsHeapLimitMB,
      };
    },

    reset(): void {
      deltaRing.fill(0);
      ringHead = 0;
      ringCount = 0;
      frames = 0;
      lastFrameDeltaMs = 0;
      frameDeltaMaxMs = 0;
      cpuFrameMs = 0;
      writeGalaxyMs = 0;
      writeFieldMs = 0;
      writeV2BodiesMs = 0;
      writePhenomenonMs = 0;
      writeSceneMs = 0;
      encodeSubmitMs = 0;
      pickMs = 0;
      pickMaxMs = 0;
      pickCount = 0;
      syncPhenomenaMs = 0;
      syncPhenomenaCount = 0;
      galaxyRepacks = 0;
      v2SkyQueries = 0;
      v2BodyRepacks = 0;
      gpuHdrPassMs = null;
      gpuMainPassMs = null;
      gpuPostPassMs = null;
      gpuTimingCount = 0;
    },
  };
}
