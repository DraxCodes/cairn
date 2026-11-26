// @ts-nocheck
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAntigravityPrompt,
  listDiskReports,
  saveReportToDisk,
  validateLocalRequest,
} from '../../vite-plugin-diagnostics.mjs';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('vite-plugin-diagnostics', () => {
  it('allows only loopback Host and Origin headers', () => {
    expect(validateLocalRequest({ host: '127.0.0.1:5173' }).ok).toBe(true);
    expect(
      validateLocalRequest({ host: 'localhost:5173', origin: 'http://localhost:5173' }).ok,
    ).toBe(true);
    expect(validateLocalRequest({ host: 'example.com' }).ok).toBe(false);
    expect(
      validateLocalRequest({ host: '127.0.0.1:5173', origin: 'https://evil.example' }).ok,
    ).toBe(false);
  });

  it('archives report json, markdown, and media to disk and updates index.json', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ugb-diag-'));
    tempDirs.push(tmp);

    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const saved = await saveReportToDisk(tmp, {
      title: 'Test GPU frame',
      note: 'Captured during live test',
      url: 'http://127.0.0.1:5173/',
      createdAt: '2026-11-26T03:00:00Z',
      screenshotMode: 'viewport+hud',
      screenshotDataUrl: `data:image/png;base64,${pngBase64}`,
      metrics: {
        perf: { fps: 165, frameDeltaP50Ms: 6.1, frameDeltaP95Ms: 6.2, frameDeltaMaxMs: 6.2 },
        scene: { address: 'v2/0.0.0.0', scene: 'barred-spiral galaxy', gpu: 'amd rdna-3' },
      },
    });

    expect(saved.ok).toBe(true);
    expect(saved.files.screenshot).toBeTruthy();

    const md = await fs.readFile(saved.files.markdown, 'utf8');
    expect(md).toContain('Test GPU frame');
    expect(md).toContain('Captured during live test');

    const shotBytes = await fs.readFile(saved.files.screenshot!);
    expect(shotBytes.length).toBeGreaterThan(20);

    const index = await listDiskReports(tmp);
    expect(index).toHaveLength(1);
    expect(index[0]?.title).toBe('Test GPU frame');
    expect(index[0]?.hasScreenshot).toBe(true);

    const prompt = buildAntigravityPrompt(
      { title: 'Test GPU frame', note: 'hi', metrics: {} },
      saved.dirPath,
      saved.files,
    );
    expect(prompt).toContain(saved.files.markdown);
  });
});
