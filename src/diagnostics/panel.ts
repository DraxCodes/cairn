/**
 * Collapsible, registry-driven diagnostics & bug-report drawer.
 *
 * When collapsed, displays only a compact dark-glass toggle pill (`#diag-toggle`) with zero
 * background polling timers. Expanding mounts/updates all registered `PanelSection` cards.
 */

import { captureScreenshot, startVideoRecording, type VideoRecorderSession } from './capture';
import {
  deleteStoredReport,
  formatReportMarkdown,
  listStoredReports,
  saveStoredReport,
  type StoredReportRecord,
} from './store';
import type {
  BugReportBundle,
  CaptureAttachment,
  CaptureMode,
  DevBridgeStatus,
  DiagnosticsContext,
  DiagnosticsRegistry,
  PanelSection,
  PanelSectionApi,
  PanelSectionHandle,
} from './types';

export interface DiagnosticsPanelHandle {
  setContext(next: DiagnosticsContext): void;
  setFpsBadge(fps: number): void;
  isOpen(): boolean;
  setOpen(open: boolean): void;
  dispose(): void;
}

function fmtMs(v: unknown, digits = 2): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(digits)} ms` : '—';
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createPerfSection(): PanelSection {
  return {
    id: 'perf-section',
    title: 'Performance Telemetry',
    order: 10,
    defaultOpen: true,
    mount(container, api) {
      const grid = el('dl', 'diag__kv');
      const addRow = (label: string) => {
        const row = el('div', 'diag__kv-row');
        const dt = el('dt', '', label);
        const dd = el('dd', '', '—');
        row.append(dt, dd);
        grid.append(row);
        return dd;
      };

      const fpsVal = addRow('FPS');
      const deltaVal = addRow('Frame P50/P95/Max');
      const gpuVal = addRow('GPU HDR/Main/Post/Tot');
      const cpuVal = addRow('CPU Frame EMA');
      const stagesVal = addRow('CPU Stages');
      const cacheVal = addRow('Repacks / Sky / Pick');
      const drawVal = addRow('Draws / Instances');
      const memVal = addRow('JS Heap / Viewport');

      const actions = el('div', 'diag__row-actions');
      const resetBtn = el('button', 'diag__btn', 'Reset Metrics');
      resetBtn.type = 'button';
      resetBtn.id = 'diag-reset-perf';
      resetBtn.addEventListener('click', () => {
        api.context.resetPerf();
        api.notify('Perf metrics reset.');
      });
      actions.append(resetBtn);
      container.append(grid, actions);

      return {
        update(collected) {
          const p = (collected.perf ?? {}) as Record<string, unknown>;
          if (!p.ready) {
            fpsVal.textContent = 'waiting…';
            return;
          }
          fpsVal.textContent = `${Math.round(Number(p.fps ?? 0))} (${String(p.tier ?? 'rich')})`;
          deltaVal.textContent = `${fmtMs(p.frameDeltaP50Ms, 1)} / ${fmtMs(p.frameDeltaP95Ms, 1)} / ${fmtMs(p.frameDeltaMaxMs, 1)}`;
          gpuVal.textContent = p.gpuTimestampSupported
            ? `${fmtMs(p.gpuHdrPassMs)} / ${fmtMs(p.gpuMainPassMs)} / ${fmtMs(p.gpuPostPassMs)} / ${fmtMs(p.gpuTotalPassMs)}`
            : 'timestamps unsupported';
          cpuVal.textContent = fmtMs(p.cpuFrameMs);
          stagesVal.textContent = `gal ${fmtMs(p.writeGalaxyMs)} · v2 ${fmtMs(p.writeV2BodiesMs)} · pick ${fmtMs(p.pickMs)}`;
          cacheVal.textContent = `${String(p.galaxyRepacks ?? 0)} / ${String(p.v2SkyQueries ?? 0)} / ${String(p.pickCount ?? 0)} (max ${fmtMs(p.pickMaxMs, 1)})`;
          drawVal.textContent = `${String(p.drawCalls ?? 0)} draws · ${String(p.galaxyInstances ?? 0)}★ + ${String(p.v2BodyInstances ?? 0)} bodies + ${String(p.phenomenaDrawn ?? 0)} phenom`;
          const m = (collected.memory ?? {}) as Record<string, unknown>;
          const heapText =
            typeof m.jsHeapUsedMB === 'number' ? `${m.jsHeapUsedMB} / ${String(m.jsHeapTotalMB)} MB` : 'n/a';
          memVal.textContent = `${heapText} · ${String(p.viewportWidth ?? 0)}×${String(p.viewportHeight ?? 0)} @${String(p.dpr ?? 1)}x`;
        },
      };
    },
  };
}

function createSceneSection(): PanelSection {
  return {
    id: 'scene-section',
    title: 'Scene & Camera State',
    order: 20,
    defaultOpen: false,
    mount(container) {
      const grid = el('dl', 'diag__kv');
      const addRow = (label: string) => {
        const row = el('div', 'diag__kv-row');
        const dt = el('dt', '', label);
        const dd = el('dd', '', '—');
        row.append(dt, dd);
        grid.append(row);
        return dd;
      };

      const addrVal = addRow('Address');
      const sceneVal = addRow('Scene');
      const driveVal = addRow('Drive / Flight');
      const camVal = addRow('Camera');
      const gpuVal = addRow('GPU / Pipeline');

      container.append(grid);
      return {
        update(collected) {
          const s = (collected.scene ?? {}) as Record<string, unknown>;
          addrVal.textContent = `${String(s.address ?? '—')} (seed: ${String(s.seed ?? '—')})`;
          sceneVal.textContent = String(s.scene ?? '—');
          driveVal.textContent = `${String(s.drive ?? '—')}${s.flight ? ` · ${String(s.flight)}` : ''}`;
          const cam = (s.camera ?? {}) as {
            x?: number;
            y?: number;
            z?: number;
            yaw?: number;
            pitch?: number;
          };
          if (typeof cam.x === 'number') {
            camVal.textContent = `(${cam.x.toExponential(2)}, ${cam.y?.toExponential(2)}, ${cam.z?.toExponential(2)}) y=${cam.yaw?.toFixed(2)} p=${cam.pitch?.toFixed(2)}`;
          }
          gpuVal.textContent = `${String(s.gpu ?? '—')} · gen ${String(s.pipelineGeneration ?? 0)}`;
        },
      };
    },
  };
}

function createCaptureSection(): PanelSection {
  return {
    id: 'capture-section',
    title: 'Capture Media',
    order: 30,
    defaultOpen: true,
    mount(container, api) {
      const modeRow = el('div', 'diag__mode-row');
      const modeLabel = el('span', 'diag__mode-label', 'Overlay:');
      const modeViewportBtn = el('button', 'diag__pill diag__pill--active', 'Viewport 3D');
      modeViewportBtn.type = 'button';
      const modeHudBtn = el('button', 'diag__pill', 'Viewport + HUD');
      modeHudBtn.type = 'button';

      const syncModeButtons = (): void => {
        const mode = api.getCaptureMode();
        modeViewportBtn.classList.toggle('diag__pill--active', mode === 'viewport');
        modeHudBtn.classList.toggle('diag__pill--active', mode === 'viewport+hud');
      };
      modeViewportBtn.addEventListener('click', () => {
        api.setCaptureMode('viewport');
        syncModeButtons();
      });
      modeHudBtn.addEventListener('click', () => {
        api.setCaptureMode('viewport+hud');
        syncModeButtons();
      });
      modeRow.append(modeLabel, modeViewportBtn, modeHudBtn);

      const controls = el('div', 'diag__row-actions');
      const shotBtn = el('button', 'diag__btn diag__btn--accent', 'Capture Screenshot');
      shotBtn.type = 'button';
      shotBtn.id = 'diag-capture-shot';

      const videoBtn = el('button', 'diag__btn', 'Record Video (15s)');
      videoBtn.type = 'button';
      videoBtn.id = 'diag-capture-video';
      controls.append(shotBtn, videoBtn);

      const attachmentsList = el('div', 'diag__attachments');
      attachmentsList.id = 'diag-attachments';

      let activeRecorder: VideoRecorderSession | null = null;

      const renderAttachments = (): void => {
        attachmentsList.textContent = '';
        const items = api.getAttachments();
        if (items.length === 0) {
          attachmentsList.append(el('p', 'diag__muted', 'No captured media attached yet.'));
          return;
        }
        for (const item of items) {
          const card = el('div', 'diag__att');
          if (item.kind === 'screenshot') {
            const img = document.createElement('img');
            img.src = item.previewUrl;
            img.alt = item.filename;
            img.className = 'diag__att-thumb';
            card.append(img);
          } else {
            const vid = document.createElement('video');
            vid.src = item.previewUrl;
            vid.controls = true;
            vid.muted = true;
            vid.playsInline = true;
            vid.className = 'diag__att-thumb';
            card.append(vid);
          }
          const meta = el('div', 'diag__att-meta');
          const name = el('span', 'diag__att-name', `${item.kind.toUpperCase()} · ${item.mode}`);
          const detail = el(
            'span',
            'diag__att-detail',
            `${Math.max(1, Math.round(item.blob.size / 1024))} KB${item.durationMs ? ` · ${(item.durationMs / 1000).toFixed(1)}s` : ''}`,
          );
          const removeBtn = el('button', 'diag__btn diag__btn--danger', 'Remove');
          removeBtn.type = 'button';
          removeBtn.addEventListener('click', () => {
            api.removeAttachment(item.id);
            renderAttachments();
          });
          meta.append(name, detail, removeBtn);
          card.append(meta);
          attachmentsList.append(card);
        }
      };

      shotBtn.addEventListener('click', () => {
        shotBtn.disabled = true;
        shotBtn.textContent = 'Capturing…';
        void captureScreenshot(api.context, api.getCaptureMode())
          .then((att) => {
            api.addAttachment(att);
            renderAttachments();
            api.notify(`Captured ${att.filename} (${att.width}×${att.height}).`);
          })
          .catch((err) => {
            api.notify(err instanceof Error ? err.message : String(err), true);
          })
          .finally(() => {
            shotBtn.disabled = false;
            shotBtn.textContent = 'Capture Screenshot';
          });
      });

      videoBtn.addEventListener('click', () => {
        if (activeRecorder) {
          videoBtn.disabled = true;
          videoBtn.textContent = 'Finalizing…';
          const session = activeRecorder;
          activeRecorder = null;
          void session
            .stop()
            .then((att) => {
              api.addAttachment(att);
              renderAttachments();
              api.notify(`Recorded ${att.filename} (${((att.durationMs ?? 0) / 1000).toFixed(1)}s).`);
            })
            .catch((err) => {
              api.notify(err instanceof Error ? err.message : String(err), true);
            })
            .finally(() => {
              videoBtn.disabled = false;
              videoBtn.textContent = 'Record Video (15s)';
              videoBtn.classList.remove('diag__btn--recording');
            });
          return;
        }

        videoBtn.disabled = true;
        videoBtn.textContent = 'Starting…';
        void startVideoRecording(api.context, api.getCaptureMode(), {
          maxDurationMs: 15_000,
          onProgress(elapsedMs) {
            if (activeRecorder) {
              const sec = (elapsedMs / 1000).toFixed(1);
              videoBtn.textContent = `Stop (${sec}s / 15s)`;
            }
          },
          onAutoStop(att) {
            activeRecorder = null;
            videoBtn.disabled = false;
            videoBtn.textContent = 'Record Video (15s)';
            videoBtn.classList.remove('diag__btn--recording');
            api.addAttachment(att);
            renderAttachments();
            api.notify(`Recorded ${att.filename} (auto-stopped at 15s).`);
          },
          onError(err) {
            activeRecorder = null;
            videoBtn.disabled = false;
            videoBtn.textContent = 'Record Video (15s)';
            videoBtn.classList.remove('diag__btn--recording');
            api.notify(err.message, true);
          },
        })
          .then((session) => {
            activeRecorder = session;
            videoBtn.disabled = false;
            videoBtn.classList.add('diag__btn--recording');
            videoBtn.textContent = 'Stop (0.0s / 15s)';
          })
          .catch((err) => {
            videoBtn.disabled = false;
            videoBtn.textContent = 'Record Video (15s)';
            api.notify(err instanceof Error ? err.message : String(err), true);
          });
      });

      renderAttachments();
      container.append(modeRow, controls, attachmentsList);

      return {
        update() {
          // Attachment cards only re-render on user capture/remove actions.
        },
        dispose() {
          if (activeRecorder) {
            void activeRecorder.stop().catch(() => null);
            activeRecorder = null;
          }
        },
      };
    },
  };
}

function makeReportId(): string {
  try {
    return crypto.randomUUID().slice(0, 8);
  } catch {
    return Date.now().toString(36);
  }
}

function createReportSection(): PanelSection {
  return {
    id: 'report-section',
    title: 'Bug Report & Export',
    order: 40,
    defaultOpen: true,
    mount(container, api) {
      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.id = 'diag-title';
      titleInput.className = 'diag__input';
      titleInput.placeholder = 'Short title (e.g. Nebula seam jitter during slipstream)';

      const notesArea = document.createElement('textarea');
      notesArea.id = 'diag-notes';
      notesArea.className = 'diag__textarea';
      notesArea.rows = 3;
      notesArea.placeholder = 'Describe what happened, expected behavior, or repro steps…';

      const actions = el('div', 'diag__export-actions');
      const transports = api.registry.listTransports().filter((t) => t.isAvailable());

      for (const transport of transports) {
        const btn = el('button', 'diag__btn', transport.label);
        btn.type = 'button';
        btn.title = transport.description;
        btn.dataset.transport = transport.id;
        if (transport.id === 'gemini-session' || transport.id === 'local-download') {
          btn.classList.add('diag__btn--accent');
        }
        btn.addEventListener('click', () => {
          btn.disabled = true;
          const prevText = btn.textContent;
          btn.textContent = 'Sending…';
          const collected = api.registry.collectAll(api.context);
          const attachments = [...api.getAttachments()];
          const scene = api.context.getSceneState();
          const bundle: BugReportBundle = {
            id: makeReportId(),
            title: titleInput.value.trim() || `${scene.address} diagnostics`,
            note: notesArea.value,
            createdAt: new Date().toISOString(),
            url: api.context.getUrl(),
            metrics: collected,
            attachments,
          };

          void transport
            .send(bundle)
            .then(async (result) => {
              if (!result.ok) {
                api.notify(result.message, true);
                return;
              }
              await saveStoredReport({
                id: bundle.id,
                title: bundle.title,
                note: bundle.note,
                createdAt: bundle.createdAt,
                url: bundle.url,
                metrics: bundle.metrics,
                attachments: bundle.attachments.map((att) => ({
                  id: att.id,
                  kind: att.kind,
                  mode: att.mode,
                  mimeType: att.mimeType,
                  filename: att.filename,
                  blob: att.blob,
                  width: att.width,
                  height: att.height,
                  durationMs: att.durationMs,
                  createdAt: att.createdAt,
                })),
                savedDiskDir: result.savedDiskDir,
                conversationId: result.conversationId,
              });
              await api.refreshHistory();
              api.notify(result.message);
            })
            .catch((err) => {
              api.notify(err instanceof Error ? err.message : String(err), true);
            })
            .finally(() => {
              btn.disabled = false;
              btn.textContent = prevText;
            });
        });
        actions.append(btn);
      }

      container.append(titleInput, notesArea, actions);
      return {
        update() {
          // Inputs are user-controlled.
        },
      };
    },
  };
}

function createHistorySection(
  devBridge: DevBridgeStatus,
  registerRefresh: (fn: () => Promise<void>) => void,
): PanelSection {
  return {
    id: 'history-section',
    title: 'Report History',
    order: 50,
    defaultOpen: false,
    mount(container, api) {
      const listEl = el('div', 'diag__history');
      listEl.id = 'diag-history-list';
      container.append(listEl);

      const render = async (): Promise<void> => {
        const localRows = await listStoredReports(25);
        let diskRows: Array<{
          id: string;
          title: string;
          createdAt: string;
          address: string;
          fps: number | null;
          hasScreenshot: boolean;
          hasVideo: boolean;
          dirPath: string;
          agentPrompt: string;
        }> = [];
        if (import.meta.env.DEV && devBridge.devBridge) {
          try {
            const res = await fetch('/api/diagnostics/reports', { cache: 'no-store' });
            if (res.ok) {
              const json = (await res.json()) as { reports?: typeof diskRows };
              if (Array.isArray(json.reports)) diskRows = json.reports;
            }
          } catch {
            // Ignore offline dev fetch failure.
          }
        }

        const localByDir = new Set(
          localRows.map((r) => r.savedDiskDir).filter((d): d is string => Boolean(d)),
        );
        const merged: Array<{
          key: string;
          local?: StoredReportRecord;
          disk?: (typeof diskRows)[number];
        }> = localRows.map((local) => ({ key: `idb:${local.id}`, local }));

        for (const disk of diskRows) {
          if (!localByDir.has(disk.dirPath)) {
            merged.push({ key: `disk:${disk.id}`, disk });
          }
        }

        listEl.textContent = '';
        if (merged.length === 0) {
          listEl.append(el('p', 'diag__muted', 'No saved bug reports yet.'));
          return;
        }

        for (const entry of merged.slice(0, 20)) {
          const row = el('div', 'diag__history-row');
          const title = entry.local?.title ?? entry.disk?.title ?? 'Report';
          const created = (entry.local?.createdAt ?? entry.disk?.createdAt ?? '').slice(0, 19).replace('T', ' ');
          const scene = (entry.local?.metrics.scene ?? {}) as Record<string, unknown>;
          const addr = String(scene.address ?? entry.disk?.address ?? '');
          const shots = entry.local
            ? entry.local.attachments.filter((a) => a.kind === 'screenshot').length
            : entry.disk?.hasScreenshot
              ? 1
              : 0;
          const vids = entry.local
            ? entry.local.attachments.filter((a) => a.kind === 'video').length
            : entry.disk?.hasVideo
              ? 1
              : 0;

          const head = el('div', 'diag__history-head');
          head.append(
            el('span', 'diag__history-title', title),
            el('span', 'diag__history-meta', `${created}${addr ? ` · ${addr}` : ''} · ${shots} PNG · ${vids} WebM`),
          );
          const btns = el('div', 'diag__row-actions');

          const copyBtn = el('button', 'diag__btn', 'Copy Summary');
          copyBtn.type = 'button';
          copyBtn.addEventListener('click', () => {
            const text = entry.disk?.agentPrompt
              ? entry.disk.agentPrompt
              : entry.local
                ? formatReportMarkdown({
                    id: entry.local.id,
                    title: entry.local.title,
                    note: entry.local.note,
                    createdAt: entry.local.createdAt,
                    url: entry.local.url,
                    metrics: entry.local.metrics,
                    attachments: entry.local.attachments.map((a) => ({
                      ...a,
                      previewUrl: '',
                    })),
                  })
                : '';
            void navigator.clipboard?.writeText(text).then(
              () => api.notify('Copied report summary to clipboard.'),
              () => api.notify('Clipboard unavailable.', true),
            );
          });
          btns.append(copyBtn);

          if (entry.local) {
            const localRec = entry.local;
            const delBtn = el('button', 'diag__btn diag__btn--danger', 'Delete');
            delBtn.type = 'button';
            delBtn.addEventListener('click', () => {
              void deleteStoredReport(localRec.id).then(() => render());
            });
            btns.append(delBtn);
          }

          row.append(head, btns);
          listEl.append(row);
        }
      };

      registerRefresh(render);
      void render();

      return {
        update() {
          // Refreshed explicitly on save/delete/open.
        },
      };
    },
  };
}

export function mountDiagnosticsPanel(
  root: HTMLElement,
  registry: DiagnosticsRegistry,
  initialContext: DiagnosticsContext,
  devBridge: DevBridgeStatus,
): DiagnosticsPanelHandle {
  let context = initialContext;
  let open = false;
  let pollTimer = 0;
  let captureMode: CaptureMode = 'viewport';
  const attachments: CaptureAttachment[] = [];
  const mountedHandles: PanelSectionHandle[] = [];
  let refreshHistoryFn: () => Promise<void> = async () => {};

  // Register default UI sections if caller hasn't already overridden them.
  const existingIds = new Set(registry.listSections().map((s) => s.id));
  if (!existingIds.has('perf-section')) registry.registerSection(createPerfSection());
  if (!existingIds.has('scene-section')) registry.registerSection(createSceneSection());
  if (!existingIds.has('capture-section')) registry.registerSection(createCaptureSection());
  if (!existingIds.has('report-section')) registry.registerSection(createReportSection());
  if (!existingIds.has('history-section')) {
    registry.registerSection(
      createHistorySection(devBridge, (fn) => {
        refreshHistoryFn = fn;
      }),
    );
  }

  root.textContent = '';

  const toggleBtn = el('button', 'diag__toggle');
  toggleBtn.type = 'button';
  toggleBtn.id = 'diag-toggle';
  toggleBtn.setAttribute('aria-expanded', 'false');
  const toggleLabel = el('span', '', 'Diagnostics');
  const fpsBadge = el('span', 'diag__fps-badge', '— fps');
  toggleBtn.append(toggleLabel, fpsBadge);

  const panel = el('section', 'diag__panel');
  panel.id = 'diag-panel';
  panel.hidden = true;

  const header = el('header', 'diag__header');
  const brand = el('span', 'diag__title', 'Diagnostics & Bug Reports');
  const closeBtn = el('button', 'diag__close', '×');
  closeBtn.type = 'button';
  closeBtn.id = 'diag-close';
  closeBtn.title = 'Collapse diagnostics panel';
  header.append(brand, closeBtn);

  const statusBanner = el('p', 'diag__status-msg');
  statusBanner.id = 'diag-status-msg';
  statusBanner.hidden = true;

  const body = el('div', 'diag__body');
  panel.append(header, statusBanner, body);
  root.append(toggleBtn, panel);

  let statusTimeout = 0;
  const notify = (message: string, isError = false): void => {
    statusBanner.textContent = message;
    statusBanner.classList.toggle('diag__status-msg--error', isError);
    statusBanner.hidden = false;
    window.clearTimeout(statusTimeout);
    statusTimeout = window.setTimeout(() => {
      statusBanner.hidden = true;
    }, 6000);
  };

  const api: PanelSectionApi = {
    get context() {
      return context;
    },
    registry,
    getAttachments: () => attachments,
    addAttachment(att) {
      attachments.push(att);
    },
    removeAttachment(id) {
      const idx = attachments.findIndex((a) => a.id === id);
      if (idx >= 0) {
        const [removed] = attachments.splice(idx, 1);
        if (removed) URL.revokeObjectURL(removed.previewUrl);
      }
    },
    getCaptureMode: () => captureMode,
    setCaptureMode(next) {
      captureMode = next;
    },
    refreshHistory: () => refreshHistoryFn(),
    notify,
  };

  for (const section of registry.listSections()) {
    const details = document.createElement('details');
    details.className = 'diag__section';
    details.open = Boolean(section.defaultOpen);
    details.dataset.section = section.id;

    const summary = document.createElement('summary');
    summary.className = 'diag__section-title';
    summary.textContent = section.title;

    const sectionBody = el('div', 'diag__section-body');
    details.append(summary, sectionBody);
    body.append(details);

    mountedHandles.push(section.mount(sectionBody, api));
  }

  const tick = (): void => {
    if (!open) return;
    const collected = registry.collectAll(context);
    for (const handle of mountedHandles) {
      handle.update(collected);
    }
  };

  const setOpen = (next: boolean): void => {
    open = next;
    panel.hidden = !open;
    toggleBtn.hidden = open;
    toggleBtn.setAttribute('aria-expanded', String(open));
    window.clearInterval(pollTimer);
    pollTimer = 0;
    if (open) {
      tick();
      void refreshHistoryFn();
      pollTimer = window.setInterval(tick, 250);
    }
  };

  toggleBtn.addEventListener('click', () => setOpen(true));
  closeBtn.addEventListener('click', () => setOpen(false));

  return {
    setContext(next) {
      context = next;
      if (open) tick();
    },
    setFpsBadge(fps) {
      if (Number.isFinite(fps) && fps > 0) {
        fpsBadge.textContent = `${Math.round(fps)} fps`;
      }
    },
    isOpen: () => open,
    setOpen,
    dispose() {
      window.clearInterval(pollTimer);
      window.clearTimeout(statusTimeout);
      for (const handle of mountedHandles) {
        handle.dispose?.();
      }
      for (const att of attachments) {
        URL.revokeObjectURL(att.previewUrl);
      }
      attachments.length = 0;
      root.textContent = '';
    },
  };
}
