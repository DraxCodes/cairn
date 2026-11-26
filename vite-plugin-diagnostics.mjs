import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_INDEX_ENTRIES = 100;

function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host.trim());
}

function isLoopbackOrigin(origin) {
  if (typeof origin !== 'string') return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin.trim());
}

export function validateLocalRequest(headers) {
  if (!isLoopbackHost(headers?.host)) {
    return { ok: false, reason: 'non-local Host header rejected' };
  }
  if (headers?.origin !== undefined && !isLoopbackOrigin(headers.origin)) {
    return { ok: false, reason: 'non-local Origin header rejected' };
  }
  return { ok: true };
}

function makeFolderId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    '-',
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join('');
  const suffix = crypto.randomBytes(4).toString('hex');
  return `${stamp}-${suffix}`;
}

function decodeBase64DataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:[^;,]+(?:;[^;,]+)*;base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match || !match[1]) return null;
  return Buffer.from(match[1], 'base64');
}

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

export function buildReportMarkdown(payload, dirPath, files) {
  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'Untitled Diagnostics Report';
  const createdAt = typeof payload.createdAt === 'string' ? payload.createdAt : new Date().toISOString();
  const url = typeof payload.url === 'string' ? payload.url : '';
  const note = typeof payload.note === 'string' ? payload.note.trim() : '';
  const metrics = payload.metrics && typeof payload.metrics === 'object' ? payload.metrics : {};
  const perf = metrics.perf && typeof metrics.perf === 'object' ? metrics.perf : {};
  const scene = metrics.scene && typeof metrics.scene === 'object' ? metrics.scene : {};
  const memory = metrics.memory && typeof metrics.memory === 'object' ? metrics.memory : {};

  const lines = [
    `# Cairn Diagnostics Report: ${title}`,
    '',
    `- **Captured:** ${createdAt}`,
    `- **URL:** ${url || 'n/a'}`,
    `- **Address:** ${scene.address ?? 'n/a'}`,
    `- **Scene:** ${scene.scene ?? 'n/a'}`,
    `- **Drive / Flight:** ${scene.drive ?? 'n/a'}${scene.flight ? ` (${scene.flight})` : ''}`,
    `- **GPU:** ${scene.gpu ?? 'n/a'}`,
    `- **Archive Dir:** ${dirPath}`,
    '',
    '## User Notes',
    '',
    note || '_No notes provided._',
    '',
    '## Performance Snapshot',
    '',
    `- **FPS:** ${perf.fps !== undefined ? Math.round(Number(perf.fps)) : 'n/a'}`,
    `- **Frame Delta (p50 / p95 / max ms):** ${fmtMs(perf.frameDeltaP50Ms)} / ${fmtMs(perf.frameDeltaP95Ms)} / ${fmtMs(perf.frameDeltaMaxMs)}`,
    `- **CPU Frame EMA (ms):** ${fmtMs(perf.cpuFrameMs)} (galaxy=${fmtMs(perf.writeGalaxyMs)}, v2Bodies=${fmtMs(perf.writeV2BodiesMs)}, pick=${fmtMs(perf.pickMs)}, syncPhenom=${fmtMs(perf.syncPhenomenaMs)})`,
    `- **GPU Passes (HDR / Main / Total ms):** ${fmtMs(perf.gpuHdrPassMs)} / ${fmtMs(perf.gpuMainPassMs)} / ${fmtMs(perf.gpuTotalPassMs)}`,
    `- **Instances & Draws:** galaxy=${perf.galaxyInstances ?? 'n/a'}, v2Bodies=${perf.v2BodyInstances ?? 'n/a'}, phenomena=${perf.phenomenaDrawn ?? 'n/a'}, drawCalls=${perf.drawCalls ?? 'n/a'}`,
    `- **JS Heap (MB):** ${memory.jsHeapUsedMB ?? perf.jsHeapUsedMB ?? 'n/a'} / ${memory.jsHeapTotalMB ?? perf.jsHeapTotalMB ?? 'n/a'}`,
    '',
    '## Attachments',
    '',
    `- **JSON:** ${files.json}`,
    `- **Markdown:** ${files.markdown}`,
  ];
  if (files.screenshot) lines.push(`- **Screenshot:** ${files.screenshot}`);
  if (files.video) lines.push(`- **Video:** ${files.video}`);
  lines.push('');
  return lines.join('\n');
}

function fmtMs(val) {
  return typeof val === 'number' && Number.isFinite(val) ? val.toFixed(3) : 'n/a';
}

export function buildAntigravityPrompt(payload, dirPath, files) {
  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'Untitled Diagnostics Report';
  const note = typeof payload.note === 'string' && payload.note.trim() ? payload.note.trim() : '(none)';
  const metrics = payload.metrics && typeof payload.metrics === 'object' ? payload.metrics : {};
  const perf = metrics.perf && typeof metrics.perf === 'object' ? metrics.perf : {};
  const scene = metrics.scene && typeof metrics.scene === 'object' ? metrics.scene : {};

  const parts = [
    `Investigate Cairn bug/performance report: "${title}"`,
    `Address: ${scene.address ?? 'unknown'} | Scene: ${scene.scene ?? 'unknown'} | URL: ${payload.url ?? 'n/a'}`,
    `FPS: ${perf.fps !== undefined ? Math.round(Number(perf.fps)) : 'n/a'} | Frame p50/p95/max: ${fmtMs(perf.frameDeltaP50Ms)}/${fmtMs(perf.frameDeltaP95Ms)}/${fmtMs(perf.frameDeltaMaxMs)} ms | GPU Main: ${fmtMs(perf.gpuMainPassMs)} ms | CPU: ${fmtMs(perf.cpuFrameMs)} ms`,
    `User Note: ${note}`,
    `Saved Evidence Directory: ${dirPath}`,
    `- Markdown summary: ${files.markdown}`,
    `- Full JSON snapshot: ${files.json}`,
  ];
  if (files.screenshot) parts.push(`- Screenshot PNG (inspect via read_file): ${files.screenshot}`);
  if (files.video) parts.push(`- Video WebM: ${files.video}`);
  return parts.join('\n');
}

export async function listDiskReports(rootDir) {
  const indexPath = path.join(rootDir, '.diagnostics', 'reports', 'index.json');
  try {
    const raw = await fs.readFile(indexPath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function saveReportToDisk(rootDir, payload) {
  const reportsRoot = path.join(rootDir, '.diagnostics', 'reports');
  const id = makeFolderId();
  const dirPath = path.join(reportsRoot, id);
  await fs.mkdir(dirPath, { recursive: true });

  const jsonPath = path.join(dirPath, 'report.json');
  const mdPath = path.join(dirPath, 'report.md');
  const files = {
    json: jsonPath,
    markdown: mdPath,
    screenshot: null,
    video: null,
  };

  const screenshotBuf = decodeBase64DataUrl(payload.screenshotDataUrl);
  if (screenshotBuf && screenshotBuf.length > 0) {
    const shotPath = path.join(dirPath, 'screenshot.png');
    await fs.writeFile(shotPath, screenshotBuf);
    files.screenshot = shotPath;
  }

  const videoBuf = decodeBase64DataUrl(payload.videoDataUrl);
  if (videoBuf && videoBuf.length > 0) {
    const vidPath = path.join(dirPath, 'recording.webm');
    await fs.writeFile(vidPath, videoBuf);
    files.video = vidPath;
  }

  const sanitizedReport = {
    id,
    title: typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'Untitled Diagnostics Report',
    createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : new Date().toISOString(),
    url: typeof payload.url === 'string' ? payload.url : '',
    note: typeof payload.note === 'string' ? payload.note : '',
    screenshotMode: payload.screenshotMode ?? null,
    metrics: payload.metrics ?? {},
    files,
  };

  const markdown = buildReportMarkdown(sanitizedReport, dirPath, files);
  const agentPrompt = buildAntigravityPrompt(sanitizedReport, dirPath, files);

  await fs.writeFile(jsonPath, JSON.stringify(sanitizedReport, null, 2), 'utf8');
  await fs.writeFile(mdPath, markdown, 'utf8');

  const existing = await listDiskReports(rootDir);
  const metrics = sanitizedReport.metrics;
  const perf = pick(metrics, ['perf']) ?? {};
  const scene = pick(metrics, ['scene']) ?? {};
  const summary = {
    id,
    title: sanitizedReport.title,
    createdAt: sanitizedReport.createdAt,
    address: typeof scene.address === 'string' ? scene.address : '',
    fps: typeof perf.fps === 'number' ? Math.round(perf.fps) : null,
    hasScreenshot: Boolean(files.screenshot),
    hasVideo: Boolean(files.video),
    dirPath,
    files,
    agentPrompt,
  };

  const nextIndex = [summary, ...existing.filter((item) => item && item.id !== id)].slice(0, MAX_INDEX_ENTRIES);
  await fs.writeFile(path.join(reportsRoot, 'index.json'), JSON.stringify(nextIndex, null, 2), 'utf8');

  return {
    ok: true,
    id,
    dirPath,
    files,
    agentPrompt,
    summary,
  };
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request payload exceeds 25 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

export function diagnosticsDevPlugin() {
  return {
    name: 'cairn-diagnostics-dev-bridge',
    apply: 'serve',
    configureServer(server) {
      const rootDir = server.config.root || process.cwd();

      server.middlewares.use('/api/diagnostics', async (req, res, next) => {
        const check = validateLocalRequest(req.headers);
        if (!check.ok) {
          sendJson(res, 403, { ok: false, error: check.reason });
          return;
        }

        const reqPath = (req.url || '/').split('?')[0];

        try {
          if (req.method === 'GET' && reqPath === '/status') {
            const antigravitySession = Boolean(
              process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN,
            );
            sendJson(res, 200, {
              ok: true,
              devBridge: true,
              reportsDir: '.diagnostics/reports',
              antigravitySession,
            });
            return;
          }

          if (req.method === 'GET' && reqPath === '/reports') {
            const reports = await listDiskReports(rootDir);
            sendJson(res, 200, { ok: true, reports });
            return;
          }

          if (req.method === 'POST' && reqPath === '/reports') {
            const body = await readJsonBody(req);
            const saved = await saveReportToDisk(rootDir, body);
            sendJson(res, 200, saved);
            return;
          }

          if (req.method === 'POST' && reqPath === '/send-to-gemini') {
            const body = await readJsonBody(req);
            const saved = await saveReportToDisk(rootDir, body);
            const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
            const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
            const projectId = process.env.ANTIGRAVITY_PROJECT_ID;

            if (!lsAddress || !csrfToken) {
              sendJson(res, 200, {
                ok: true,
                saved,
                geminiSent: false,
                reason: 'Antigravity session bridge environment is not active; report saved to disk.',
                agentPrompt: saved.agentPrompt,
              });
              return;
            }

            const convTitle = `Cairn Bug Report: ${saved.summary.title}`.slice(0, 120);
            const payload = {
              ...(projectId ? { projectId } : {}),
              title: convTitle,
              tags: ['cairn', 'bug-report'],
              prompt: [{ text: saved.agentPrompt }],
            };

            const lsResponse = await fetch(
              `http://${lsAddress}/product.v1.ConversationService/CreateConversation`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Connect-Protocol-Version': '1',
                  'x-antigravity-csrf-token': csrfToken,
                },
                body: JSON.stringify(payload),
              },
            );

            if (!lsResponse.ok) {
              const errText = await lsResponse.text().catch(() => '');
              sendJson(res, 200, {
                ok: true,
                saved,
                geminiSent: false,
                reason: `Antigravity ConversationService returned HTTP ${lsResponse.status}${errText ? `: ${errText.slice(0, 140)}` : ''}`,
                agentPrompt: saved.agentPrompt,
              });
              return;
            }

            const lsJson = await lsResponse.json().catch(() => ({}));
            const conversationId = lsJson?.conversation?.id ?? null;
            sendJson(res, 200, {
              ok: true,
              saved,
              geminiSent: true,
              conversationId,
              agentPrompt: saved.agentPrompt,
            });
            return;
          }

          next();
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    },
  };
}
