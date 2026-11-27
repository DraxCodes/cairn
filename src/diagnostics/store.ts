/**
 * Persistent IndexedDB report store (`cairn-diagnostics-v1`) with an in-memory fallback when
 * IndexedDB is unavailable (e.g. unit tests or restricted browser contexts), plus shared
 * Markdown summary formatting.
 */

import type { BugReportBundle, CaptureMode } from './types';

export interface StoredAttachmentRecord {
  readonly id: string;
  readonly kind: 'screenshot' | 'video';
  readonly mode: CaptureMode;
  readonly mimeType: string;
  readonly filename: string;
  readonly blob: Blob;
  readonly width?: number;
  readonly height?: number;
  readonly durationMs?: number;
  readonly createdAt: string;
}

export interface StoredReportRecord {
  readonly id: string;
  readonly title: string;
  readonly note: string;
  readonly createdAt: string;
  readonly url: string;
  readonly metrics: Readonly<Record<string, unknown>>;
  readonly attachments: readonly StoredAttachmentRecord[];
  readonly savedDiskDir?: string;
  readonly conversationId?: string | null;
}

const DB_NAME = 'cairn-diagnostics-v1';
const STORE_NAME = 'reports';
const memoryFallback = new Map<string, StoredReportRecord>();

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveStoredReport(record: StoredReportRecord): Promise<void> {
  const db = await openDb();
  if (!db) {
    memoryFallback.set(record.id, record);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error('Failed to write diagnostics report to IndexedDB.'));
    };
  });
}

export async function listStoredReports(limit: number = 50): Promise<StoredReportRecord[]> {
  const db = await openDb();
  if (!db) {
    return [...memoryFallback.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      db.close();
      const rows = (Array.isArray(req.result) ? req.result : []) as StoredReportRecord[];
      rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      resolve(rows.slice(0, limit));
    };
    req.onerror = () => {
      db.close();
      resolve([]);
    };
  });
}

export async function deleteStoredReport(id: string): Promise<void> {
  const db = await openDb();
  if (!db) {
    memoryFallback.delete(id);
    return;
  }
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      resolve();
    };
  });
}

function fmtNum(value: unknown, digits: number = 2): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
}

export function formatReportMarkdown(bundle: BugReportBundle): string {
  const perf = (bundle.metrics.perf ?? {}) as Record<string, unknown>;
  const scene = (bundle.metrics.scene ?? {}) as Record<string, unknown>;
  const memory = (bundle.metrics.memory ?? {}) as Record<string, unknown>;

  const lines = [
    `# Cairn Diagnostics Report: ${bundle.title || 'Untitled Report'}`,
    '',
    `- **Captured:** ${bundle.createdAt}`,
    `- **URL:** ${bundle.url}`,
    `- **Address:** ${String(scene.address ?? 'n/a')}`,
    `- **Scene:** ${String(scene.scene ?? 'n/a')}`,
    `- **Drive / Flight:** ${String(scene.drive ?? 'n/a')}${scene.flight ? ` (${String(scene.flight)})` : ''}`,
    `- **GPU:** ${String(scene.gpu ?? 'n/a')}`,
    '',
    '## Notes',
    bundle.note.trim() || '_No notes provided._',
    '',
    '## Metrics',
    `- **FPS:** ${typeof perf.fps === 'number' ? Math.round(perf.fps) : 'n/a'}`,
    `- **Frame Delta (p50 / p95 / max ms):** ${fmtNum(perf.frameDeltaP50Ms)} / ${fmtNum(perf.frameDeltaP95Ms)} / ${fmtNum(perf.frameDeltaMaxMs)}`,
    `- **CPU Frame EMA (ms):** ${fmtNum(perf.cpuFrameMs)} (galaxy=${fmtNum(perf.writeGalaxyMs)}, v2Bodies=${fmtNum(perf.writeV2BodiesMs)}, pick=${fmtNum(perf.pickMs)}, syncPhenom=${fmtNum(perf.syncPhenomenaMs)})`,
    `- **GPU Pass Timings (HDR / Main / Post / Total ms):** ${fmtNum(perf.gpuHdrPassMs)} / ${fmtNum(perf.gpuMainPassMs)} / ${fmtNum(perf.gpuPostPassMs)} / ${fmtNum(perf.gpuTotalPassMs)}`,
    `- **Draw Calls / Instances:** draws=${String(perf.drawCalls ?? 'n/a')}, galaxy=${String(perf.galaxyInstances ?? 'n/a')}, v2Bodies=${String(perf.v2BodyInstances ?? 'n/a')}, phenomena=${String(perf.phenomenaDrawn ?? 'n/a')}`,
    `- **JS Heap (MB):** ${String(memory.jsHeapUsedMB ?? 'n/a')} / ${String(memory.jsHeapTotalMB ?? 'n/a')}`,
    '',
    `## Attachments (${bundle.attachments.length})`,
    ...bundle.attachments.map(
      (att) =>
        `- ${att.kind} (${att.mode}): ${att.filename} (${Math.round(att.blob.size / 1024)} KB${att.durationMs ? `, ${(att.durationMs / 1000).toFixed(1)}s` : ''})`,
    ),
  ];
  return lines.join('\n');
}
