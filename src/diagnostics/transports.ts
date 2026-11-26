/**
 * Pluggable export transports for `BugReportBundle`:
 * - `createGeminiSessionTransport` (dev-only Antigravity active session bridge)
 * - `createDevDiskTransport` (dev-only `.diagnostics/reports/` disk archive + clipboard prompt)
 * - `createLocalDownloadTransport` (browser JSON + media download, works everywhere)
 * - `createCopyMarkdownTransport` (clipboard markdown summary, works everywhere)
 */

import { blobToDataUrl } from './capture';
import { formatReportMarkdown } from './store';
import type { BugReportBundle, DevBridgeStatus, ExportResult, ExportTransport } from './types';

export async function probeDevBridge(): Promise<DevBridgeStatus> {
  if (!import.meta.env.DEV) {
    return { devBridge: false, antigravitySession: false };
  }
  try {
    const res = await fetch('/api/diagnostics/status', { cache: 'no-store' });
    if (!res.ok) return { devBridge: false, antigravitySession: false };
    const data = (await res.json()) as Partial<DevBridgeStatus>;
    return {
      devBridge: Boolean(data.devBridge),
      reportsDir: data.reportsDir,
      antigravitySession: Boolean(data.antigravitySession),
    };
  } catch {
    return { devBridge: false, antigravitySession: false };
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback ignored; caller reports result cleanly.
  }
  return false;
}

async function serializeBundlePayload(bundle: BugReportBundle): Promise<Record<string, unknown>> {
  const firstShot = bundle.attachments.find((a) => a.kind === 'screenshot');
  const firstVideo = bundle.attachments.find((a) => a.kind === 'video');
  const screenshotDataUrl = firstShot ? await blobToDataUrl(firstShot.blob) : undefined;
  const videoDataUrl = firstVideo ? await blobToDataUrl(firstVideo.blob) : undefined;

  return {
    id: bundle.id,
    title: bundle.title,
    note: bundle.note,
    createdAt: bundle.createdAt,
    url: bundle.url,
    metrics: bundle.metrics,
    screenshotMode: firstShot?.mode ?? firstVideo?.mode ?? null,
    screenshotDataUrl,
    videoDataUrl,
  };
}

export function createGeminiSessionTransport(status: DevBridgeStatus): ExportTransport {
  return {
    id: 'gemini-session',
    label: status.antigravitySession ? 'Send to Gemini Session' : 'Save & Copy Gemini Prompt',
    description: status.antigravitySession
      ? 'Archives evidence to .diagnostics/reports/ and opens an Antigravity Gemini session using your active session.'
      : 'Archives evidence to .diagnostics/reports/ and copies a ready-to-paste prompt for your active Antigravity chat.',
    isAvailable: () => Boolean(import.meta.env.DEV && status.devBridge),
    async send(bundle): Promise<ExportResult> {
      const payload = await serializeBundlePayload(bundle);
      const res = await fetch('/api/diagnostics/send-to-gemini', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        geminiSent?: boolean;
        conversationId?: string | null;
        reason?: string;
        agentPrompt?: string;
        saved?: { id?: string; dirPath?: string; agentPrompt?: string };
      };
      if (!res.ok || !data.ok) {
        return { ok: false, message: data.error ?? `HTTP ${res.status}` };
      }

      const prompt = data.agentPrompt ?? data.saved?.agentPrompt ?? formatReportMarkdown(bundle);
      const copied = await copyText(prompt);
      const savedDir = data.saved?.dirPath;

      if (data.geminiSent) {
        return {
          ok: true,
          savedDiskDir: savedDir,
          conversationId: data.conversationId ?? null,
          agentPrompt: prompt,
          message: `Sent to Gemini session${data.conversationId ? ` (${data.conversationId.slice(0, 8)}…)` : ''} & archived to ${savedDir ?? '.diagnostics/reports/'}${copied ? ' · prompt copied' : ''}.`,
        };
      }

      return {
        ok: true,
        savedDiskDir: savedDir,
        conversationId: null,
        agentPrompt: prompt,
        message: `${data.reason ?? 'Saved to disk.'} Archived at ${savedDir ?? '.diagnostics/reports/'}${copied ? ' · prompt copied to clipboard' : ''}.`,
      };
    },
  };
}

export function createDevDiskTransport(status: DevBridgeStatus): ExportTransport {
  return {
    id: 'dev-disk',
    label: 'Save to Disk & Copy Prompt',
    description: 'Writes report.json, report.md, screenshot.png, and recording.webm into .diagnostics/reports/ and copies the agent prompt.',
    isAvailable: () => Boolean(import.meta.env.DEV && status.devBridge),
    async send(bundle): Promise<ExportResult> {
      const payload = await serializeBundlePayload(bundle);
      const res = await fetch('/api/diagnostics/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        dirPath?: string;
        agentPrompt?: string;
      };
      if (!res.ok || !data.ok) {
        return { ok: false, message: data.error ?? `HTTP ${res.status}` };
      }
      const prompt = data.agentPrompt ?? formatReportMarkdown(bundle);
      const copied = await copyText(prompt);
      return {
        ok: true,
        savedDiskDir: data.dirPath,
        agentPrompt: prompt,
        message: `Saved to ${data.dirPath ?? '.diagnostics/reports/'}${copied ? ' · prompt copied to clipboard' : ''}.`,
      };
    },
  };
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createLocalDownloadTransport(): ExportTransport {
  return {
    id: 'local-download',
    label: 'Download Bundle',
    description: 'Downloads a comprehensive JSON bundle (metrics, state, notes) plus captured PNG/WebM attachments.',
    isAvailable: () => true,
    async send(bundle): Promise<ExportResult> {
      const attachmentsMeta = await Promise.all(
        bundle.attachments.map(async (att) => ({
          id: att.id,
          kind: att.kind,
          mode: att.mode,
          mimeType: att.mimeType,
          filename: att.filename,
          sizeBytes: att.blob.size,
          width: att.width,
          height: att.height,
          durationMs: att.durationMs,
          createdAt: att.createdAt,
          dataUrl: await blobToDataUrl(att.blob),
        })),
      );
      const jsonDoc = {
        id: bundle.id,
        title: bundle.title,
        note: bundle.note,
        createdAt: bundle.createdAt,
        url: bundle.url,
        metrics: bundle.metrics,
        markdownSummary: formatReportMarkdown(bundle),
        attachments: attachmentsMeta,
      };
      const jsonBlob = new Blob([JSON.stringify(jsonDoc, null, 2)], { type: 'application/json' });
      triggerDownload(jsonBlob, `cairn-report-${bundle.id}.json`);
      for (const att of bundle.attachments) {
        triggerDownload(att.blob, att.filename);
      }
      return {
        ok: true,
        message: `Downloaded cairn-report-${bundle.id}.json${bundle.attachments.length > 0 ? ` + ${bundle.attachments.length} attachment(s)` : ''}.`,
      };
    },
  };
}

export function createCopyMarkdownTransport(): ExportTransport {
  return {
    id: 'copy-markdown',
    label: 'Copy Summary',
    description: 'Copies a structured Markdown diagnostics & bug report summary to the clipboard.',
    isAvailable: () => true,
    async send(bundle): Promise<ExportResult> {
      const md = formatReportMarkdown(bundle);
      const copied = await copyText(md);
      return copied
        ? { ok: true, agentPrompt: md, message: 'Copied Markdown diagnostics summary to clipboard.' }
        : { ok: false, message: 'Clipboard access unavailable in this browser context.' };
    },
  };
}
