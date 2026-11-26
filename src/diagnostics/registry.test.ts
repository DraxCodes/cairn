import { describe, expect, it } from 'vitest';
import {
  createDiagnosticsRegistry,
  formatReportMarkdown,
  type BugReportBundle,
  type MetricCollector,
} from './index';

function fakeContext() {
  return {
    getPerfSnapshot: () => null,
    resetPerf: () => {},
    getSceneState: () => ({
      seed: 'ugb-0',
      epoch: '1999-12-30T04:02:01.120Z',
      address: 'v2/0.0.0.0',
      from: null,
      clockSeconds: 10,
      clockPaused: false,
      camera: { x: 0, y: 0, z: 1e20, yaw: 0, pitch: 0, target: { x: 0, y: 0, z: 0 } },
      driveId: 'slipstream',
      driveManualOverride: false,
      flightStatus: null,
      sceneDescription: 'barred-spiral galaxy',
      gpuDescription: 'amd rdna-3',
      pipelineGeneration: 1,
      shaderError: null,
      galaxySummary: null,
    }),
    captureWebGpuFrame: async () => ({ width: 1, height: 1, rgba: new Uint8ClampedArray(4) }),
    getFlightFxCanvas: () => null,
    getUrl: () => 'http://127.0.0.1:5173/',
  };
}

describe('diagnostics registry', () => {
  it('orders sections, replaces duplicate IDs, and aggregates custom collectors', () => {
    const reg = createDiagnosticsRegistry();
    const customCollector: MetricCollector = {
      id: 'custom',
      label: 'Custom',
      collect: () => ({ value: 42 }),
    };
    reg.registerCollector(customCollector);
    reg.registerSection({
      id: 'second',
      title: 'Second',
      order: 20,
      mount: () => ({ update: () => {} }),
    });
    reg.registerSection({
      id: 'first',
      title: 'First',
      order: 10,
      mount: () => ({ update: () => {} }),
    });
    reg.registerSection({
      id: 'first',
      title: 'First Replaced',
      order: 5,
      mount: () => ({ update: () => {} }),
    });

    expect(reg.listSections().map((s) => s.title)).toEqual(['First Replaced', 'Second']);
    expect(reg.collectAll(fakeContext())).toEqual({ custom: { value: 42 } });
  });

  it('formats markdown summaries with metrics, scene state, and notes', () => {
    const bundle: BugReportBundle = {
      id: 'abc123',
      title: 'Nebula seam flicker',
      note: 'Saw a seam when rotating near core.',
      createdAt: '2026-11-26T03:00:00Z',
      url: 'http://127.0.0.1:5173/',
      metrics: {
        perf: { fps: 144, frameDeltaP50Ms: 6.9, frameDeltaP95Ms: 7.2, frameDeltaMaxMs: 8.1 },
        scene: { address: 'v2/0.0.0.0.2.15', scene: 'The Hollow Halo', drive: 'slipstream', gpu: 'amd rdna-3' },
        memory: { jsHeapUsedMB: 45, jsHeapTotalMB: 100 },
      },
      attachments: [],
    };
    const md = formatReportMarkdown(bundle);
    expect(md).toContain('Nebula seam flicker');
    expect(md).toContain('v2/0.0.0.0.2.15');
    expect(md).toContain('FPS:** 144');
    expect(md).toContain('Saw a seam when rotating near core.');
  });
});
