import type { Plugin } from 'vite';

export interface DiskReportFiles {
  readonly json: string;
  readonly markdown: string;
  readonly screenshot: string | null;
  readonly video: string | null;
}

export interface DiskReportSummary {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly address: string;
  readonly fps: number | null;
  readonly hasScreenshot: boolean;
  readonly hasVideo: boolean;
  readonly dirPath: string;
  readonly files: DiskReportFiles;
  readonly agentPrompt: string;
}

export interface SaveDiskReportResult {
  readonly ok: boolean;
  readonly id: string;
  readonly dirPath: string;
  readonly files: DiskReportFiles;
  readonly agentPrompt: string;
  readonly summary: DiskReportSummary;
}

export function validateLocalRequest(headers: { host?: string; origin?: string }): {
  ok: boolean;
  reason?: string;
} {
  throw new Error('Stub only');
}

export function buildReportMarkdown(
  payload: Record<string, unknown>,
  dirPath: string,
  files: DiskReportFiles,
): string;

export function buildAntigravityPrompt(
  payload: Record<string, unknown>,
  dirPath: string,
  files: DiskReportFiles,
): string;

export function listDiskReports(rootDir: string): Promise<DiskReportSummary[]>;

export function saveReportToDisk(
  rootDir: string,
  payload: Record<string, unknown>,
): Promise<SaveDiskReportResult>;

export function diagnosticsDevPlugin(): Plugin;
