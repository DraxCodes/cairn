import { describe, expect, it } from 'vitest';
import { createPerfTracker, type PerfFrameInput } from './perf-metrics';

function makeFrame(overrides: Partial<PerfFrameInput> = {}): PerfFrameInput {
  return {
    frameDeltaMs: 16.0,
    cpuFrameMs: 1.5,
    writeGalaxyMs: 0.5,
    writeFieldMs: 0.1,
    writeV2BodiesMs: 0.2,
    writePhenomenonMs: 0.05,
    writeSceneMs: 0.05,
    encodeSubmitMs: 0.4,
    galaxyRepacked: false,
    v2SkyQueried: false,
    v2BodiesRepacked: false,
    galaxyInstances: 60000,
    fieldInstances: 0,
    v2BodyInstances: 120,
    phenomenaDrawn: 2,
    drawCalls: 6,
    viewportWidth: 1920,
    viewportHeight: 1080,
    dpr: 1,
    tier: 'rich',
    fps: 60,
    ...overrides,
  };
}

describe('perf-metrics', () => {
  it('computes rolling frame-delta percentiles, EMAs, and counters', () => {
    const tracker = createPerfTracker();
    tracker.setGpuTimestampSupported(true);

    for (let i = 1; i <= 20; i += 1) {
      tracker.recordFrame(
        makeFrame({
          frameDeltaMs: i,
          cpuFrameMs: i === 1 ? 2 : 1,
          galaxyRepacked: i % 2 === 0,
          v2SkyQueried: i === 1,
          v2BodiesRepacked: i <= 3,
        }),
      );
    }

    tracker.recordPick(3.5);
    tracker.recordPick(1.5);
    tracker.recordSyncPhenomena(0.8);
    tracker.recordGpuPassMs(0.3, 1.2, 0.5);

    const snap = tracker.snapshot();
    expect(snap.frames).toBe(20);
    expect(snap.frameDeltaMs).toBe(20);
    expect(snap.frameDeltaP50Ms).toBe(10);
    expect(snap.frameDeltaP95Ms).toBe(19);
    expect(snap.frameDeltaMaxMs).toBe(20);
    expect(snap.cpuFrameMs).toBeGreaterThan(1);
    expect(snap.cpuFrameMs).toBeLessThan(1.2);
    expect(snap.galaxyRepacks).toBe(10);
    expect(snap.v2SkyQueries).toBe(1);
    expect(snap.v2BodyRepacks).toBe(3);
    expect(snap.pickCount).toBe(2);
    expect(snap.pickMaxMs).toBe(3.5);
    expect(snap.syncPhenomenaCount).toBe(1);
    expect(snap.gpuTimestampSupported).toBe(true);
    expect(snap.gpuHdrPassMs).toBeCloseTo(0.3, 5);
    expect(snap.gpuMainPassMs).toBeCloseTo(1.2, 5);
    expect(snap.gpuPostPassMs).toBeCloseTo(0.5, 5);
    expect(snap.gpuTotalPassMs).toBeCloseTo(2.0, 5);
  });

  it('resets counters, rolling ring buffer, and GPU timings cleanly', () => {
    const tracker = createPerfTracker();
    tracker.setGpuTimestampSupported(true);
    tracker.recordFrame(makeFrame({ frameDeltaMs: 12, galaxyRepacked: true }));
    tracker.recordPick(4.2);
    tracker.recordSyncPhenomena(0.9);
    tracker.recordGpuPassMs(0.4, 2.0, 0.6);

    tracker.reset();
    const snap = tracker.snapshot();
    expect(snap.frames).toBe(0);
    expect(snap.frameDeltaP50Ms).toBe(0);
    expect(snap.frameDeltaP95Ms).toBe(0);
    expect(snap.frameDeltaMaxMs).toBe(0);
    expect(snap.galaxyRepacks).toBe(0);
    expect(snap.pickCount).toBe(0);
    expect(snap.pickMaxMs).toBe(0);
    expect(snap.syncPhenomenaCount).toBe(0);
    expect(snap.gpuHdrPassMs).toBeNull();
    expect(snap.gpuMainPassMs).toBeNull();
    expect(snap.gpuPostPassMs).toBeNull();
    expect(snap.gpuTotalPassMs).toBeNull();
    expect(snap.gpuTimestampSupported).toBe(true);
  });
});
