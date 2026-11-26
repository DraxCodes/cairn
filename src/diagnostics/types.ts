/**
 * Extensible plugin seams for Cairn's collapsible performance & bug-report diagnostics panel.
 *
 * New metric collectors, UI section cards, media capture providers, and export transports
 * register against `DiagnosticsRegistry` without rewriting the panel shell.
 */

import type { PerfSnapshot } from '../render/perf-metrics';
import type { Camera } from '../state/url-state';

export type CaptureMode = 'viewport' | 'viewport+hud';

export interface SceneStateSnapshot {
  readonly seed: string;
  readonly epoch: string;
  readonly address: string;
  readonly from: string | null;
  readonly clockSeconds: number;
  readonly clockPaused: boolean;
  readonly camera: Camera;
  readonly driveId: string;
  readonly driveManualOverride: boolean;
  readonly flightStatus: string | null;
  readonly sceneDescription: string;
  readonly gpuDescription: string;
  readonly pipelineGeneration: number;
  readonly shaderError: string | null;
  readonly galaxySummary: {
    readonly lod: number;
    readonly identity: number;
    readonly contrast: number;
    readonly count: number;
    readonly tier: string;
  } | null;
}

export interface DiagnosticsContext {
  getPerfSnapshot(): PerfSnapshot | null;
  resetPerf(): void;
  getSceneState(): SceneStateSnapshot;
  captureWebGpuFrame(
    maxWidth?: number,
  ): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }>;
  getFlightFxCanvas(): HTMLCanvasElement | null;
  getUrl(): string;
}

export interface MetricCollector<T = Record<string, unknown>> {
  readonly id: string;
  readonly label: string;
  collect(ctx: DiagnosticsContext): T;
}

export interface CaptureAttachment {
  readonly id: string;
  readonly kind: 'screenshot' | 'video';
  readonly mode: CaptureMode;
  readonly mimeType: string;
  readonly filename: string;
  readonly blob: Blob;
  readonly previewUrl: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationMs?: number;
  readonly createdAt: string;
}

export interface CaptureProvider {
  readonly id: string;
  readonly label: string;
  readonly kind: 'screenshot' | 'video';
  capture(ctx: DiagnosticsContext, mode: CaptureMode): Promise<CaptureAttachment>;
}

export interface BugReportBundle {
  readonly id: string;
  readonly title: string;
  readonly note: string;
  readonly createdAt: string;
  readonly url: string;
  readonly metrics: Readonly<Record<string, unknown>>;
  readonly attachments: readonly CaptureAttachment[];
}

export interface ExportResult {
  readonly ok: boolean;
  readonly message: string;
  readonly savedDiskDir?: string;
  readonly conversationId?: string | null;
  readonly agentPrompt?: string;
}

export interface ExportTransport {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  isAvailable(): boolean;
  send(bundle: BugReportBundle): Promise<ExportResult>;
}

export interface PanelSectionApi {
  readonly context: DiagnosticsContext;
  readonly registry: DiagnosticsRegistry;
  getAttachments(): readonly CaptureAttachment[];
  addAttachment(attachment: CaptureAttachment): void;
  removeAttachment(id: string): void;
  getCaptureMode(): CaptureMode;
  setCaptureMode(mode: CaptureMode): void;
  refreshHistory(): Promise<void>;
  notify(message: string, isError?: boolean): void;
}

export interface PanelSectionHandle {
  update(collected: Readonly<Record<string, unknown>>): void;
  dispose?(): void;
}

export interface PanelSection {
  readonly id: string;
  readonly title: string;
  readonly order: number;
  readonly defaultOpen?: boolean;
  mount(container: HTMLElement, api: PanelSectionApi): PanelSectionHandle;
}

export interface DevBridgeStatus {
  readonly devBridge: boolean;
  readonly reportsDir?: string;
  readonly antigravitySession: boolean;
}

export interface DiagnosticsRegistry {
  registerCollector(collector: MetricCollector): void;
  registerSection(section: PanelSection): void;
  registerCaptureProvider(provider: CaptureProvider): void;
  registerTransport(transport: ExportTransport): void;
  collectAll(ctx: DiagnosticsContext): Record<string, unknown>;
  listCollectors(): readonly MetricCollector[];
  listSections(): readonly PanelSection[];
  listCaptureProviders(): readonly CaptureProvider[];
  listTransports(): readonly ExportTransport[];
}

function upsertById<T extends { readonly id: string }>(list: T[], item: T): void {
  const existingIdx = list.findIndex((entry) => entry.id === item.id);
  if (existingIdx >= 0) {
    list[existingIdx] = item;
  } else {
    list.push(item);
  }
}

export function createDiagnosticsRegistry(): DiagnosticsRegistry {
  const collectors: MetricCollector[] = [];
  const sections: PanelSection[] = [];
  const captureProviders: CaptureProvider[] = [];
  const transports: ExportTransport[] = [];

  return {
    registerCollector(collector) {
      upsertById(collectors, collector);
    },
    registerSection(section) {
      upsertById(sections, section);
    },
    registerCaptureProvider(provider) {
      upsertById(captureProviders, provider);
    },
    registerTransport(transport) {
      upsertById(transports, transport);
    },
    collectAll(ctx) {
      const out: Record<string, unknown> = {};
      for (const collector of collectors) {
        out[collector.id] = collector.collect(ctx);
      }
      return out;
    },
    listCollectors() {
      return collectors;
    },
    listSections() {
      return [...sections].sort((a, b) => a.order - b.order);
    },
    listCaptureProviders() {
      return captureProviders;
    },
    listTransports() {
      return transports;
    },
  };
}
