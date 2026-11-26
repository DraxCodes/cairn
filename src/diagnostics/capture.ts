/**
 * Media capture providers for WebGPU screenshots and short WebM recordings.
 *
 * Per `docs/notes/webgpu-canvas-snapshot.md`, `canvas.toDataURL()` / `createImageBitmap(canvas)`
 * returns all-zero images on a WebGPU swapchain canvas, so both PNG snapshots and WebM video
 * frames read pixels via offscreen GPU readback (`captureWebGpuFrame`) and composite `#flight-fx`
 * (+ an optional HUD/telemetry overlay when mode === 'viewport+hud').
 */

import type { CaptureAttachment, CaptureMode, CaptureProvider, DiagnosticsContext } from './types';

function makeAttachmentId(prefix: string): string {
  try {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  } catch {
    return `${prefix}-${Date.now().toString(36)}`;
  }
}

function drawHudOverlay(
  ctx2d: CanvasRenderingContext2D,
  width: number,
  height: number,
  diagCtx: DiagnosticsContext,
): void {
  const scene = diagCtx.getSceneState();
  const perf = diagCtx.getPerfSnapshot();
  const scale = Math.max(0.85, Math.min(1.35, width / 1280));
  const pad = Math.round(14 * scale);
  const boxW = Math.min(width - pad * 2, Math.round(440 * scale));
  const lines = [
    `CAIRN  ·  ${scene.address}  (seed: ${scene.seed})`,
    `SCENE: ${scene.sceneDescription}`,
    `DRIVE: ${scene.driveId}${scene.flightStatus ? ` · ${scene.flightStatus}` : ''}`,
    `CAM: (${scene.camera.x.toExponential(2)}, ${scene.camera.y.toExponential(2)}, ${scene.camera.z.toExponential(2)}) yaw=${scene.camera.yaw.toFixed(2)} pitch=${scene.camera.pitch.toFixed(2)}`,
    `GPU: ${scene.gpuDescription}  ·  gen ${scene.pipelineGeneration}`,
    perf
      ? `FPS: ${Math.round(perf.fps)}  ·  p50/p95: ${perf.frameDeltaP50Ms.toFixed(1)}/${perf.frameDeltaP95Ms.toFixed(1)} ms  ·  GPU: ${perf.gpuTotalPassMs !== null ? `${perf.gpuTotalPassMs.toFixed(2)} ms` : 'n/a'}  ·  CPU: ${perf.cpuFrameMs.toFixed(2)} ms`
      : 'PERF: collecting...',
  ];

  const lineH = Math.round(17 * scale);
  const boxH = pad * 2 + lines.length * lineH;
  if (boxH > height - pad) return;

  ctx2d.save();
  ctx2d.fillStyle = 'rgba(8, 12, 22, 0.78)';
  ctx2d.strokeStyle = 'rgba(150, 180, 230, 0.28)';
  ctx2d.lineWidth = Math.max(1, scale);
  ctx2d.beginPath();
  ctx2d.roundRect(pad, pad, boxW, boxH, Math.round(8 * scale));
  ctx2d.fill();
  ctx2d.stroke();

  ctx2d.font = `${Math.round(11 * scale)}px ui-monospace, "Cascadia Mono", Consolas, monospace`;
  ctx2d.textBaseline = 'top';
  for (let i = 0; i < lines.length; i += 1) {
    ctx2d.fillStyle = i === 0 ? '#9cc2ff' : i === lines.length - 1 ? '#d9e2f2' : '#b7c5dc';
    ctx2d.fillText(lines[i]!, pad + Math.round(10 * scale), pad + Math.round(8 * scale) + i * lineH, boxW - Math.round(20 * scale));
  }
  ctx2d.restore();
}

async function renderCompositeFrameToCanvas(
  diagCtx: DiagnosticsContext,
  mode: CaptureMode,
  targetCanvas: HTMLCanvasElement,
  maxWidth: number,
  reusableImageData: { width: number; height: number; imageData: ImageData } | null,
): Promise<{ width: number; height: number; imageData: ImageData }> {
  const { width, height, rgba } = await diagCtx.captureWebGpuFrame(maxWidth);
  if (targetCanvas.width !== width || targetCanvas.height !== height) {
    targetCanvas.width = width;
    targetCanvas.height = height;
  }
  const ctx2d = targetCanvas.getContext('2d');
  if (!ctx2d) throw new Error('2D canvas context unavailable for capture compositing.');

  let imageData = reusableImageData?.imageData;
  if (
    !reusableImageData ||
    reusableImageData.width !== width ||
    reusableImageData.height !== height ||
    !imageData
  ) {
    imageData = new ImageData(width, height);
  }
  imageData.data.set(rgba);
  ctx2d.putImageData(imageData, 0, 0);

  const fxCanvas = diagCtx.getFlightFxCanvas();
  if (fxCanvas && fxCanvas.width > 0 && fxCanvas.height > 0) {
    ctx2d.drawImage(fxCanvas, 0, 0, width, height);
  }

  if (mode === 'viewport+hud') {
    drawHudOverlay(ctx2d, width, height, diagCtx);
  }

  return { width, height, imageData };
}

export async function captureScreenshot(
  diagCtx: DiagnosticsContext,
  mode: CaptureMode,
): Promise<CaptureAttachment> {
  const canvas = document.createElement('canvas');
  const { width, height } = await renderCompositeFrameToCanvas(diagCtx, mode, canvas, 1920, null);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (out) => (out ? resolve(out) : reject(new Error('PNG encoding returned empty blob.'))),
      'image/png',
    );
  });
  const id = makeAttachmentId('shot');
  return {
    id,
    kind: 'screenshot',
    mode,
    mimeType: 'image/png',
    filename: `cairn-${id}.png`,
    blob,
    previewUrl: URL.createObjectURL(blob),
    width,
    height,
    createdAt: new Date().toISOString(),
  };
}

export function createScreenshotProvider(): CaptureProvider {
  return {
    id: 'screenshot',
    label: 'Capture Screenshot',
    kind: 'screenshot',
    capture: captureScreenshot,
  };
}

export interface VideoRecorderSession {
  stop(): Promise<CaptureAttachment>;
}

function chooseVideoMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'video/webm';
  const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return 'video/webm';
}

export async function startVideoRecording(
  diagCtx: DiagnosticsContext,
  mode: CaptureMode,
  options: {
    maxDurationMs?: number;
    onProgress?: (elapsedMs: number) => void;
    onAutoStop?: (attachment: CaptureAttachment) => void;
    onError?: (err: Error) => void;
  } = {},
): Promise<VideoRecorderSession> {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('MediaRecorder is not available in this browser.');
  }
  const maxDurationMs = options.maxDurationMs ?? 15_000;
  const stagingCanvas = document.createElement('canvas');

  // Seed staging canvas dimensions with one initial frame before captureStream starts.
  let cachedImg = await renderCompositeFrameToCanvas(diagCtx, mode, stagingCanvas, 960, null);
  if (typeof stagingCanvas.captureStream !== 'function') {
    throw new Error('canvas.captureStream is not supported in this browser.');
  }

  const stream = stagingCanvas.captureStream(20);
  const mimeType = chooseVideoMimeType();
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: 2_500_000,
  });

  const chunks: Blob[] = [];
  recorder.addEventListener('dataavailable', (event) => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  });

  let stopped = false;
  let timerId = 0;
  const startedAt = performance.now();

  let resolveStop!: (attachment: CaptureAttachment) => void;
  let rejectStop!: (error: unknown) => void;
  const completion = new Promise<CaptureAttachment>((resolve, reject) => {
    resolveStop = resolve;
    rejectStop = reject;
  });

  recorder.addEventListener('stop', () => {
    for (const track of stream.getTracks()) track.stop();
    const durationMs = Math.max(100, Math.round(performance.now() - startedAt));
    const blob = new Blob(chunks, { type: mimeType.split(';')[0] || 'video/webm' });
    const id = makeAttachmentId('clip');
    const attachment: CaptureAttachment = {
      id,
      kind: 'video',
      mode,
      mimeType: blob.type || 'video/webm',
      filename: `cairn-${id}.webm`,
      blob,
      previewUrl: URL.createObjectURL(blob),
      width: stagingCanvas.width,
      height: stagingCanvas.height,
      durationMs,
      createdAt: new Date().toISOString(),
    };
    resolveStop(attachment);
  });

  recorder.addEventListener('error', (event) => {
    stopped = true;
    window.clearTimeout(timerId);
    for (const track of stream.getTracks()) track.stop();
    const err = new Error(`MediaRecorder error: ${String((event as ErrorEvent).message ?? 'unknown')}`);
    options.onError?.(err);
    rejectStop(err);
  });

  recorder.start(250);

  const pump = async (): Promise<void> => {
    while (!stopped) {
      const elapsed = performance.now() - startedAt;
      options.onProgress?.(elapsed);
      if (elapsed >= maxDurationMs) {
        stopped = true;
        if (recorder.state !== 'inactive') recorder.stop();
        try {
          const attachment = await completion;
          options.onAutoStop?.(attachment);
        } catch {
          // Handled via error listener.
        }
        return;
      }
      const frameStart = performance.now();
      try {
        cachedImg = await renderCompositeFrameToCanvas(diagCtx, mode, stagingCanvas, 960, cachedImg);
      } catch (err) {
        stopped = true;
        if (recorder.state !== 'inactive') recorder.stop();
        const error = err instanceof Error ? err : new Error(String(err));
        options.onError?.(error);
        rejectStop(error);
        return;
      }
      const frameCost = performance.now() - frameStart;
      const waitMs = Math.max(16, 50 - frameCost);
      await new Promise<void>((r) => {
        timerId = window.setTimeout(r, waitMs);
      });
    }
  };

  void pump();

  return {
    async stop(): Promise<CaptureAttachment> {
      if (!stopped) {
        stopped = true;
        window.clearTimeout(timerId);
        if (recorder.state !== 'inactive') recorder.stop();
      }
      return completion;
    },
  };
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('FileReader did not produce a data URL.'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed.'));
    reader.readAsDataURL(blob);
  });
}
