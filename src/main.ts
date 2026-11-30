import './styles.css';
import { initDevice, describeAdapter, type GpuContext } from './gpu/device';
import { getOrCreateNebulaVolumeCache } from './gpu/nebula-volume-cache';
import {
  createRenderer,
  type ApproachPhenomenon,
  type FrameSnapshot,
  type RendererHandle,
} from './gpu/renderer';
import { pickGalaxyNode, type PickablePhenomenon } from './render/galaxy-pick';
import { createPerfTracker, type PerfSnapshot, type PerfTracker } from './render/perf-metrics';
import {
  createDefaultDiagnosticsRegistry,
  mountDiagnosticsPanel,
  probeDevBridge,
  type DiagnosticsContext,
  type DiagnosticsPanelHandle,
} from './diagnostics';
import { createPrecisionProbe } from './frame/precision-probe';
import { formatAddress, parseAddress, sameAddress, type Address } from './frame/address';
import { mountHud, showFatal, type CompassEntry, type HudSystemBodyOption, type HudTimeScaleOption } from './ui/hud';
import { attachOrbitControls, orbitDistance, orbitParams, orbitTo } from './input/orbit-controls';
import {
  beltAngularRateRadPerS,
  defaultSystemCamera,
  displayScaleM,
  focusedBodyWorldPositionM,
  minimumFocusDistanceM,
  recommendedFocusDistanceM,
} from './render/system-scene';
import { computeStarRotationRateScale } from './gpu/star-activity';
import { pickSystemBody } from './render/system-pick';
import {
  GALAXY_EXTRA_STAR_HEADROOM,
  GALAXY_MAX_DISTANCE_M,
  galaxyMaxDistanceM,
} from './render/galaxy-scene';
import { galaxyFramingDistanceM, notchFactor, SYSTEM_EXTENT_M } from './render/scale';
import { maskMethodFor, type MaskMethod } from './render/tier-mask';
import { AU_M, describeSystem, type OrbitScaleMode, type StarSystem } from './universe/system';
import { resolveSystem } from './universe/authored';
import { DEFAULT_CATALOG_REGISTRY } from './universe/catalog';
import {
  ACTIVE_WORLD_CACHE,
  getWorldStatusSummary,
  hydrateWorldForGalaxy,
  initWorldStore,
  prefetchWorldDestination,
  searchUniverse,
} from './universe/persistence';
import {
  generateGalaxy,
  type Galaxy,
  type GalaxyStar,
  type GalaxyTier,
} from './universe/galaxy';
import { LY_M, galaxyAddressOf, galaxyFrame } from './universe/disc';
import { fieldLabel } from './universe/galaxy-name';
import { renderPixelRatio } from './lib/device';
import { GALAXY_DEPTH, galaxySizeFraction, hasSystemScene } from './universe/levels';
import { GALAXY_RADIUS_MAX_M } from './render/scale';
import {
  DEFAULT_DRIVE_REGISTRY,
  FLIGHT_SIM_SECONDS_PER_REAL_SECOND,
  V2_HOME_GALAXY_ADDRESS,
  V2_OBJECT_DEPTH,
  V2_SOL_ADDRESS,
  changeFlightDrive,
  classifyIntergalactic,
  classifyNode,
  computeApproachStepAdvanceM,
  galacticAngularVelocity,
  galaxyCentreOffsetV2,
  galaxyDiscBasis,
  galaxyRecipe,
  generateGalaxyV2,
  generateNebulaInterior,
  isSmbhAddress,
  isV2Address,
  mergeGalaxyExternalNodes,
  nebulaRecipe,
  objectPositionV2,
  queryLocalField,
  resolveNebulaPoi,
  rotateGalacticPosition,
  slewAngles,
  startFlight,
  stepFlight,
  stopFlight,
  trackMovingTarget,
  v2KindOf,
  v2NodeName,
  v2NodeOf,
  v2ObjectName,
  v2ObjectOf,
  wrapSpinTimeS,
  type FlightState,
  type GalaxyRecipe,
  type NodeKind,
} from './universe/v2';
import { createFlightFx, type FlightFxHandle } from './render/flight-fx';
import { MPC_M, type RootPosition } from './universe/layout';
import {
  deduplicateStaticNebulae,
  defaultPhenomenonCamera,
  phenomenonMaxVisibleDistM,
  resolveRogueStarSystem,
  resolveV2Phenomenon,
  type V2PhenomenonDescriptor,
} from './render/v2-phenomenon-scene';
import { placement } from './universe/placement';
import { pickV2FieldHit } from './render/v2-field-scene';
import {
  crossGalaxyCameFromOffset,
  galaxyFraming,
  nearestAnchors,
  planZoomOut,
} from './universe/navigation';
import { planTravel, rootPosition, type TravelPlan } from './universe/travel';
import {
  DEFAULT_CAMERA,
  advanceClock,
  cameraSnapshot,
  clockSeconds,
  defaultState,
  historyWrite,
  parseUrlState,
  urlForState,
  type UrlState,
  type Camera,
} from './state/url-state';

interface AppHandle {
  dispose(): void;
}

let app: AppHandle | null = null;
let renderer: RendererHandle | null = null;
let gpu: GpuContext | null = null;
let state: UrlState = defaultState();
let ready = false;
let failure: string | null = null;
/** Set by HMR disposal so an init that was still awaiting cannot start a second app. */
let disposed = false;
/** The live galaxy, so the debug surface can report its centre for capture framing. */
let currentGalaxy: Galaxy | null = null;
/** Bumped by every (re)start; an older init must never install itself over a newer one. */
let bootGeneration = 0;
/** The address of the history entry the page is currently on (see `historyWrite`). */
let currentEntryAddress = '';
/** The HUD's notice sink, set by `init`, so module-level travel can report without the HUD. */
let notice: (text: string) => void = () => {};
/** Clears any active flight progress banner when cancelling flight from module scope. */
let clearFlightHud: () => void = () => {};
/** The compass rows this boot is showing, so the debug surface can report them. */
let currentCompass: readonly CompassEntry[] = [];
/** Staged tier mask handoff from `commitTravel()` into the next `init()` rebuild. */
let pendingMask: {
  method: MaskMethod;
  departureAddress: Address;
  snapshot: FrameSnapshot | null;
} | null = null;
/** Currently selected v2 travel drive id, plus whether the user manually locked a choice. */
let selectedDriveId = 'slipstream';
let driveManualOverride = false;
/** Active continuous flight loop, if any. */
let activeFlight: {
  state: FlightState;
  originRootPos: RootPosition;
  rafId: number;
  lastAt: number;
  elapsedWallS: number;
  startYaw: number;
  startPitch: number;
  targetYaw: number;
  targetPitch: number;
  simScale: number;
} | null = null;
let activeFlightFx: FlightFxHandle | null = null;
let configuredCanvas: {
  context: GPUCanvasContext;
  device: GPUDevice;
  format: GPUTextureFormat;
} | null = null;
/** Cached base v2 galaxy population (before per-scene interior star injection) for instant same-galaxy arrival. */
let cachedBaseGalaxy: { key: string; galaxy: Galaxy } | null = null;
/** Tracks which galaxy + cell was most recently hydrated into `ACTIVE_WORLD_CACHE` & `DEFAULT_CATALOG_REGISTRY`. */
let lastHydratedGalaxyKey: string | null = null;

function preloadDestinationVolume(seed: string, address: Address): void {
  if (!gpu || !isV2Address(address)) return;
  const targetAddr =
    v2KindOf(address) === 'body' ? (v2NodeOf(address) ?? address) : address;
  const desc = resolveV2Phenomenon(seed, targetAddr);
  if (desc?.renderAsset?.kind === 'nebula-volume' && desc.renderAsset.uri) {
    void getOrCreateNebulaVolumeCache(gpu.device).preload(desc.renderAsset.uri);
  }
}
let spinAccumS = 0;
let lastSpinWallMs = performance.now();
let starRotAccumS = 0;
let starRotFrozenS: number | null = null;
let lastStarRotWallMs = performance.now();
let hudCollapsed = (() => {
  try {
    return localStorage.getItem('cairn:hud-collapsed') === '1';
  } catch {
    return false;
  }
})();
const TIME_SCALE_OPTIONS: readonly HudTimeScaleOption[] = Object.freeze([
  { scale: 0, label: 'Pause', title: 'Pause simulation clock and rotation' },
  { scale: 1, label: '1×', title: 'Real time (1 s/s)' },
  { scale: 3_600, label: '1h/s', title: '1 hour per second (3,600×) — visible planetary spin' },
  { scale: 86_400, label: '1d/s', title: '1 day per second (86,400×) — inner planets visibly orbit' },
  { scale: 604_800, label: '1wk/s', title: '1 week per second (604,800×) — smooth inner/mid orbits' },
  { scale: 2_629_746, label: '1mo/s', title: '1 month per second (~2.63M×) — brisk full-system orbits' },
  { scale: 31_557_600, label: '1yr/s', title: '1 Julian year per second (~31.6M×) — fast outer gas giants' },
]);
let timeScale = 1;
let lastNonZeroTimeScale = 1;
let syncTimeScaleHud: (() => void) | null = null;
let orbitScaleMode: OrbitScaleMode = 'orrery';
let focusBodyHook: ((bodyId: string | null) => void) | null = null;
let clearSystemFocusHook: (() => void) | null = null;
let setOrbitScaleModeHook: ((mode: OrbitScaleMode) => void) | null = null;
let simClockAccumS = 0;
let lastSimClockWallMs = performance.now();
let simClockInitialized = false;
let preserveSimClockOnStart = false;
let frozenRebaseSpin = false;
let rebasingFlight = false;
let pendingStarFadeInS = 0;

function formatTimeScaleLabel(scale: number): string {
  const found = TIME_SCALE_OPTIONS.find((opt) => opt.scale === scale);
  return found ? found.label : `${scale}×`;
}
let currentPerfTracker: PerfTracker | null = null;
let currentSceneDescription = '—';
let currentFlightStatus: string | null = null;
let currentShaderError: string | null = null;
let diagnosticsPanel: DiagnosticsPanelHandle | null = null;
let diagnosticsBooted = false;

function buildDiagnosticsContext(): DiagnosticsContext {
  return {
    getPerfSnapshot: () => renderer?.perfStats() ?? currentPerfTracker?.snapshot() ?? null,
    resetPerf: () => {
      if (renderer) renderer.resetPerf();
      else currentPerfTracker?.reset();
      const snap = renderer?.perfStats() ?? currentPerfTracker?.snapshot();
      if (snap) {
        document.getElementById('hud')?.setAttribute('data-perf', JSON.stringify(snap));
      }
    },
    getSceneState: () => {
      const gf = renderer?.galaxyFrame();
      return {
        seed: state.seed,
        epoch: new Date(state.epochMs).toISOString(),
        address: formatAddress(state.address),
        from: state.from ? formatAddress(state.from) : null,
        clockSeconds: clockSeconds(state, Date.now()),
        clockPaused: state.t === null,
        camera: cameraSnapshotAsObj(state.camera),
        driveId: selectedDriveId,
        driveManualOverride,
        flightStatus: document.getElementById('hud-flight')?.hidden
          ? null
          : document.getElementById('hud-flight-text')?.textContent ?? currentFlightStatus,
        sceneDescription: currentSceneDescription,
        gpuDescription: gpu ? describeAdapter(gpu.info) : 'pending',
        pipelineGeneration: renderer?.pipelineGeneration ?? 0,
        shaderError: currentShaderError,
        galaxySummary: gf
          ? {
              lod: gf.lod,
              identity: gf.identity,
              contrast: gf.contrast,
              count: gf.count,
              tier: renderer?.galaxyTier ?? 'rich',
            }
          : null,
      };
    },
    captureWebGpuFrame: async (maxWidth?: number) => {
      if (!renderer) throw new Error('Renderer is not ready yet.');
      return renderer.captureFramePixels(maxWidth);
    },
    getFlightFxCanvas: () => document.querySelector<HTMLCanvasElement>('#flight-fx'),
    getUrl: () => location.href,
  };
}

function cameraSnapshotAsObj(cam: Camera): Camera {
  return {
    x: cam.x,
    y: cam.y,
    z: cam.z,
    yaw: cam.yaw,
    pitch: cam.pitch,
    target: { x: cam.target.x, y: cam.target.y, z: cam.target.z },
  };
}

function ensureDiagnosticsPanelMounted(): void {
  if (diagnosticsPanel) {
    diagnosticsPanel.setContext(buildDiagnosticsContext());
    return;
  }
  if (diagnosticsBooted) return;
  diagnosticsBooted = true;
  const diagRoot = document.getElementById('diag-root');
  if (!diagRoot) return;
  void probeDevBridge().then((devStatus) => {
    if (disposed) return;
    const registry = createDefaultDiagnosticsRegistry(devStatus);
    diagnosticsPanel = mountDiagnosticsPanel(
      diagRoot,
      registry,
      buildDiagnosticsContext(),
      devStatus,
    );
  });
}

function getVisualSpinTimeS(live: boolean): number {
  const now = performance.now();
  const dt = Math.min(0.25, Math.max(0, (now - lastSpinWallMs) / 1000));
  lastSpinWallMs = now;
  if (!live || timeScale <= 0 || activeFlight !== null) return spinAccumS;
  // Logarithmically damp cosmetic galactic visual spin when time-warping solar orbits.
  const effRate = timeScale <= 1 ? timeScale : Math.min(3.5, 1 + Math.log10(timeScale) * 0.65);
  spinAccumS = wrapSpinTimeS(spinAccumS + dt * effRate);
  return spinAccumS;
}

function getStarRotationTimeS(live: boolean): number {
  const now = performance.now();
  const dt = Math.min(0.25, Math.max(0, (now - lastStarRotWallMs) / 1000));
  lastStarRotWallMs = now;
  if (!live || timeScale <= 0 || activeFlight !== null) return starRotAccumS;
  starRotAccumS += dt * computeStarRotationRateScale(timeScale);
  return starRotAccumS;
}

function resumeStarRotationFrom(fallbackT: number): void {
  starRotAccumS = starRotFrozenS ?? fallbackT;
  starRotFrozenS = null;
  lastStarRotWallMs = performance.now();
}

function getEffectiveClockSeconds(urlState: UrlState, extraSimS: number = 0): number {
  if (urlState.t !== null) {
    simClockInitialized = false;
    return urlState.t + extraSimS;
  }
  const now = performance.now();
  if (!simClockInitialized) {
    simClockAccumS = clockSeconds(urlState, Date.now());
    lastSimClockWallMs = now;
    simClockInitialized = true;
    return simClockAccumS + extraSimS;
  }
  const dt = Math.min(0.25, Math.max(0, (now - lastSimClockWallMs) / 1000));
  lastSimClockWallMs = now;
  if (timeScale > 0) {
    simClockAccumS += dt * timeScale;
  }
  return simClockAccumS + extraSimS;
}

function cancelActiveFlightLoop(keepFx: boolean = false, keepApproachSystem: boolean = false): void {
  if (activeFlight !== null) {
    cancelAnimationFrame(activeFlight.rafId);
    activeFlight = null;
  }
  clearFlightHud();
  if (!keepApproachSystem) {
    renderer?.setApproachSystem?.(null);
  }
  if (!keepFx) {
    activeFlightFx?.clear();
  }
}

function clearPendingMask(): void {
  pendingMask?.snapshot?.texture.destroy();
  pendingMask = null;
}

/**
 * The impostor budget this build opens with. "Rich" is the desktop default; the renderer's
 * frame-time watchdog drops it to medium/low rather than stalling (issue 04 D6). Counts are
 * compile-time constants, so a link cannot ask for more.
 */
const GALAXY_TIER: GalaxyTier = 'rich';
/** The controls' base wheel factor for a 100 px notch; the schedule reports its boost against it. */
const WHEEL_BASE = Math.exp(0.12);

// Survives HMR module re-execution; replaced only by an actual page load.
const pageLoadId = (() => {
  window.__ugbPageLoadId ??= newId();
  return window.__ugbPageLoadId;
})();

// Changes on every HMR restart (but not on a shader-only update), so checks can wait for it.
const bootId = newId();

// The debug surface is for the capture harness and the dev-loop check. It is installed
// before init so a failure still reports a reason instead of a timeout.
window.__ugb = {
  get ready() {
    return ready;
  },
  get error() {
    return failure;
  },
  pageLoadId,
  bootId,
  get deviceId() {
    return gpu?.deviceId ?? '';
  },
  get frame() {
    return renderer?.frame ?? 0;
  },
  get pipelineGeneration() {
    return renderer?.pipelineGeneration ?? 0;
  },
  get fps() {
    return renderer?.fps ?? 0;
  },
  get tier() {
    return renderer?.galaxyTier ?? 'rich';
  },
  /** The current crossfade and population, for the live handoff probe's evidence. */
  get galaxy() {
    const frame = renderer?.galaxyFrame();
    return frame
      ? {
          lod: frame.lod,
          // The HUD's scene row keys off `identity` (scale, not orientation), so the probe can
          // see both numbers and tell the two apart.
          identity: frame.identity,
          contrast: frame.contrast,
          count: frame.count,
          tier: renderer?.galaxyTier ?? 'rich',
          // The disc's centre relative to the home star, in metres: capture framing needs it,
          // and it makes the population's geometry checkable from a browser session. `radius`,
          // `armCount` and `sizeFraction` are the variation law's visible identity — a capture
          // or a probe can assert that a galaxy is small or large and how many arms it has.
          centre: currentGalaxy
            ? ([currentGalaxy.centre.x, currentGalaxy.centre.y, currentGalaxy.centre.z] as const)
            : null,
          radius: currentGalaxy?.radius ?? null,
          armCount: currentGalaxy?.shape.armCount ?? null,
          sizeFraction: currentGalaxy
            ? isV2Address(state.address)
              ? Math.min(1, currentGalaxy.radius / GALAXY_RADIUS_MAX_M)
              : galaxySizeFraction(state.seed, galaxyAddressOf(state.address))
            : null,
        }
      : null;
  },
  forceSlowFrames(frames: number) {
    renderer?.forceSlowFrames(frames);
  },
  travel(to: string) {
    return commitTravel(to);
  },
  /** Plan a travel without committing it, so a probe can price every method (ADR-0019). */
  planTravel(to: string, method?: string) {
    const parsed = parseAddress(to);
    if (!parsed.address) {
      return { ok: false, from: '', to, method: null, distanceM: null, elapsedS: null, costs: [], reason: parsed.issue ?? 'not an address' };
    }
    const plan = planTravel(state.seed, state.address, parsed.address, method);
    return {
      ok: plan.reason === null,
      from: formatAddress(state.address),
      to: formatAddress(parsed.address),
      method: plan.method,
      distanceM: plan.distanceM,
      elapsedS: plan.elapsedS,
      costs: plan.costs,
      reason: plan.reason,
    };
  },
  /** Follow an address line: free zoom-out to the galaxy (ADR-0013). */
  zoomOut(depth: number) {
    return commitZoomOut(depth);
  },
  /** The compass rows as the HUD is showing them, for capture evidence. */
  get compass() {
    return currentCompass.map((entry) => ({
      address: formatAddress(entry.address),
      label: entry.label,
      note: entry.note,
      distanceM: entry.distanceM,
    }));
  },
  /** The browser history depth, so a capture can prove a framing write did not grow it. */
  get historyLength() {
    return history.length;
  },
  get state() {
    return {
      seed: state.seed,
      epoch: new Date(state.epochMs).toISOString(),
      address: formatAddress(state.address),
      from: state.from ? formatAddress(state.from) : null,
      t: state.t,
      camera: cameraSnapshot(state.camera),
      /** The point the camera looks at (ADR-0014). `[0,0,0]` until the view is panned. */
      target: [state.camera.target.x, state.camera.target.y, state.camera.target.z] as const,
      precision: state.precision,
      focus: state.focus ?? null,
    };
  },
  get precisionReport() {
    return renderer?.precisionReport() ?? null;
  },
  get perf() {
    return renderer?.perfStats() ?? currentPerfTracker?.snapshot() ?? null;
  },
  resetPerf() {
    if (renderer) renderer.resetPerf();
    else currentPerfTracker?.reset();
  },
  /** The field's drawn counts and selection, for capture evidence. */
  get field() {
    return renderer?.fieldReport() ?? null;
  },
  /** Hover targets in device pixels, as the pointer hit test sees them. */
  get fieldHits() {
    const v2Hits = renderer?.v2FieldHits() ?? [];
    if (v2Hits.length > 0) {
      return v2Hits.map((hit) => ({
        address: formatAddress(hit.address),
        x: hit.screenX,
        y: hit.screenY,
        radiusPx: hit.radiusPx,
        name: hit.name,
      }));
    }
    return (
      renderer?.fieldHits().map((hit) => ({
        address: formatAddress(hit.address),
        x: hit.screenX,
        y: hit.screenY,
        radiusPx: hit.radiusPx,
      })) ?? []
    );
  },
  sampleCanvas() {
    if (!renderer) return Promise.reject(new Error('The renderer is not ready.'));
    return renderer.sampleFrame();
  },
  get timeScale() {
    return state.t !== null ? 0 : timeScale;
  },
  setTimeScale(scale: number) {
    if (!Number.isFinite(scale) || scale < 0) return;
    if (scale === 0) {
      timeScale = 0;
    } else {
      lastNonZeroTimeScale = scale;
      timeScale = scale;
      if (state.t !== null) {
        resumeStarRotationFrom(state.t);
        state.t = null;
        simClockInitialized = false;
        persist();
      }
    }
    syncTimeScaleHud?.();
  },
  focusBody(bodyId: string | null) {
    focusBodyHook?.(bodyId);
  },
  setOrbitScaleMode(mode: OrbitScaleMode) {
    setOrbitScaleModeHook?.(mode);
  },
  get catalog() {
    const s = DEFAULT_CATALOG_REGISTRY.summary();
    return {
      ...s,
      intergalactic: DEFAULT_CATALOG_REGISTRY.allIntergalacticObjects().map((o) => ({
        address: o.addressStr,
        name: o.entry.name,
      })),
      milkyWayLandmarks: DEFAULT_CATALOG_REGISTRY.nodesInGalaxy(V2_HOME_GALAXY_ADDRESS).map(
        (n) => ({
          address: n.addressStr,
          name: n.entry.name,
          kind: n.entry.kind,
        }),
      ),
    };
  },
  get world() {
    return {
      status: getWorldStatusSummary(),
      regions: ACTIVE_WORLD_CACHE.listRegions(),
      civilizations: ACTIVE_WORLD_CACHE.listCivilizations(),
      connections: ACTIVE_WORLD_CACHE.connectionsFrom(state.address),
      networks: ACTIVE_WORLD_CACHE.listNetworks(),
    };
  },
};

/**
 * Write a coordinate to the URL under the history contract in `url-state.ts`.
 *
 * The rule lives in `historyWrite`: a write that changes the address is a place and gets its own
 * entry; a write that keeps it replaces in place. One entry per place is what makes Back retrace
 * places instead of mouse movements.
 */
function writeUrl(next: UrlState): void {
  const nextAddress = formatAddress(next.address);
  const method = historyWrite(currentEntryAddress, nextAddress);
  const url = urlForState(next, location.pathname);

  if (method === 'push') {
    history.pushState(null, '', url);
  } else {
    history.replaceState(null, '', url);
  }
  // The page is on this entry now, whichever kind of write it was: a later write has to compare
  // against the address actually in the address bar, not the last one that happened to push.
  currentEntryAddress = nextAddress;
}

function persist(): void {
  writeUrl(state);
}

/**
 * Commit a travel: the one place the address changes (ADR-0003, ADR-0010, ADR-0012).
 *
 * The order matters. The arrival state is built first (new address, advanced clock, the
 * destination's opening camera), then written as one `push`, then the scene is rebuilt from that
 * URL. A travel is therefore *exactly* "write the arrival link and enter it", which is the
 * round-trip invariant the evidence plan asks for: reloading the link and arriving by travel are
 * the same state, not two code paths that have to agree.
 */
function commitTravel(
  toText: string,
  methodOverride?: string,
  elapsedOverrideS?: number,
  maskOverride?: MaskMethod | null,
): UniverseTravelResult {
  if (!app) {
    return {
      ok: false,
      reason: 'the app is not ready',
      method: null,
      distanceM: null,
      elapsedS: null,
    };
  }
  clearSystemFocusHook?.();

  const parsed = parseAddress(toText);
  if (!parsed.address) {
    const reason = parsed.issue ?? `"${toText}" is not an address`;
    notice(`travel: ${reason}`);
    return { ok: false, reason, method: null, distanceM: null, elapsedS: null };
  }

  const plan: TravelPlan = planTravel(state.seed, state.address, parsed.address, methodOverride);
  const elapsedS = elapsedOverrideS ?? plan.elapsedS;
  if (plan.distanceM === null || elapsedS === null) {
    const reason = plan.reason ?? 'no distance is modelled between those places';
    notice(`travel: ${reason}`);
    return { ok: false, reason, method: plan.method, distanceM: null, elapsedS: null };
  }

  const clock = advanceClock(state, elapsedS);
  if (!clock.ok) {
    notice(`travel: ${clock.reason}`);
    return {
      ok: false,
      reason: clock.reason,
      method: plan.method,
      distanceM: plan.distanceM,
      elapsedS,
    };
  }

  const next: UrlState = {
    ...state,
    address: parsed.address,
    // The compass's "came from" pin. A coordinate, not journey state (see `UrlState.from`).
    from: state.address,
    t: clock.t,
    epochMs: clock.epochMs,
    // "See the destination" (owner, 2026-11-24): the arrival camera is exactly the opening
    // framing a fresh shared link to that place would choose, so a link taken mid-jump and the
    // jump's own arrival are the same state. `openingCamera` is that one answer for every rung —
    // including a sector, which now has a scene to arrive at.
    camera: arrivalCamera(state.seed, parsed.address),
    cameraExplicit: true,
    focus: null,
  };

  const maskMethod = maskOverride !== undefined ? maskOverride : maskMethodFor(plan.method);
  if (maskMethod !== null) {
    renderer?.interruptMask();
    const snapshot = renderer?.captureSnapshot() ?? null;
    clearPendingMask();
    pendingMask = {
      method: maskMethod,
      departureAddress: state.address,
      snapshot,
    };
  } else {
    clearPendingMask();
  }

  writeUrl(next);
  notice(
    `${plan.method} · ${describeDistanceM(plan.distanceM)} · ${describeDurationS(elapsedS)}`,
  );
  // A different address is a different scene: the renderer is built from one address.
  preserveSimClockOnStart = false;
  frozenRebaseSpin = false;
  rebasingFlight = false;
  void start();

  return {
    ok: true,
    reason: null,
    method: plan.method,
    distanceM: plan.distanceM,
    elapsedS,
  };
}

function describeDistanceM(metres: number): string {
  const mpc = metres / MPC_M;
  if (mpc >= 0.1) return `${mpc.toFixed(2)} Mpc`;
  const ly = metres / LY_M;
  return ly >= 0.05 ? `${ly.toFixed(2)} ly` : `${(metres / AU_M).toFixed(1)} AU`;
}

/** How many neighbouring stars the compass lists. The pin is a fourth row, not one of these. */
const COMPASS_ANCHOR_LIMIT = 3;

/**
 * The compass rows for one coordinate: the nearest drawn stars, then the `from` pin.
 *
 * Both halves are content. The anchors come from the galaxy the picture is drawing, so a row is a
 * light you can see; the pin is the place the last travel started, which the link carries
 * (`UrlState.from`). "Came from" is a label on a place, never a stored journey.
 *
 * The pin is only offered when it sits in the same galaxy as the current place: distance across
 * galaxies is unmodelled (ADR-0010), so a row for one would show a made-up number.
 */
function compassEntries(
  galaxy: Galaxy | null,
  address: Address,
  from: Address | null,
): CompassEntry[] {
  const v2Mode = isV2Address(address);
  const v2Obj = v2Mode ? v2ObjectOf(address) : null;

  const appendCameFrom = (
    targetEntries: CompassEntry[],
    fromAddr: Address,
    offset: { x: number; y: number; z: number },
    distanceM: number,
  ): void => {
    if (!(distanceM > 0)) return;
    const existing = targetEntries.find((entry) => sameAddress(entry.address, fromAddr));
    if (existing) {
      targetEntries[targetEntries.indexOf(existing)] = {
        ...existing,
        note: existing.note === null ? 'came from' : `${existing.note} · came from`,
      };
      return;
    }
    let fromLabel = formatAddress(fromAddr);
    if (v2Mode) {
      const fromKind = v2KindOf(fromAddr);
      if (fromKind === 'body') {
        fromLabel = resolveNebulaPoi(state.seed, fromAddr)?.name ?? fromLabel;
      } else if (fromKind === 'node') {
        fromLabel = v2NodeName(state.seed, fromAddr, classifyNode(state.seed, fromAddr));
      } else if (fromKind === 'intergalactic') {
        fromLabel = v2ObjectName(state.seed, fromAddr, classifyIntergalactic(state.seed, fromAddr));
      }
    }
    targetEntries.push({
      address: fromAddr,
      label: fromLabel,
      distanceM,
      offset,
      note: 'came from',
    });
  };

  if (v2Mode && !galaxy && v2Obj) {
    // Intergalactic anomaly in the void: offer the 3 nearest neighbouring galaxies plus came-from.
    const pos = objectPositionV2(state.seed, v2Obj);
    if (!pos) return [];
    const voidEntries: CompassEntry[] = queryLocalField(state.seed, pos, 1)
      .filter((o) => o.kind === 'galaxy' && !sameAddress(o.address, v2Obj))
      .map((o) => {
        const offset = {
          x: o.position.x - pos.x,
          y: o.position.y - pos.y,
          z: o.position.z - pos.z,
        };
        return {
          address: o.address,
          label: v2ObjectName(state.seed, o.address, 'galaxy'),
          distanceM: Math.hypot(offset.x, offset.y, offset.z),
          offset,
          note: 'galaxy',
        };
      })
      .sort((a, b) => a.distanceM - b.distanceM)
      .slice(0, 3);
    if (from && !sameAddress(from, address)) {
      const fromRoot = rootPosition(state.seed, from);
      const cross = fromRoot ? crossGalaxyCameFromOffset(fromRoot, pos) : null;
      if (cross) appendCameFrom(voidEntries, from, cross.offset, cross.distanceM);
    }
    return voidEntries;
  }

  if (!galaxy) return [];

  let origin = { x: 0, y: 0, z: 0 };
  if (v2Mode) {
    if (v2Obj && !sameAddress(address, v2Obj)) {
      const match = galaxy.stars.find((s) => sameAddress(s.address, address));
      if (match) {
        origin = { x: match.x, y: match.y, z: match.z };
      } else if (v2KindOf(address) === 'body') {
        const parentNode = v2NodeOf(address);
        const poi = resolveNebulaPoi(state.seed, address);
        const parentMatch = parentNode
          ? galaxy.stars.find((s) => sameAddress(s.address, parentNode))
          : undefined;
        if (parentMatch && poi) {
          origin = {
            x: parentMatch.x + poi.offsetM.x,
            y: parentMatch.y + poi.offsetM.y,
            z: parentMatch.z + poi.offsetM.z,
          };
        }
      }
    }
  } else {
    origin = placement(state.seed, address) ?? { x: 0, y: 0, z: 0 };
  }

  const entries: CompassEntry[] = [];

  if (v2Mode && v2Obj) {
    const activeNebula =
      v2KindOf(address) === 'node' && classifyNode(state.seed, address) === 'nebula'
        ? address
        : v2KindOf(address) === 'body'
          ? (() => {
              const parent = v2NodeOf(address);
              return parent && classifyNode(state.seed, parent) === 'nebula' ? parent : null;
            })()
          : null;

    if (activeNebula) {
      const nebStar = galaxy.stars.find((s) => sameAddress(s.address, activeNebula));
      if (nebStar) {
        if (v2KindOf(address) === 'body') {
          const offset = {
            x: nebStar.x - origin.x,
            y: nebStar.y - origin.y,
            z: nebStar.z - origin.z,
          };
          entries.push({
            address: activeNebula,
            label: v2NodeName(state.seed, activeNebula, 'nebula'),
            distanceM: Math.hypot(offset.x, offset.y, offset.z),
            offset,
            note: 'parent nebula',
          });
        }
        const interior = generateNebulaInterior(state.seed, activeNebula);
        const poiEntries: Array<CompassEntry & { readonly priority: number; readonly index: number; readonly curated: boolean }> = [];
        const kindPriority = (p: (typeof interior.pois)[number]): number => {
          if (p.curated) {
            return p.kind === 'landmark' || p.kind === 'stellar-nursery-core' ? 0 : 1;
          }
          if (p.kind === 'landmark' || p.kind === 'stellar-nursery-core') return 2;
          if (p.kind === 'herbig-haro' || p.kind === 'bok-globule' || p.kind === 'ob-star') return 3;
          return 4;
        };
        for (const poi of interior.pois) {
          if (sameAddress(poi.address, address)) continue;
          const offset = {
            x: nebStar.x + poi.offsetM.x - origin.x,
            y: nebStar.y + poi.offsetM.y - origin.y,
            z: nebStar.z + poi.offsetM.z - origin.z,
          };
          poiEntries.push({
            address: poi.address,
            label: poi.name,
            distanceM: Math.hypot(offset.x, offset.y, offset.z),
            offset,
            note: poi.kind,
            priority: kindPriority(poi),
            index: poi.index,
            curated: Boolean(poi.curated),
          });
        }
        poiEntries.sort((a, b) =>
          a.priority !== b.priority
            ? a.priority - b.priority
            : a.curated && b.curated
              ? a.index - b.index
              : a.distanceM - b.distanceM,
        );
        entries.push(...poiEntries.slice(0, 6));
      }
    }

    // Surface active Layer 2 connections (wormholes, supergates, conduits) from this address.
    for (const conn of ACTIVE_WORLD_CACHE.connectionsFrom(address)) {
      const destParsed = parseAddress(conn.toAddress);
      const fromParsed = parseAddress(conn.fromAddress);
      const destAddr =
        destParsed.address && !sameAddress(destParsed.address, address)
          ? destParsed.address
          : fromParsed.address;
      if (!destAddr || sameAddress(destAddr, address)) continue;
      const destRoot = rootPosition(state.seed, destAddr);
      const curRoot = rootPosition(state.seed, address);
      const offset =
        destRoot && curRoot
          ? { x: destRoot.x - curRoot.x, y: destRoot.y - curRoot.y, z: destRoot.z - curRoot.z }
          : { x: 0, y: 0, z: -LY_M };
      entries.push({
        address: destAddr,
        label: conn.name,
        distanceM: Math.hypot(offset.x, offset.y, offset.z),
        offset,
        note: conn.kind,
      });
    }

    // Surface Sol (in Milky Way) plus nearby real catalog landmarks and procedural samples.
    if (sameAddress(v2Obj, V2_HOME_GALAXY_ADDRESS) && !sameAddress(address, V2_SOL_ADDRESS)) {
      const solDist = Math.hypot(origin.x, origin.y, origin.z) || LY_M;
      entries.push({
        address: V2_SOL_ADDRESS,
        label: 'Sol',
        distanceM: solDist,
        offset: { x: -origin.x, y: -origin.y, z: -origin.z },
        note: 'home star',
      });
    }

    const landmarkChoices: CompassEntry[] = [];
    for (let i = 1; i < galaxy.stars.length; i += 1) {
      const star = galaxy.stars[i]!;
      if (!star.landmark || sameAddress(star.address, address)) continue;
      const kind = classifyNode(state.seed, star.address);
      const offset = {
        x: star.x - origin.x,
        y: star.y - origin.y,
        z: star.z - origin.z,
      };
      landmarkChoices.push({
        address: star.address,
        label: v2NodeName(state.seed, star.address, kind),
        distanceM: Math.hypot(offset.x, offset.y, offset.z),
        offset,
        note: kind,
      });
    }
    landmarkChoices.sort((a, b) => a.distanceM - b.distanceM);
    const surfacedIds = new Set(entries.map((e) => formatAddress(e.address)));
    for (const lm of landmarkChoices.slice(0, 3)) {
      const key = formatAddress(lm.address);
      if (!surfacedIds.has(key)) {
        surfacedIds.add(key);
        entries.push(lm);
      }
    }

    const wanted: NodeKind[] = [
      'nebula',
      'black-hole',
      'supernova',
      'megastructure',
      'rogue-star',
      'rogue-planet',
    ];
    const found = new Set<string>();
    for (let i = 1; i < galaxy.stars.length && found.size < wanted.length + 1; i += 1) {
      const star = galaxy.stars[i]!;
      if (sameAddress(star.address, address)) continue;
      if (surfacedIds.has(formatAddress(star.address))) continue;
      const kind = classifyNode(state.seed, star.address);
      if (kind === 'star-system') continue;
      const slotKey = isSmbhAddress(star.address) ? 'smbh' : kind;
      if (found.has(slotKey)) continue;
      found.add(slotKey);
      const offset = {
        x: star.x - origin.x,
        y: star.y - origin.y,
        z: star.z - origin.z,
      };
      entries.push({
        address: star.address,
        label: v2NodeName(state.seed, star.address, kind),
        distanceM: Math.hypot(offset.x, offset.y, offset.z),
        offset,
        note: slotKey === 'smbh' ? 'galactic core' : kind,
      });
    }
  } else {
    const anchors = nearestAnchors(galaxy.stars, address, origin, COMPASS_ANCHOR_LIMIT);
    for (const anchor of anchors) {
      entries.push({
        address: anchor.address,
        label: anchor.home ? 'home star' : formatAddress(anchor.address),
        distanceM: anchor.distanceM,
        offset: anchor.offset,
        note: anchor.home ? 'home' : null,
      });
    }
  }

  const sameParentGalaxy = v2Mode
    ? Boolean(from && v2Obj && v2ObjectOf(from) && sameAddress(v2ObjectOf(from)!, v2Obj))
    : Boolean(from && sameAddress(galaxyAddressOf(from), galaxyAddressOf(address)));

  if (from && !sameAddress(from, address)) {
    if (sameParentGalaxy) {
      let position: { x: number; y: number; z: number } | null = null;
      if (v2Mode) {
        const match = galaxy.stars.find((s) => sameAddress(s.address, from));
        if (match) {
          position = { x: match.x, y: match.y, z: match.z };
        } else if (v2KindOf(from) === 'body') {
          const parent = v2NodeOf(from);
          const poi = resolveNebulaPoi(state.seed, from);
          const parentMatch = parent
            ? galaxy.stars.find((s) => sameAddress(s.address, parent))
            : undefined;
          if (parentMatch && poi) {
            position = {
              x: parentMatch.x + poi.offsetM.x,
              y: parentMatch.y + poi.offsetM.y,
              z: parentMatch.z + poi.offsetM.z,
            };
          }
        }
      } else {
        position = placement(state.seed, from);
      }
      if (position) {
        const offset = {
          x: position.x - origin.x,
          y: position.y - origin.y,
          z: position.z - origin.z,
        };
        appendCameFrom(entries, from, offset, Math.hypot(offset.x, offset.y, offset.z));
      }
    } else if (v2Mode && v2Obj) {
      const curObjRoot = objectPositionV2(state.seed, v2Obj);
      const fromRoot = rootPosition(state.seed, from);
      const cross = curObjRoot && fromRoot ? crossGalaxyCameFromOffset(fromRoot, curObjRoot, origin) : null;
      if (cross) appendCameFrom(entries, from, cross.offset, cross.distanceM);
    }
  }

  return entries;
}

/**
 * Follow a line of the address HUD: zoom out to the galaxy, **free** (ADR-0013).
 *
 * This is a **reframe**, not a travel. No universe time passes and the clock's mode is untouched —
 * you are changing which frame you look at the same neighbourhood from.
 *
 * The camera goes to `galaxyFraming`: face-on to the disc (so "the galaxy" is a galaxy and not a
 * band) and far enough out that the whole disc is inside the frame despite the orbit camera
 * looking at the home star rather than the galactic centre. The eye stays on the ray its angles
 * describe, which keeps the orbit-control invariant, so the next drag continues from this view
 * instead of snapping back to the origin.
 *
 * A true translation-preserving zoom-out needs a camera *target*, because after a pure rebase the
 * eye is no longer on that ray and the next drag would snap the view back to the origin. That
 * generalisation is the panning work in lane 4.
 *
 * The address changes, so it gets a history entry (Back returns to the star) even though nothing
 * costs any time.
 */
function commitZoomOut(depth: number): UniverseNavigationResult {
  if (!app) return { ok: false, reason: 'the app is not ready' };
  clearSystemFocusHook?.();

  if (isV2Address(state.address)) {
    const v2Obj = v2ObjectOf(state.address);
    if (depth < V2_OBJECT_DEPTH || !v2Obj) {
      const reason = 'universe root view is not enabled yet';
      notice(`zoom out: ${reason}`);
      return { ok: false, reason };
    }
    if (sameAddress(state.address, v2Obj)) {
      return { ok: false, reason: 'already at galaxy view' };
    }
    const next: UrlState = {
      ...state,
      address: v2Obj,
      camera: v2GalaxyCamera(state.seed, v2Obj),
      cameraExplicit: true,
      focus: null,
    };
    writeUrl(next);
    const zoomedName = v2ObjectName(state.seed, v2Obj, classifyIntergalactic(state.seed, v2Obj));
    notice(`zoomed out to ${zoomedName} · no time passed`);
    clearPendingMask();
    preserveSimClockOnStart = false;
    frozenRebaseSpin = false;
    rebasingFlight = false;
    pendingStarFadeInS = 0;
    void start();
    return { ok: true, reason: null };
  }

  const plan = planZoomOut(state.address, depth);
  if (!plan.ok) {
    notice(`zoom out: ${plan.reason}`);
    return { ok: false, reason: plan.reason };
  }

  // The frame comes from the galaxy, not from the generated population: it is the cheap part, and
  // a zoom-out must not pay for a whole galaxy just to place the camera. The radius is this
  // galaxy's own, so the framing distance scales with what is actually there.
  const frame = galaxyFrame(state.seed, plan.address);
  const framing = galaxyFraming(frame.centre, frame.radius);

  const next: UrlState = {
    ...state,
    address: plan.address,
    camera: orbitTo(framing.yaw, framing.pitch, framing.distanceM),
    cameraExplicit: true,
    focus: null,
  };

  writeUrl(next);
  notice(`zoomed out to ${formatAddress(plan.address)} · no time passed`);
  clearPendingMask();
  preserveSimClockOnStart = false;
  frozenRebaseSpin = false;
  void start();
  return { ok: true, reason: null };
}

function describeDurationS(seconds: number): string {
  if (seconds >= 86_400) return `${(seconds / 86_400).toFixed(1)} days`;
  if (seconds >= 3_600) return `${(seconds / 3_600).toFixed(1)} h`;
  return `${seconds.toFixed(0)} s`;
}

/**
 * The framing a place opens with, or `null` when the place has no scene to frame.
 *
 * Three answers, and the address decides which (see `hasSystemScene`):
 *
 * - a **star** opens framed on its system, exactly as it always has — this is the branch every
 *   gated capture pins, so it must not move;
 * - a **sector** opens **face-on to the galaxy it slices**, at the distance that fits the whole
 *   disc. That is the same framing `commitZoomOut` uses, which is the point: the sector's scene is
 *   that galaxy, and arriving there by link and by travel must agree;
 * - the **root** frames nothing. Nothing is dropped into the universe yet, so there is no object
 *   to look at, and the honest frame is the plain default one.
 *
 * Only the frame's centre is needed for a non-star, so this never pays to generate a population.
 */
/**
 * Opening/zoom-out framing for a v2 galaxy: aligns face-on along the disc's rotated normal,
 * and orbits non-home galaxy cores symmetrically while keeping Milky Way anchored on Sol.
 */
function v2GalaxyCamera(seed: string, v2Obj: Address): Camera {
  const recipe = galaxyRecipe(seed, v2Obj);
  const discNormal = galaxyDiscBasis(recipe.orientation).normal;
  const centre = galaxyCentreOffsetV2(recipe);
  const isHome = sameAddress(v2Obj, V2_HOME_GALAXY_ADDRESS);
  const framing = galaxyFraming(centre, recipe.radiusM, discNormal);
  const distM = isHome ? framing.distanceM : galaxyFramingDistanceM(0, recipe.radiusM);
  return isHome
    ? orbitTo(framing.yaw, framing.pitch, distM)
    : orbitTo(framing.yaw, framing.pitch, distM, centre);
}

function openingCamera(
  seed: string,
  address: Address,
  system: StarSystem | null,
  phenomenon: V2PhenomenonDescriptor | null = null,
  focusId: string | null = null,
  timeSeconds = 0,
): Camera | null {
  if (system) {
    if (focusId) {
      const worldPos = focusedBodyWorldPositionM(system, focusId, timeSeconds, { orbitScaleMode });
      if (worldPos) {
        const dist = recommendedFocusDistanceM(system, focusId, timeSeconds, { orbitScaleMode });
        return orbitTo(0, -0.35, dist, worldPos);
      }
    }
    if (system.planets.length === 0) {
      return orbitTo(0.22, -0.18, 0.56 * displayScaleM(system));
    }
    return defaultSystemCamera(system);
  }
  if (phenomenon) return defaultPhenomenonCamera(phenomenon);
  if (isV2Address(address)) {
    const v2Obj = v2ObjectOf(address);
    if (!v2Obj) return null;
    return v2GalaxyCamera(seed, v2Obj);
  }
  if (address.levels.length < GALAXY_DEPTH) return null;
  const frame = galaxyFrame(seed, galaxyAddressOf(address));
  const framing = galaxyFraming(frame.centre, frame.radius);
  return orbitTo(framing.yaw, framing.pitch, framing.distanceM);
}

/** The default camera, copied so a caller cannot alias the frozen module constant. */
function plainCamera(): Camera {
  return { ...DEFAULT_CAMERA, target: { ...DEFAULT_CAMERA.target } };
}

/**
 * The camera a **fresh link** to `address` opens with. Never null: the root has no scene, so it
 * falls back to the plain default rather than refusing to frame anything.
 *
 * This is the single answer behind both boot (`init`) and arrival (`commitTravel`), which is what
 * keeps "reload the arrival link" and "arrive by travel" the same state.
 */
function arrivalCamera(seed: string, address: Address): Camera {
  const phenomenon = isV2Address(address) ? resolveV2Phenomenon(seed, address) : null;
  if (phenomenon?.kind === 'rogue-star') {
    const rogueSys = resolveRogueStarSystem(seed, address);
    return openingCamera(seed, address, rogueSys, null) ?? plainCamera();
  }
  if (phenomenon) return defaultPhenomenonCamera(phenomenon);
  const systemAllowed = isV2Address(address)
    ? v2KindOf(address) === 'node' && classifyNode(seed, address) === 'star-system'
    : hasSystemScene(address);
  const system = systemAllowed ? resolveSystem(seed, address) : null;
  return openingCamera(seed, address, system, null) ?? plainCamera();
}

async function init(attempt: number, retirePrevious?: () => void): Promise<AppHandle> {
  const travelMask = pendingMask;
  pendingMask = null;
  let maskAdopted = false;
  let retired = false;
  const retireNow = (): void => {
    if (retired) return;
    retired = true;
    retirePrevious?.();
  };

  try {
    ready = false;
    failure = null;

    const canvas = document.querySelector<HTMLCanvasElement>('#stage');
    if (!canvas) throw new Error('Canvas #stage is missing from index.html.');

    const parsed = parseUrlState(location.search);
    if (!new URLSearchParams(location.search).has('addr')) {
      parsed.state.address = V2_HOME_GALAXY_ADDRESS;
    }
    state = parsed.state;
    const localState = state;
    let localFrozenElapsedSimS = 0;
    // The page is on this entry now. A travel from here compares against this address, which is
    // what turns "consecutive same-address pushes" into a replace.
    currentEntryAddress = formatAddress(state.address);

    const driveOptions = DEFAULT_DRIVE_REGISTRY.list().map((d) => ({
      id: d.id,
      label: d.label,
      title: d.description,
    }));

    let syncNearbyPhenomena:
      | ((forced?: ApproachPhenomenon | null, forcedAddress?: Address | null) => void)
      | null = null;
    let currentPickablePhenomena: PickablePhenomenon[] = [];

    const interruptActiveFlight = (): boolean => {
      if (!activeFlight) return false;
      const running = activeFlight;
      syncNearbyPhenomena?.(null, null);
      cancelActiveFlightLoop();
      hud.setFlight(null);

      const stop = stopFlight(state.seed, running.state);
      const clock = advanceClock(state, stop.elapsedSimS);
      const stopName = v2ObjectName(
        state.seed,
        stop.nearestObject.address,
        stop.nearestObject.kind,
      );

      const next: UrlState = {
        ...state,
        address: stop.nearestObject.address,
        from: state.address,
        t: clock.ok ? clock.t : state.t,
        epochMs: clock.ok ? clock.epochMs : state.epochMs,
        camera: {
          x: stop.relativeOffsetM.x,
          y: stop.relativeOffsetM.y,
          z: stop.relativeOffsetM.z,
          yaw: state.camera.yaw,
          pitch: state.camera.pitch,
          target: { x: 0, y: 0, z: 0 },
        },
        cameraExplicit: true,
      };
      clearPendingMask();
      preserveSimClockOnStart = false;
      frozenRebaseSpin = false;
      rebasingFlight = false;
      pendingStarFadeInS = 0;
      writeUrl(next);
      notice(`flight stopped · rebased to ${stopName}`);
      void start();
      return true;
    };

    const fxCanvas = document.querySelector<HTMLCanvasElement>('#flight-fx');
    const flightFx = createFlightFx(fxCanvas);
    activeFlightFx = flightFx;

    const SLEW_DURATION_S = 0.65;

    let lastManualOrbitAt = 0;

    const engageTravel = (address: Address): void => {
      if (disposed || attempt !== bootGeneration || rebasingFlight) return;
      clearSystemFocusHook?.();
      preserveSimClockOnStart = false;
      frozenRebaseSpin = false;
      rebasingFlight = false;
      if (!isV2Address(state.address) || !isV2Address(address)) {
        const legacyDrive =
          DEFAULT_DRIVE_REGISTRY.get(selectedDriveId) ??
          DEFAULT_DRIVE_REGISTRY.recommendDrive(state.address, address);
        cancelActiveFlightLoop();
        commitTravel(formatAddress(address), legacyDrive.legacyMethod);
        return;
      }

      if (driveManualOverride) {
        const manual = DEFAULT_DRIVE_REGISTRY.get(selectedDriveId);
        if (manual && !manual.interruptible) {
          cancelActiveFlightLoop();
          commitTravel(formatAddress(address), manual.legacyMethod);
          return;
        }
      }

      const currentObj = v2ObjectOf(state.address);
      const renderOrigin =
        (currentObj ? objectPositionV2(state.seed, currentObj) : null) ??
        rootPosition(state.seed, state.address);
      if (!renderOrigin) {
        const fallback = DEFAULT_DRIVE_REGISTRY.recommendDrive(state.address, address);
        cancelActiveFlightLoop();
        commitTravel(formatAddress(address), fallback.legacyMethod);
        return;
      }

      // Start from the live camera eye coordinate inside the host galaxy (accounting for the
      // currently visited node's own offset inside that galaxy) so there is zero frame-1 snap.
      let currentNodeOffset = { x: 0, y: 0, z: 0 };
      if (
        currentObj &&
        !sameAddress(state.address, currentObj) &&
        !sameAddress(state.address, V2_SOL_ADDRESS) &&
        currentGalaxy
      ) {
        const curStar =
          currentGalaxy.stars.find((s) => sameAddress(s.address, state.address)) ??
          (() => {
            if (v2KindOf(state.address) !== 'body') return undefined;
            const parent = v2NodeOf(state.address);
            const poi = resolveNebulaPoi(state.seed, state.address);
            const parentStar = parent
              ? currentGalaxy.stars.find((s) => sameAddress(s.address, parent))
              : undefined;
            return parentStar && poi
              ? {
                  ...parentStar,
                  address: state.address,
                  x: parentStar.x + poi.offsetM.x,
                  y: parentStar.y + poi.offsetM.y,
                  z: parentStar.z + poi.offsetM.z,
                }
              : undefined;
          })();
        if (curStar) {
          const curRecipe = galaxyRecipe(state.seed, currentObj);
          const spinTimeNow = getGalaxySpinTimeS();
          const pos = rotateGalacticPosition(
            curStar,
            currentGalaxy.centre,
            galaxyDiscBasis(curRecipe.orientation).normal,
            currentGalaxy.radius,
            spinTimeNow,
          );
          currentNodeOffset = { x: pos.x, y: pos.y, z: pos.z };
        }
      }
      const camStartRoot: RootPosition = {
        x: renderOrigin.x + currentNodeOffset.x + state.camera.x,
        y: renderOrigin.y + currentNodeOffset.y + state.camera.y,
        z: renderOrigin.z + currentNodeOffset.z + state.camera.z,
      };

      // Resolve the exact visual target position (matching drawn star positions inside the same galaxy).
      let targetRoot: RootPosition | null = null;
      let trackedStar: { readonly x: number; readonly y: number; readonly z: number } | null = null;
      const targetObj = v2ObjectOf(address);
      if (currentObj && targetObj && sameAddress(currentObj, targetObj) && currentGalaxy) {
        if (sameAddress(address, V2_SOL_ADDRESS) || sameAddress(address, currentObj)) {
          trackedStar = { x: 0, y: 0, z: 0 };
        } else {
          trackedStar = currentGalaxy.stars.find((s) => sameAddress(s.address, address)) ?? null;
          if (!trackedStar && v2KindOf(address) === 'body') {
            const parentNode = v2NodeOf(address);
            const poi = resolveNebulaPoi(state.seed, address);
            const parentStar = parentNode
              ? currentGalaxy.stars.find((s) => sameAddress(s.address, parentNode))
              : undefined;
            if (parentStar && poi) {
              trackedStar = {
                x: parentStar.x + poi.offsetM.x,
                y: parentStar.y + poi.offsetM.y,
                z: parentStar.z + poi.offsetM.z,
              };
            }
          }
        }
        if (trackedStar) {
          const recipeNow = v2IsGalaxy ? galaxyRecipe(state.seed, currentObj) : null;
          const spinTimeNow = recipeNow ? getGalaxySpinTimeS() : 0;
          const pos =
            recipeNow && spinTimeNow !== 0
              ? rotateGalacticPosition(
                  trackedStar,
                  currentGalaxy.centre,
                  galaxyDiscBasis(recipeNow.orientation).normal,
                  currentGalaxy.radius,
                  spinTimeNow,
                )
              : trackedStar;
          targetRoot = {
            x: renderOrigin.x + pos.x,
            y: renderOrigin.y + pos.y,
            z: renderOrigin.z + pos.z,
          };
        }
      }
      targetRoot ??= rootPosition(state.seed, address);
      if (!targetRoot) {
        const fallback = DEFAULT_DRIVE_REGISTRY.recommendDrive(state.address, address);
        cancelActiveFlightLoop();
        commitTravel(formatAddress(address), fallback.legacyMethod);
        return;
      }

      const tripDistM = Math.hypot(
        targetRoot.x - camStartRoot.x,
        targetRoot.y - camStartRoot.y,
        targetRoot.z - camStartRoot.z,
      );
      const drive = driveManualOverride
        ? (DEFAULT_DRIVE_REGISTRY.get(selectedDriveId) ??
            DEFAULT_DRIVE_REGISTRY.recommendDriveForDistance(tripDistM))
        : DEFAULT_DRIVE_REGISTRY.recommendDriveForDistance(tripDistM);
      if (!driveManualOverride && selectedDriveId !== drive.id) {
        selectedDriveId = drive.id;
        hud.setDrives(driveOptions, selectedDriveId);
      }
      if (!drive.interruptible) {
        cancelActiveFlightLoop();
        commitTravel(formatAddress(address), drive.legacyMethod);
        return;
      }

      const initialFlight = startFlight(
        state.seed,
        state.address,
        address,
        drive,
        camStartRoot,
        targetRoot,
      );
      if (!initialFlight) {
        cancelActiveFlightLoop();
        commitTravel(formatAddress(address), drive.legacyMethod);
        return;
      }

      cancelActiveFlightLoop();
      const simScale = FLIGHT_SIM_SECONDS_PER_REAL_SECOND;
      const arrivalCam = arrivalCamera(state.seed, address);
      const endDistM = Math.max(1, orbitDistance(arrivalCam));
      const destIsStarSystem = isV2Address(address)
        ? v2KindOf(address) === 'node' && classifyNode(state.seed, address) === 'star-system'
        : hasSystemScene(address);
      const destIsRogueStar =
        isV2Address(address) &&
        ((v2KindOf(address) === 'node' && classifyNode(state.seed, address) === 'rogue-star') ||
          (v2KindOf(address) === 'intergalactic' &&
            classifyIntergalactic(state.seed, address) === 'rogue-star'));
      const approachSys = destIsStarSystem
        ? resolveSystem(state.seed, address)
        : destIsRogueStar
          ? resolveRogueStarSystem(state.seed, address)
          : null;
      const outerApproachM = approachSys
        ? Math.max(endDistM * 25, displayScaleM(approachSys) * 420)
        : endDistM * 25;
      const targetDesc = approachSys ? null : resolveV2Phenomenon(state.seed, address);
      preloadDestinationVolume(state.seed, address);
      const flightOrigin: RootPosition = {
        x: renderOrigin.x + currentNodeOffset.x,
        y: renderOrigin.y + currentNodeOffset.y,
        z: renderOrigin.z + currentNodeOffset.z,
      };
      const sameGalaxyLocalOffset = (
        pos: { readonly x: number; readonly y: number; readonly z: number } | null,
      ): { x: number; y: number; z: number } | null => {
        if (pos && currentObj && targetObj && sameAddress(currentObj, targetObj)) {
          return {
            x: pos.x - currentNodeOffset.x,
            y: pos.y - currentNodeOffset.y,
            z: pos.z - currentNodeOffset.z,
          };
        }
        return null;
      };
      const initialApproachOffset =
        sameGalaxyLocalOffset(trackedStar ? { x: targetRoot.x - renderOrigin.x, y: targetRoot.y - renderOrigin.y, z: targetRoot.z - renderOrigin.z } : null) ?? {
          x: targetRoot.x - flightOrigin.x,
          y: targetRoot.y - flightOrigin.y,
          z: targetRoot.z - flightOrigin.z,
        };
      if (approachSys) {
        renderer?.setApproachSystem?.({
          system: approachSys,
          offsetM: initialApproachOffset,
        });
      }
      let forcedApproach: ApproachPhenomenon | null = targetDesc
        ? {
            desc: targetDesc,
            offsetM: initialApproachOffset,
            alwaysVisible: true,
          }
        : null;
      syncNearbyPhenomena?.(forcedApproach, address);

      const aimToward = (fromPos: RootPosition, toPos: RootPosition) => {
        const dx = toPos.x - fromPos.x;
        const dy = toPos.y - fromPos.y;
        const dz = toPos.z - fromPos.z;
        const horiz = Math.hypot(dx, dz);
        return {
          yaw: Math.atan2(-dx, -dz),
          pitch: Math.max(-1.4, Math.min(1.4, Math.atan2(dy, horiz))),
        };
      };

      const tx = initialFlight.targetRootPos.x - initialFlight.startRootPos.x;
      const ty = initialFlight.targetRootPos.y - initialFlight.startRootPos.y;
      const tz = initialFlight.targetRootPos.z - initialFlight.startRootPos.z;
      const horiz = Math.hypot(tx, tz);
      const targetYaw = Math.atan2(-tx, -tz);
      const targetPitch = Math.max(-1.4, Math.min(1.4, Math.atan2(ty, horiz)));
      const startYaw = state.camera.yaw;
      const startPitch = state.camera.pitch;
      const trackedRecipe =
        trackedStar && currentObj && v2IsGalaxy && galaxySpinActive
          ? galaxyRecipe(state.seed, currentObj)
          : null;
      const trackedNormal = trackedRecipe ? galaxyDiscBasis(trackedRecipe.orientation).normal : null;

      const tick = (now: number): void => {
        if (disposed || attempt !== bootGeneration || !activeFlight) return;
        const currentDrive = activeFlight.state.drive;
        const dt = Math.min(0.1, Math.max(0, (now - activeFlight.lastAt) / 1000));
        activeFlight.lastAt = now;
        activeFlight.elapsedWallS += dt;

        // Track live target motion (rogue planet / star orbiting the galactic centre) cleanly via pure pursuit.
        if (
          trackedStar &&
          activeFlight.elapsedWallS > SLEW_DURATION_S &&
          spinAccumS !== 0
        ) {
          // Smoothly bring galactic visual spin to 0 during cruise while trackMovingTarget co-moves
          // the camera in lockstep, so arriving into a fixed-frame destination never snaps.
          spinAccumS *= Math.exp(-5.0 * dt);
          if (Math.abs(spinAccumS) < 1e-3) spinAccumS = 0;
        }
        if (trackedStar && currentGalaxy && trackedRecipe && trackedNormal) {
          const rotPos = rotateGalacticPosition(
            trackedStar,
            currentGalaxy.centre,
            trackedNormal,
            currentGalaxy.radius,
            getGalaxySpinTimeS(),
          );
          const liveTarget: RootPosition = {
            x: renderOrigin.x + rotPos.x,
            y: renderOrigin.y + rotPos.y,
            z: renderOrigin.z + rotPos.z,
          };
          activeFlight.state = trackMovingTarget(
            activeFlight.state,
            liveTarget,
            activeFlight.elapsedWallS > SLEW_DURATION_S,
          );
          const liveOffset =
            sameGalaxyLocalOffset(rotPos) ?? {
              x: liveTarget.x - flightOrigin.x,
              y: liveTarget.y - flightOrigin.y,
              z: liveTarget.z - flightOrigin.z,
            };
          if (approachSys) {
            renderer?.setApproachSystem?.({
              system: approachSys,
              offsetM: liveOffset,
            });
          }
          if (forcedApproach) {
            forcedApproach = {
              desc: forcedApproach.desc,
              offsetM: liveOffset,
              alwaysVisible: true,
            };
          }
          const aimed = aimToward(activeFlight.state.currentRootPos, liveTarget);
          activeFlight.targetYaw = aimed.yaw;
          activeFlight.targetPitch = aimed.pitch;
        }

        // Phase 1: smoothly slew camera toward destination before accelerating.
        if (activeFlight.elapsedWallS <= SLEW_DURATION_S) {
          const slew = slewAngles(
            activeFlight.startYaw,
            activeFlight.startPitch,
            activeFlight.targetYaw,
            activeFlight.targetPitch,
            activeFlight.elapsedWallS / SLEW_DURATION_S,
          );
          state.camera.yaw = slew.yaw;
          state.camera.pitch = slew.pitch;
          hud.setCamera(state.camera);
          const remStart = Math.max(0, activeFlight.state.remainingM - endDistM);
          hud.setFlight(`${currentDrive.label} · aligning · ${describeDistanceM(remStart)}`);
          activeFlight.rafId = requestAnimationFrame(tick);
          return;
        }

        // Phase 2: honest physical speed during cruise, smooth deceleration across the outer
        // system reveal band (`outerApproachM`), and asymptotic settling inside `brakeZoneM`.
        const cruiseTime = activeFlight.elapsedWallS - SLEW_DURATION_S;
        const accel = Math.min(1, cruiseTime / 0.65);
        const prevRemToOrbitM = Math.max(0, activeFlight.state.remainingM - endDistM);
        let effDt = dt * accel;
        const brakeZoneM = endDistM * 25;
        if (
          currentDrive.speedMPerS !== null &&
          currentDrive.speedMPerS > 0 &&
          prevRemToOrbitM > 0
        ) {
          const maxAdvanceM = computeApproachStepAdvanceM(
            prevRemToOrbitM,
            endDistM,
            outerApproachM,
            dt,
          );
          const maxDt = maxAdvanceM / (currentDrive.speedMPerS * activeFlight.simScale);
          if (effDt > maxDt) effDt = maxDt;
        }

        const nextFlight = stepFlight(activeFlight.state, effDt, activeFlight.simScale);
        activeFlight.state = nextFlight;

        state.camera.x = nextFlight.currentRootPos.x - activeFlight.originRootPos.x;
        state.camera.y = nextFlight.currentRootPos.y - activeFlight.originRootPos.y;
        state.camera.z = nextFlight.currentRootPos.z - activeFlight.originRootPos.z;

        const remToOrbitM = Math.max(0, nextFlight.remainingM - endDistM);
        if (remToOrbitM > endDistM * 0.005 && now - lastManualOrbitAt > 1200) {
          const dx = nextFlight.targetRootPos.x - nextFlight.currentRootPos.x;
          const dy = nextFlight.targetRootPos.y - nextFlight.currentRootPos.y;
          const dz = nextFlight.targetRootPos.z - nextFlight.currentRootPos.z;
          const dist = Math.hypot(dx, dy, dz);
          if (dist > 0) {
            const curYaw = Math.atan2(-dx, -dz);
            const curPitch = Math.max(-1.4, Math.min(1.4, Math.atan2(dy, Math.hypot(dx, dz))));
            const tracked = slewAngles(
              state.camera.yaw,
              state.camera.pitch,
              curYaw,
              curPitch,
              Math.min(1, dt * 6),
            );
            state.camera.yaw = tracked.yaw;
            state.camera.pitch = tracked.pitch;
          }
        }

        hud.setCamera(state.camera);
        syncNearbyPhenomena?.(forcedApproach, address);
        hud.setFlight(`${currentDrive.label} · ${describeDistanceM(remToOrbitM)} left`);

        const fxFade =
          remToOrbitM < brakeZoneM ? Math.pow(Math.max(0, remToOrbitM / brakeZoneM), 0.7) : 1;
        flightFx.render(currentDrive.id, accel * fxFade, now / 1000);

        // Rebase silently into the destination coordinate only once physically settled at `endDistM`.
        if (
          nextFlight.arrived ||
          nextFlight.remainingM <= endDistM ||
          remToOrbitM <= endDistM * 0.02
        ) {
          frozenRebaseSpin = true;
          rebasingFlight = true;
          cancelActiveFlightLoop(false, Boolean(approachSys));
          hud.setFlight(null);
          const finalClockS = getEffectiveClockSeconds(localState, nextFlight.elapsedSimS);
          if (localState.t === null) {
            simClockAccumS = finalClockS;
            lastSimClockWallMs = performance.now();
            simClockInitialized = true;
            localFrozenElapsedSimS = 0;
            preserveSimClockOnStart = true;
          } else {
            localFrozenElapsedSimS = nextFlight.elapsedSimS;
            preserveSimClockOnStart = false;
          }
          const clock = advanceClock(localState, nextFlight.elapsedSimS);
          clearPendingMask();

          const relX = nextFlight.currentRootPos.x - nextFlight.targetRootPos.x;
          const relY = nextFlight.currentRootPos.y - nextFlight.targetRootPos.y;
          const relZ = nextFlight.currentRootPos.z - nextFlight.targetRootPos.z;
          const relDist = Math.hypot(relX, relY, relZ);
          const destIsGalaxy = Boolean(
            isV2Address(address) &&
              v2KindOf(address) === 'intergalactic' &&
              classifyIntergalactic(state.seed, address) === 'galaxy',
          );
          const departingDiffGalaxy = Boolean(
            destIsGalaxy && (!currentObj || !sameAddress(currentObj, address)),
          );
          if (departingDiffGalaxy) {
            spinAccumS = 0;
            lastSpinWallMs = performance.now();
            pendingStarFadeInS = 0.4;
          } else {
            pendingStarFadeInS = 0;
          }
          let arrivedCam: Camera = arrivalCam;
          if (targetDesc || approachSys || destIsGalaxy) {
            const destOrigin = destIsGalaxy
              ? galaxyCentreOffsetV2(galaxyRecipe(state.seed, address))
              : { x: 0, y: 0, z: 0 };
            const destTarget = destIsGalaxy
              ? { ...destOrigin }
              : { ...arrivalCam.target };
            const clampScale =
              relDist > 1e-6 && (relDist < endDistM * 0.25 || relDist > endDistM * 4)
                ? endDistM / relDist
                : 1;
            const cx = relDist > 1e-6 ? relX * clampScale : 0;
            const cy = relDist > 1e-6 ? relY * clampScale : 0;
            const cz = relDist > 1e-6 ? relZ * clampScale : endDistM;
            const arrivedOrbit = orbitParams({
              x: destOrigin.x + cx,
              y: destOrigin.y + cy,
              z: destOrigin.z + cz,
              yaw: localState.camera.yaw,
              pitch: localState.camera.pitch,
              target: destTarget,
            });
            arrivedCam = orbitTo(arrivedOrbit.yaw, arrivedOrbit.pitch, arrivedOrbit.distance, destTarget);
          }
          const next: UrlState = {
            ...localState,
            address: nextFlight.to,
            from: localState.address,
            t: clock.ok ? clock.t : localState.t,
            epochMs: clock.ok ? clock.epochMs : localState.epochMs,
            camera: arrivedCam,
            cameraExplicit: true,
            focus: null,
          };
          writeUrl(next);
          void start();
          return;
        }
        activeFlight.rafId = requestAnimationFrame(tick);
      };

      activeFlight = {
        state: initialFlight,
        originRootPos: {
          x: renderOrigin.x + currentNodeOffset.x,
          y: renderOrigin.y + currentNodeOffset.y,
          z: renderOrigin.z + currentNodeOffset.z,
        },
        rafId: requestAnimationFrame(tick),
        lastAt: performance.now(),
        elapsedWallS: 0,
        startYaw,
        startPitch,
        targetYaw,
        targetPitch,
        simScale,
      };
      const remStart = Math.max(0, initialFlight.remainingM - endDistM);
      hud.setFlight(`${drive.label} · aligning · ${describeDistanceM(remStart)}`);
    };

    const navigateToDestination = async (address: Address, instantJump: boolean): Promise<void> => {
      if (disposed || attempt !== bootGeneration) return;
      if (sameAddress(state.address, address)) {
        hud.notice('already at destination');
        return;
      }
      preloadDestinationVolume(state.seed, address);
      const alreadyCached =
        Boolean(ACTIVE_WORLD_CACHE.intergalacticByAddress(address)) ||
        Boolean(ACTIVE_WORLD_CACHE.nodeByAddr(address)) ||
        Boolean(DEFAULT_CATALOG_REGISTRY.nodeByAddress(address));
      if (!alreadyCached) {
        await prefetchWorldDestination(address);
      } else {
        void prefetchWorldDestination(address);
      }
      if (disposed || attempt !== bootGeneration) return;
      if (instantJump) {
        clearSystemFocusHook?.();
        preserveSimClockOnStart = false;
        frozenRebaseSpin = false;
        rebasingFlight = false;
        cancelActiveFlightLoop();
        hud.setFlight(null);
        commitTravel(formatAddress(address), 'wormhole', 0, null);
        return;
      }
      engageTravel(address);
    };

    const hud = mountHud(
      state,
      parsed.issues,
      {
        zoomOut: (depth) => {
          cancelActiveFlightLoop();
          commitZoomOut(depth);
        },
        travelTo: (address) => {
          void navigateToDestination(address, false);
        },
        jumpTo: (address) => {
          void navigateToDestination(address, true);
        },
        searchUniverse: (query, opts) => searchUniverse(query, opts),
        selectDrive: (driveId) => {
          if (driveManualOverride && selectedDriveId === driveId && !activeFlight) {
            driveManualOverride = false;
            notice('drive: auto (by distance)');
            return;
          }
          driveManualOverride = true;
          selectedDriveId = driveId;
          hud.setDrives(driveOptions, selectedDriveId);
          if (activeFlight) {
            const nextDrive = DEFAULT_DRIVE_REGISTRY.get(driveId);
            if (nextDrive && !nextDrive.interruptible) {
              const dest = activeFlight.state.to;
              cancelActiveFlightLoop();
              hud.setFlight(null);
              commitTravel(formatAddress(dest), nextDrive.legacyMethod);
            } else if (nextDrive) {
              activeFlight.state = changeFlightDrive(activeFlight.state, nextDrive);
              notice(`drive shifted → ${nextDrive.label}`);
            }
          }
        },
        selectTimeScale: (scale) => {
          if (scale === 0) {
            timeScale = 0;
            syncTimeScaleHud?.();
            notice('time paused');
            return;
          }
          lastNonZeroTimeScale = scale;
          timeScale = scale;
          if (state.t !== null) {
            resumeStarRotationFrom(state.t);
            state.t = null;
            simClockInitialized = false;
            persist();
          }
          syncTimeScaleHud?.();
          notice(`time speed: ${formatTimeScaleLabel(scale)}`);
        },
        selectSystemBody: (bodyId) => {
          focusBodyHook?.(bodyId);
        },
        selectOrbitScaleMode: (mode) => {
          setOrbitScaleModeHook?.(mode);
        },
        stopFlight: () => {
          interruptActiveFlight();
        },
        onToggleCollapse: (nextCollapsed) => {
          hudCollapsed = nextCollapsed;
          try {
            localStorage.setItem('cairn:hud-collapsed', nextCollapsed ? '1' : '0');
          } catch {
            // Ignore private-browsing storage errors.
          }
        },
      },
      travelMask?.departureAddress,
    );
    syncTimeScaleHud = () => {
      const paused = state.t !== null || timeScale === 0;
      hud.setTimeScales?.(TIME_SCALE_OPTIONS, paused ? 0 : timeScale);
    };
    hud.setDrives(driveOptions, selectedDriveId);
    syncTimeScaleHud();
    hud.setCollapsed?.(hudCollapsed);
    notice = (text) => hud.notice(text);
    clearFlightHud = () => hud.setFlight(null);
    hud.setStatus(retirePrevious ? 'ready' : 'loading universe catalogs');

    // The probe is a debug scene, so it is built once at boot: its marker offsets never change.
    const probe = state.precision ? createPrecisionProbe() : null;

    const v2Mode = isV2Address(state.address);
    const v2Obj = v2Mode ? v2ObjectOf(state.address) : null;
    if (!probe) {
      const hydrationKey =
        v2Mode && v2Obj
          ? `${formatAddress(v2Obj)}|${v2Obj.levels[0] ?? 0},${v2Obj.levels[1] ?? 0},${v2Obj.levels[2] ?? 0}`
          : 'v1-root';
      const skipGalaxyHydration = Boolean(retirePrevious && lastHydratedGalaxyKey === hydrationKey);

      if (!skipGalaxyHydration) {
        cachedBaseGalaxy = null;
        await Promise.all([
          DEFAULT_CATALOG_REGISTRY.loadIntergalacticCatalog(),
          initWorldStore(),
        ]);
        if (v2Mode && v2Obj) {
          const objCell = {
            cx: v2Obj.levels[0] ?? 0,
            cy: v2Obj.levels[1] ?? 0,
            cz: v2Obj.levels[2] ?? 0,
          };
          await Promise.all([
            DEFAULT_CATALOG_REGISTRY.loadGalaxyCatalog(v2Obj),
            hydrateWorldForGalaxy(v2Obj, objCell),
          ]);
        } else {
          await hydrateWorldForGalaxy(null, { cx: 0, cy: 0, cz: 0 });
        }
        lastHydratedGalaxyKey = hydrationKey;
      }

      if (v2Mode && v2Obj) {
        const destKnown =
          Boolean(ACTIVE_WORLD_CACHE.nodeByAddr(state.address)) ||
          Boolean(ACTIVE_WORLD_CACHE.intergalacticByAddress(state.address)) ||
          Boolean(DEFAULT_CATALOG_REGISTRY.nodeByAddress(state.address));
        if (!destKnown) {
          await prefetchWorldDestination(state.address);
        } else {
          void prefetchWorldDestination(state.address);
        }
      }
      hud.setSearchRegions?.(
        ACTIVE_WORLD_CACHE.listRegions().map((r) => ({ id: r.id, name: r.name })),
      );
      if (disposed || attempt !== bootGeneration) {
        throw new Error('App was superseded while loading universe data.');
      }
    }

    hud.setStatus(retirePrevious ? 'ready' : 'acquiring GPU device');

    // The system is resolved from the address alone (ADR-0005): an authored node (spec §3.6) wins,
    // otherwise catalog/generator does. A shared link reproduces any layer cleanly.
    const v2IsGalaxy = Boolean(v2Obj && classifyIntergalactic(state.seed, v2Obj) === 'galaxy');
    const phenomenon = !probe && v2Mode ? resolveV2Phenomenon(state.seed, state.address) : null;
    const isRogueStarFocal = Boolean(phenomenon && phenomenon.kind === 'rogue-star');
    const rendererPhenomenon = isRogueStarFocal ? null : phenomenon;
    const systemAllowed = v2Mode
      ? v2KindOf(state.address) === 'node' && classifyNode(state.seed, state.address) === 'star-system'
      : hasSystemScene(state.address);

    const system = probe
      ? null
      : isRogueStarFocal
        ? resolveRogueStarSystem(state.seed, state.address)
        : systemAllowed
          ? resolveSystem(state.seed, state.address)
          : null;
    const v2Recipe: GalaxyRecipe | null =
      !probe && v2Obj && v2IsGalaxy ? galaxyRecipe(state.seed, v2Obj) : null;
    // Lock stars to the co-moving galactic frame inside star systems & phenomena so interior or
    // background stars never drift away when warping time speed (`1yr/s` etc.).
    const galaxySpinActive = Boolean(v2Recipe && !system && !phenomenon);
    const getGalaxySpinTimeS = (): number =>
      galaxySpinActive ? getVisualSpinTimeS(state.t === null) : 0;
    let galaxy = !probe
      ? v2Obj
        ? v2IsGalaxy
          ? (() => {
              const cacheKey = `${state.seed}|${formatAddress(v2Obj)}|${GALAXY_TIER}|${ACTIVE_WORLD_CACHE.listRegions().length}`;
              if (cachedBaseGalaxy?.key === cacheKey) {
                return cachedBaseGalaxy.galaxy;
              }
              const built = mergeGalaxyExternalNodes(
                generateGalaxyV2(state.seed, v2Obj, GALAXY_TIER),
                v2Obj,
                state.seed,
              );
              cachedBaseGalaxy = { key: cacheKey, galaxy: built };
              return built;
            })()
          : null
        : state.address.levels.length >= GALAXY_DEPTH
          ? generateGalaxy(state.seed, state.address, GALAXY_TIER)
          : null
      : null;

    // Populate star-forming nebula interiors with nascent protostars, OB clusters, and
    // addressable Points of Interest so nebulae feel alive and explorable rather than empty gas.
    const activeParentNebula: Address | null =
      v2Mode && v2KindOf(state.address) === 'body'
        ? (() => {
            const parent = v2NodeOf(state.address);
            return parent && classifyNode(state.seed, parent) === 'nebula' ? parent : null;
          })()
        : null;
    if (v2Mode && v2Obj && galaxy) {
      const activeNebulaAddr =
        v2KindOf(state.address) === 'node' && classifyNode(state.seed, state.address) === 'nebula'
          ? state.address
          : activeParentNebula;

      let baseOrigin = { x: 0, y: 0, z: 0 };
      const anchorLookup = activeNebulaAddr ?? state.address;
      if (!sameAddress(anchorLookup, v2Obj) && !sameAddress(anchorLookup, V2_SOL_ADDRESS)) {
        const anchorStar = galaxy.stars.find((s) => sameAddress(s.address, anchorLookup));
        if (anchorStar) baseOrigin = { x: anchorStar.x, y: anchorStar.y, z: anchorStar.z };
      }

      const targets: GalaxyStar[] = [];
      if (activeNebulaAddr) {
        const activeStar = galaxy.stars.find((s) => sameAddress(s.address, activeNebulaAddr));
        if (activeStar) targets.push(activeStar);
      }

      const maxAttachDistSq = (350 * LY_M) ** 2;
      const nearbyNebulae: Array<{ star: GalaxyStar; distSq: number }> = [];
      for (let i = 1; i < galaxy.stars.length; i += 1) {
        const star = galaxy.stars[i]!;
        if (activeNebulaAddr && sameAddress(star.address, activeNebulaAddr)) continue;
        if (classifyNode(state.seed, star.address) !== 'nebula') continue;
        const dx = star.x - baseOrigin.x;
        const dy = star.y - baseOrigin.y;
        const dz = star.z - baseOrigin.z;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq <= maxAttachDistSq) {
          nearbyNebulae.push({ star, distSq });
        }
      }
      nearbyNebulae.sort((a, b) => a.distSq - b.distSq);
      for (let i = 0; i < nearbyNebulae.length && targets.length < 3; i += 1) {
        targets.push(nearbyNebulae[i]!.star);
      }

      const extraStars: GalaxyStar[] = [];
      for (const nebStar of targets) {
        if (extraStars.length >= GALAXY_EXTRA_STAR_HEADROOM) break;
        const interior = generateNebulaInterior(state.seed, nebStar.address);
        if (!interior.starForming && !(activeNebulaAddr && sameAddress(nebStar.address, activeNebulaAddr))) {
          continue;
        }
        for (const poi of interior.pois) {
          if (extraStars.length >= GALAXY_EXTRA_STAR_HEADROOM) break;
          extraStars.push({
            address: poi.address,
            x: nebStar.x + poi.offsetM.x,
            y: nebStar.y + poi.offsetM.y,
            z: nebStar.z + poi.offsetM.z,
            brightness: poi.brightness,
            color: poi.color,
            size: poi.size,
            home: false,
          });
        }
        const isFocalActiveNebula = Boolean(
          activeNebulaAddr && sameAddress(nebStar.address, activeNebulaAddr),
        );
        if (!isFocalActiveNebula) {
          for (const amb of interior.ambientStars) {
            if (extraStars.length >= GALAXY_EXTRA_STAR_HEADROOM) break;
            extraStars.push({
              address: nebStar.address,
              x: nebStar.x + amb.offsetM.x,
              y: nebStar.y + amb.offsetM.y,
              z: nebStar.z + amb.offsetM.z,
              brightness: amb.brightness,
              color: amb.color,
              size: amb.size,
              home: false,
              ambient: true,
            });
          }
        }
      }
      if (extraStars.length > 0) {
        galaxy = { ...galaxy, stars: [...galaxy.stars, ...extraStars] };
      }
    }
    currentGalaxy = galaxy;
    if (phenomenon) currentSceneDescription = `${phenomenon.name} · ${phenomenon.subtitle}`;
    else if (system) currentSceneDescription = describeSystem(system);
    else if (galaxy) {
      currentSceneDescription = v2Recipe
        ? `${v2Recipe.morphology} galaxy · ×1 real`
        : 'one galaxy · ×1 real';
    }
    hud.setScene(currentSceneDescription);

    // Resolve the camera's node offset inside the active galaxy so background stars, nearby
    // flyby phenomena, and screen-space node picking all agree on true coordinates.
    let nodeOffsetM = { x: 0, y: 0, z: 0 };
    if (
      v2Mode &&
      v2Obj &&
      !sameAddress(state.address, v2Obj) &&
      !sameAddress(state.address, V2_SOL_ADDRESS) &&
      galaxy
    ) {
      const curStar = galaxy.stars.find((s) => sameAddress(s.address, state.address));
      if (curStar) {
        if (v2Recipe && galaxySpinActive) {
          const spinTimeS = getGalaxySpinTimeS();
          const pos = rotateGalacticPosition(
            curStar,
            galaxy.centre,
            galaxyDiscBasis(v2Recipe.orientation).normal,
            galaxy.radius,
            spinTimeS,
          );
          nodeOffsetM = { x: pos.x, y: pos.y, z: pos.z };
        } else {
          nodeOffsetM = { x: curStar.x, y: curStar.y, z: curStar.z };
        }
      }
    }

    // Index non-star phenomena in this galaxy so objects along any flight path materialize and
    // grow naturally as we fly past them.
    interface IndexedPhenomenon {
      readonly address: Address;
      readonly kind: NodeKind;
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly landmark?: boolean;
      readonly curated?: boolean;
      readonly radiusM?: number;
      desc?: V2PhenomenonDescriptor | null;
    }
    const rawGalaxyPhenomena: IndexedPhenomenon[] = [];
    const phenomBasis = v2Recipe ? galaxyDiscBasis(v2Recipe.orientation) : null;
    if (v2Mode && galaxy) {
      const invGalR = galaxy.radius > 0 ? 1 / galaxy.radius : 0;
      const gcx = galaxy.centre.x;
      const gcy = galaxy.centre.y;
      const gcz = galaxy.centre.z;
      const maxAxialNorm = v2Recipe ? Math.max(0.06, v2Recipe.diskThicknessFraction * 1.4) : 0.1;

      for (let i = 1; i < galaxy.stars.length; i += 1) {
        const star = galaxy.stars[i]!;
        if (star.ambient || v2KindOf(star.address) === 'body') continue;
        if (sameAddress(star.address, state.address)) continue;
        const kind = classifyNode(state.seed, star.address);
        if (kind === 'star-system') continue;
        const isLandmark =
          Boolean(star.landmark) ||
          Boolean(activeParentNebula && sameAddress(star.address, activeParentNebula));
        const authoredMeta = isLandmark ? ACTIVE_WORLD_CACHE.nodeByAddr(star.address) : null;
        const isCurated = isLandmark && authoredMeta?.packId !== 'openngc';
        const landmarkRadiusM =
          isLandmark && kind === 'nebula' ? nebulaRecipe(state.seed, star.address).radiusM : undefined;

        // Gate procedural nebulae to spiral-arm / ring dust corridors outside the central bulge
        // so galaxies never show scattered polka-dot nebula blobs across cores or halos.
        if (kind === 'nebula' && !isLandmark && v2Recipe && phenomBasis && invGalR > 0) {
          const rx = star.x - gcx;
          const ry = star.y - gcy;
          const rz = star.z - gcz;
          const axial = rx * phenomBasis.normal.x + ry * phenomBasis.normal.y + rz * phenomBasis.normal.z;
          const axialNorm = Math.abs(axial) * invGalR;
          if (axialNorm > maxAxialNorm) continue;
          const u = rx * phenomBasis.u.x + ry * phenomBasis.u.y + rz * phenomBasis.u.z;
          const v = rx * phenomBasis.v.x + ry * phenomBasis.v.y + rz * phenomBasis.v.z;
          const rNorm = Math.hypot(u, v) * invGalR;
          if (rNorm < 0.22) continue;
          if (v2Recipe.morphology === 'ring') {
            if (Math.abs(rNorm - 0.58) > 0.20) continue;
          } else if (
            v2Recipe.armCount >= 2 &&
            (v2Recipe.morphology === 'spiral' || v2Recipe.morphology === 'barred-spiral')
          ) {
            const theta = Math.atan2(v, u);
            const armPhase =
              0.5 +
              0.5 *
                Math.cos(
                  (theta - Math.log(Math.max(rNorm, 0.045)) * v2Recipe.spiralPitch) *
                    v2Recipe.armCount,
                );
            if (armPhase <= 0.58) continue;
          }
        }

        rawGalaxyPhenomena.push({
          address: star.address,
          kind,
          x: star.x,
          y: star.y,
          z: star.z,
          landmark: isLandmark,
          curated: isCurated,
          radiusM: landmarkRadiusM,
        });
      }
    }
    const galaxyPhenomena = deduplicateStaticNebulae(rawGalaxyPhenomena, 260 * LY_M);

    const phenomCount = galaxyPhenomena.length;
    const phenomDiscNormal = v2Recipe ? galaxyDiscBasis(v2Recipe.orientation).normal : null;
    const phenomAxial = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomRPerp = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomRingCx = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomRingCy = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomRingCz = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomPx = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomPy = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomPz = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomCx = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomCy = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomCz = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;
    const phenomOmega = phenomDiscNormal && galaxy ? new Float64Array(phenomCount) : null;

    if (
      phenomDiscNormal &&
      galaxy &&
      phenomAxial &&
      phenomRPerp &&
      phenomRingCx &&
      phenomRingCy &&
      phenomRingCz &&
      phenomPx &&
      phenomPy &&
      phenomPz &&
      phenomCx &&
      phenomCy &&
      phenomCz &&
      phenomOmega
    ) {
      const nx = phenomDiscNormal.x;
      const ny = phenomDiscNormal.y;
      const nz = phenomDiscNormal.z;
      const gcx = galaxy.centre.x;
      const gcy = galaxy.centre.y;
      const gcz = galaxy.centre.z;
      const invR = galaxy.radius > 0 ? 1 / galaxy.radius : 0;

      for (let i = 0; i < phenomCount; i += 1) {
        const entry = galaxyPhenomena[i]!;
        const rx = entry.x - gcx;
        const ry = entry.y - gcy;
        const rz = entry.z - gcz;
        const axial = rx * nx + ry * ny + rz * nz;
        const px = rx - nx * axial;
        const py = ry - ny * axial;
        const pz = rz - nz * axial;
        const rPerp = Math.sqrt(px * px + py * py + pz * pz);
        const rNorm = rPerp * invR;

        phenomAxial[i] = axial;
        phenomRPerp[i] = rPerp;
        phenomRingCx[i] = gcx + nx * axial;
        phenomRingCy[i] = gcy + ny * axial;
        phenomRingCz[i] = gcz + nz * axial;
        phenomPx[i] = px;
        phenomPy[i] = py;
        phenomPz[i] = pz;
        phenomCx[i] = ny * pz - nz * py;
        phenomCy[i] = nz * px - nx * pz;
        phenomCz[i] = nx * py - ny * px;
        phenomOmega[i] = rNorm < 1e-5 || invR <= 0 ? 0 : galacticAngularVelocity(rNorm);
      }
    }

    const perfTracker = createPerfTracker();
    currentPerfTracker = perfTracker;

    let hasSyncedOnce = false;
    let lastSyncAnchorX = 0;
    let lastSyncAnchorY = 0;
    let lastSyncAnchorZ = 0;
    let lastSyncSpinTimeS = 0;
    let lastSyncForcedAddr: Address | null = null;
    const syncCandidates: Array<{ item: IndexedPhenomenon; distSq: number; rx: number; ry: number; rz: number }> = [];

    syncNearbyPhenomena = (
      forced: ApproachPhenomenon | null = null,
      forcedAddress: Address | null = null,
    ): void => {
      const activeRenderer = renderer;
      if (!activeRenderer?.setNearbyPhenomena) return;
      if (!v2Mode || !galaxy || phenomCount === 0) {
        currentPickablePhenomena = [];
        activeRenderer.setNearbyPhenomena(forced ? [forced] : []);
        return;
      }

      const anchorX = nodeOffsetM.x + state.camera.x;
      const anchorY = nodeOffsetM.y + state.camera.y;
      const anchorZ = nodeOffsetM.z + state.camera.z;
      const spinTimeS = getGalaxySpinTimeS();

      if (
        forced === null &&
        !activeFlight &&
        hasSyncedOnce &&
        forcedAddress === lastSyncForcedAddr &&
        anchorX === lastSyncAnchorX &&
        anchorY === lastSyncAnchorY &&
        anchorZ === lastSyncAnchorZ &&
        Math.abs(spinTimeS - lastSyncSpinTimeS) < (galaxySpinActive ? 0.25 : 2.0)
      ) {
        return;
      }

      const syncStart = performance.now();
      const maxFlybyM = 4_200 * LY_M;
      const maxFlybySq = maxFlybyM * maxFlybyM;
      const spinActive = Boolean(v2Recipe && phenomDiscNormal && spinTimeS !== 0 && phenomOmega);

      syncCandidates.length = 0;

      if (spinActive && phenomDiscNormal && phenomAxial && phenomRPerp && phenomRingCx && phenomRingCy && phenomRingCz && phenomPx && phenomPy && phenomPz && phenomCx && phenomCy && phenomCz && phenomOmega) {
        const arx = anchorX - galaxy.centre.x;
        const ary = anchorY - galaxy.centre.y;
        const arz = anchorZ - galaxy.centre.z;
        const anchorAxial = arx * phenomDiscNormal.x + ary * phenomDiscNormal.y + arz * phenomDiscNormal.z;
        const apx = arx - phenomDiscNormal.x * anchorAxial;
        const apy = ary - phenomDiscNormal.y * anchorAxial;
        const apz = arz - phenomDiscNormal.z * anchorAxial;
        const anchorRPerp = Math.sqrt(apx * apx + apy * apy + apz * apz);

        for (let i = 0; i < phenomCount; i += 1) {
          if (Math.abs(phenomAxial[i]! - anchorAxial) > maxFlybyM) continue;
          if (Math.abs(phenomRPerp[i]! - anchorRPerp) > maxFlybyM) continue;
          const entry = galaxyPhenomena[i]!;
          if (forcedAddress && sameAddress(entry.address, forcedAddress)) continue;

          let rx = entry.x;
          let ry = entry.y;
          let rz = entry.z;
          const w = phenomOmega[i]!;
          if (w !== 0) {
            const angle = w * spinTimeS;
            const c = Math.cos(angle);
            const s = Math.sin(angle);
            rx = phenomRingCx[i]! + phenomPx[i]! * c + phenomCx[i]! * s;
            ry = phenomRingCy[i]! + phenomPy[i]! * c + phenomCy[i]! * s;
            rz = phenomRingCz[i]! + phenomPz[i]! * c + phenomCz[i]! * s;
          }

          const dx = rx - anchorX;
          const dy = ry - anchorY;
          const dz = rz - anchorZ;
          if (dx > maxFlybyM || dx < -maxFlybyM || dy > maxFlybyM || dy < -maxFlybyM || dz > maxFlybyM || dz < -maxFlybyM) {
            continue;
          }
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq <= maxFlybySq) {
            syncCandidates.push({ item: entry, distSq, rx, ry, rz });
          }
        }
      } else {
        for (let i = 0; i < phenomCount; i += 1) {
          const entry = galaxyPhenomena[i]!;
          if (forcedAddress && sameAddress(entry.address, forcedAddress)) continue;
          const dx = entry.x - anchorX;
          const dy = entry.y - anchorY;
          const dz = entry.z - anchorZ;
          if (dx > maxFlybyM || dx < -maxFlybyM || dy > maxFlybyM || dy < -maxFlybyM || dz > maxFlybyM || dz < -maxFlybyM) {
            continue;
          }
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq <= maxFlybySq) {
            syncCandidates.push({ item: entry, distSq, rx: entry.x, ry: entry.y, rz: entry.z });
          }
        }
      }

      syncCandidates.sort((a, b) => a.distSq - b.distSq);

      const out: ApproachPhenomenon[] = [];
      const pickable: PickablePhenomenon[] = [];
      if (forced) out.push(forced);
      const maxExtra = 128;
      let truncatedDistM: number | null = null;
      const accepted: Array<{
        desc: V2PhenomenonDescriptor;
        item: IndexedPhenomenon;
        offsetM: { x: number; y: number; z: number };
      }> = [];
      for (let i = 0; i < syncCandidates.length; i += 1) {
        const c = syncCandidates[i]!;
        if (c.item.desc === undefined) {
          c.item.desc = resolveV2Phenomenon(state.seed, c.item.address);
        }
        const desc = c.item.desc;
        if (!desc) continue;
        const distM = Math.sqrt(c.distSq);
        if (distM >= Math.min(phenomenonMaxVisibleDistM(desc), maxFlybyM)) continue;
        if (accepted.length >= maxExtra) {
          truncatedDistM = distM;
          break;
        }
        accepted.push({
          desc,
          item: c.item,
          offsetM: {
            x: c.rx - nodeOffsetM.x,
            y: c.ry - nodeOffsetM.y,
            z: c.rz - nodeOffsetM.z,
          },
        });
      }
      const poolHorizonM =
        truncatedDistM !== null ? Math.min(maxFlybyM, truncatedDistM) : maxFlybyM;
      for (let i = 0; i < accepted.length; i += 1) {
        const entry = accepted[i]!;
        const isEnclosingNebula = Boolean(
          activeParentNebula && sameAddress(entry.item.address, activeParentNebula),
        );
        out.push({
          desc: entry.desc,
          offsetM: entry.offsetM,
          unrotatedPosM: { x: entry.item.x, y: entry.item.y, z: entry.item.z },
          ...(isEnclosingNebula ? { alwaysVisible: true } : { maxVisibleDistM: poolHorizonM }),
        });
        pickable.push({
          address: entry.desc.address,
          kind: entry.item.kind,
          name: entry.desc.name,
          subtitle: entry.desc.subtitle,
          offsetM: entry.offsetM,
          radiusM: entry.desc.radiusM,
        });
      }
      currentPickablePhenomena = pickable;
      activeRenderer.setNearbyPhenomena(out);
      hasSyncedOnce = true;
      lastSyncAnchorX = anchorX;
      lastSyncAnchorY = anchorY;
      lastSyncAnchorZ = anchorZ;
      lastSyncSpinTimeS = spinTimeS;
      lastSyncForcedAddr = forcedAddress;
      perfTracker.recordSyncPhenomena(performance.now() - syncStart);
    };

    // A camera at the origin is inside the star. When the URL did not name one, the scene picks a
    // framing that shows what is there and writes it back to the URL. The precision probe is
    // exempt: its camera is part of the negative control and must stay exactly as the link set it.
    if (!state.cameraExplicit && !probe) {
      const framing = openingCamera(
        state.seed,
        state.address,
        system,
        phenomenon,
        state.focus ?? null,
        getEffectiveClockSeconds(state),
      );
      if (framing) {
        state.camera = framing;
        state.cameraExplicit = true;
      }
    }

    // The compass is built from the population the picture already draws, so an anchor is a light
    // you can see (ADR-0011) and the search costs one pass over an array that exists anyway. The
    // `from` pin is appended only when the link carried one and it is not the place itself.
    currentCompass = v2Mode || galaxy ? compassEntries(galaxy, state.address, state.from) : [];
    if (currentCompass.length > 0) hud.setCompass(currentCompass);

    gpu = await initDevice();
    if (disposed || attempt !== bootGeneration) {
      throw new Error('App was superseded while acquiring the GPU device.');
    }
    const activeGpu = gpu;
    hud.setGpu(activeGpu);
    hud.setStatus(retirePrevious ? 'ready' : 'creating pipeline');

    const validSnapshot =
      travelMask?.snapshot && travelMask.snapshot.deviceId === activeGpu.deviceId
        ? travelMask.snapshot
        : null;
    if (travelMask?.snapshot && !validSnapshot) {
      travelMask.snapshot.texture.destroy();
    }

    const context = canvas.getContext('webgpu');
    if (!context) throw new Error('Could not get a WebGPU context from the canvas.');

    const format = navigator.gpu.getPreferredCanvasFormat();

    const hudEl = document.getElementById('hud');
    const syncHudPerf = (stats: PerfSnapshot): void => {
      hudEl?.setAttribute('data-perf', JSON.stringify(stats));
    };

    const starFadeInS = pendingStarFadeInS;
    pendingStarFadeInS = 0;

    const created = await createRenderer({
      device: activeGpu.device,
      deviceId: activeGpu.deviceId,
      hasTimestampQuery: activeGpu.hasTimestampQuery,
      perfTracker,
      context,
      format,
      canvas,
      seed: state.seed,
      camera: state.camera,
      system,
      galaxy,
      galaxyAddress: !v2Mode && galaxy ? galaxyAddressOf(state.address) : null,
      v2GalaxyAddress: v2Obj,
      v2GalaxyRecipe: v2Recipe,
      nodeOffsetM,
      phenomenon: rendererPhenomenon,
      galaxyTier: GALAXY_TIER,
      precision: probe,
      precisionMode: state.precision ?? 'fixed',
      orbitScaleMode,
      travelMask: travelMask
        ? {
            method: travelMask.method,
            departure: validSnapshot,
            onMidpoint: () => hud.setAddress(state.address),
          }
        : null,
      getTime: () =>
        getEffectiveClockSeconds(
          localState,
          activeFlight ? activeFlight.state.elapsedSimS : localFrozenElapsedSimS,
        ),
      getSpinTime: () => getVisualSpinTimeS(localState.t === null && !frozenRebaseSpin),
      getStarActivityTime: () =>
        localState.t !== null
          ? (starRotFrozenS ?? localState.t)
          : getStarRotationTimeS(!frozenRebaseSpin),
      getStarFluidTime: () =>
        localState.t !== null
          ? wrapSpinTimeS(localState.t)
          : getVisualSpinTimeS(!frozenRebaseSpin),
      galaxySpinEnabled: galaxySpinActive,
      galaxyStarFadeInS: starFadeInS,
      onReadyToPresent: () => {
        frozenRebaseSpin = false;
        rebasingFlight = false;
        retireNow();
        if (
          !configuredCanvas ||
          configuredCanvas.context !== context ||
          configuredCanvas.device !== activeGpu.device ||
          configuredCanvas.format !== format
        ) {
          context.configure({ device: activeGpu.device, format, alphaMode: 'opaque' });
          configuredCanvas = { context, device: activeGpu.device, format };
        }
      },
      onFirstFrame: () => {
        ready = true;
        hud.setStatus('ready');
        syncHudPerf(created.perfStats());
        if (probe) hud.setPrecision(created.precisionReport(), state.precision);
      },
      onStats: (stats) => {
        if (galaxySpinActive && !activeFlight) {
          syncNearbyPhenomena?.(null, null);
        }
        hud.setFps(stats.fps);
        hud.setClock(stats.time, state.t !== null || timeScale === 0);
        syncHudPerf(created.perfStats());
        diagnosticsPanel?.setFpsBadge(stats.fps);
        // The probe's pixel spread depends on the canvas size, so it is refreshed with the
        // stats rather than set once: a resized window must not keep showing the old number.
        if (probe) hud.setPrecision(created.precisionReport(), state.precision);

        // Issue 04 D8: the existing scene row carries the galaxy factor; there is no second
        // disclaimer and no new panel. Positions are never scaled, so the galaxy reads `×1 real`;
        // the only distortion is traversal, and it is printed where it is active.
        //
        // The scene row states *where you are*, so it keys off `identity` (are we at galaxy scale?)
        // rather than `lod`. `lod` also folds in the disc's inclination; a straight zoom-out from
        // the default view is edge-on, and it would leave the row reading "K-type · 9 planets" at
        // 45 000 ly while the whole galaxy fills the frame.
        const identity = created.galaxyFrame()?.identity ?? 0;
        let sceneText = currentSceneDescription;
        if (phenomenon) {
          sceneText = `${phenomenon.name} · ${phenomenon.subtitle}`;
        } else if (system) {
          // The zoom rate follows the orbit distance (eye to target), not the eye's distance from
          // the frame origin: after a pan both move together, so the wheel keeps its feel.
          const distance = orbitDistance(state.camera);
          const boost = notchFactor(distance, WHEEL_BASE) / WHEEL_BASE;
          if (identity > 0.5) {
            sceneText = 'one galaxy · ×1 real';
          } else if (boost > 1.02) {
            sceneText = `${describeSystem(system)} · void ×${boost.toFixed(1)}`;
          } else {
            sceneText = describeSystem(system);
          }
        } else if (galaxy) {
          // No star at this rung: the galaxy is the whole scene (see `hasSystemScene`). It reads
          // the same as the zoom-out row, because it is the same picture and the same claim.
          if (v2Recipe) {
            sceneText =
              identity > 0.5
                ? `${v2Recipe.morphology} galaxy · ×1 real`
                : `inside ${v2Recipe.morphology} galaxy · ×1 real`;
          } else {
            sceneText = identity > 0.5 ? 'one galaxy · ×1 real' : 'inside one galaxy · ×1 real';
          }
        }
        currentSceneDescription = sceneText;
        hud.setScene(sceneText);
      },
      onPipeline: (generation, error) => {
        currentShaderError = error;
        hud.setPipeline(generation, error);
      },
      onTierDrop: (tier) => hud.notice(`quality: ${tier} · long frames`),
    });

    maskAdopted = true;

    if (disposed || attempt !== bootGeneration) {
      created.dispose();
      throw new Error('App was superseded while creating the renderer.');
    }
    renderer = created;
    syncNearbyPhenomena?.(null, null);

    if (urlForState(state, location.pathname) !== location.pathname + location.search) {
      persist();
    }

    hud.setCamera(state.camera);
    if (phenomenon) currentSceneDescription = `${phenomenon.name} · ${phenomenon.subtitle}`;
    else if (system) currentSceneDescription = describeSystem(system);
    else if (galaxy) currentSceneDescription = 'one galaxy · ×1 real';
    hud.setScene(currentSceneDescription);
    currentFlightStatus = null;
    ensureDiagnosticsPanelMounted();

    // Framing controls. They mutate `state.camera` in place, so the renderer (which holds that
    // reference) picks the change up on the next frame. The URL is rewritten only when a gesture
    // settles: browsers rate-limit `history.replaceState`.
    //
    // The controls are attached whenever the address has a scene to frame — a sector's scene is
    // the galaxy, so it gets the same orbit/pan/zoom. The zoom ceiling is the **current galaxy's**
    // own (`galaxyMaxDistanceM(radius)`): a small galaxy's wheel would otherwise retreat four
    // decades past anything it can show, and a large one's ceiling would be inside its own disc.
    const frameScaleM = system
      ? displayScaleM(system)
      : phenomenon
        ? phenomenon.radiusM
        : SYSTEM_EXTENT_M;
    const maxDistanceM = galaxy
      ? galaxyMaxDistanceM(galaxy.radius)
      : phenomenon
        ? phenomenon.radiusM * 40
        : GALAXY_MAX_DISTANCE_M;

    const findSystemBodyMeta = (id: string): { parentId: string | null; moons: readonly { id: string; name: string }[] } | null => {
      if (!system) return null;
      if (id === 'sun') return { parentId: null, moons: [] };
      for (const p of system.planets) {
        if (p.id === id) return { parentId: null, moons: p.moons };
        if (p.moons.some((m) => m.id === id)) return { parentId: p.id, moons: p.moons };
      }
      for (const d of system.dwarfPlanets ?? []) {
        if (d.id === id) return { parentId: null, moons: d.moons };
        if (d.moons.some((m) => m.id === id)) return { parentId: d.id, moons: d.moons };
      }
      for (const c of system.comets ?? []) {
        if (c.id === id) return { parentId: null, moons: [] };
      }
      for (const b of system.belts ?? []) {
        if (b.id === id) return { parentId: null, moons: [] };
        if (id.startsWith(`${b.id}-rock-`)) return { parentId: b.id, moons: [] };
      }
      return null;
    };

    let focusedBodyId: string | null =
      system && state.focus && findSystemBodyMeta(state.focus) ? state.focus : null;
    let focusedBeltAzimuthRad: number | null = null;
    let focusBlend = focusedBodyId ? 1 : 0;
    let focusRafId = 0;
    let focusFly: {
      startAt: number;
      durationMs: number;
      startDist: number;
      targetDist: number;
      startTarget: { x: number; y: number; z: number };
      startFocusBlend: number;
      targetFocusBlend: number;
    } | null = null;

    const syncSystemHud = (): void => {
      if (!system || probe) {
        hud.setSystemBodies?.([], [], null, orbitScaleMode);
        return;
      }
      const starLabel =
        phenomenon?.kind === 'rogue-star'
          ? phenomenon.name
          : v2Mode
            ? v2NodeName(state.seed, state.address, 'star-system')
            : 'Star';
      const bodyOpts: HudSystemBodyOption[] = [
        { id: 'sun', label: starLabel, title: `Focus ${starLabel} (${system.star.class}-type star)`, kind: 'star' },
        ...system.planets.map((p) => ({
          id: p.id,
          label: p.name,
          title: `Focus ${p.name} (${p.class})`,
          kind: 'planet' as const,
        })),
        ...(system.dwarfPlanets ?? []).map((d) => ({
          id: d.id,
          label: d.name,
          title: `Focus dwarf planet ${d.name}`,
          kind: 'dwarf' as const,
        })),
        ...(system.comets ?? []).map((c) => ({
          id: c.id,
          label: c.name,
          title: `Focus comet ${c.name}`,
          kind: 'comet' as const,
        })),
        ...(system.belts ?? []).map((b) => ({
          id: b.id,
          label: b.id === 'main-asteroid-belt' ? 'Asteroid Belt' : b.id === 'jupiter-trojans' ? 'Trojans' : b.name,
          title: `Visit ${b.name}`,
          kind: 'belt' as const,
        })),
      ];
      const activeMeta = focusedBodyId ? findSystemBodyMeta(focusedBodyId) : null;
      const moonOpts: HudSystemBodyOption[] = activeMeta
        ? activeMeta.moons.map((m) => ({
            id: m.id,
            label: m.name,
            title: `Focus moon ${m.name}`,
            kind: 'moon' as const,
          }))
        : [];
      hud.setSystemBodies?.(bodyOpts, moonOpts, focusedBodyId, orbitScaleMode);
    };

    const stepFocusLoop = (now: number): void => {
      focusRafId = 0;
      if (disposed || attempt !== bootGeneration || !system || activeFlight !== null) return;
      const timeNow = getEffectiveClockSeconds(state);

      if (focusFly !== null) {
        const u = Math.min(1, Math.max(0, (now - focusFly.startAt) / focusFly.durationMs));
        const ease = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
        focusBlend =
          focusFly.startFocusBlend + (focusFly.targetFocusBlend - focusFly.startFocusBlend) * ease;
        const goalTarget = focusedBodyId
          ? (focusedBodyWorldPositionM(system, focusedBodyId, timeNow, {
              orbitScaleMode,
              focusedBodyId,
              focusBlend,
              beltAzimuthRad: focusedBeltAzimuthRad,
            }) ?? { x: 0, y: 0, z: 0 })
          : { x: 0, y: 0, z: 0 };
        const curTarget = {
          x: focusFly.startTarget.x + (goalTarget.x - focusFly.startTarget.x) * ease,
          y: focusFly.startTarget.y + (goalTarget.y - focusFly.startTarget.y) * ease,
          z: focusFly.startTarget.z + (goalTarget.z - focusFly.startTarget.z) * ease,
        };
        const curDist = Math.exp(
          Math.log(Math.max(1, focusFly.startDist)) * (1 - ease) +
            Math.log(Math.max(1, focusFly.targetDist)) * ease,
        );
        const curParams = orbitParams(state.camera);
        Object.assign(state.camera, orbitTo(curParams.yaw, curParams.pitch, curDist, curTarget));
        created.setSystemViewOptions?.({
          orbitScaleMode,
          focusedBodyId,
          focusBlend,
          beltAzimuthRad: focusedBeltAzimuthRad,
        });
        hud.setCamera(state.camera);
        if (u >= 1) {
          focusFly = null;
          persist();
        }
      } else if (focusedBodyId !== null) {
        focusBlend = 1;
        const goalTarget = focusedBodyWorldPositionM(system, focusedBodyId, timeNow, {
          orbitScaleMode,
          focusedBodyId,
          focusBlend: 1,
          beltAzimuthRad: focusedBeltAzimuthRad,
        });
        if (goalTarget) {
          const curParams = orbitParams(state.camera);
          Object.assign(
            state.camera,
            orbitTo(curParams.yaw, curParams.pitch, curParams.distance, goalTarget),
          );
          created.setSystemViewOptions?.({
            orbitScaleMode,
            focusedBodyId,
            focusBlend: 1,
            beltAzimuthRad: focusedBeltAzimuthRad,
          });
          hud.setCamera(state.camera);
        }
      }

      if (focusFly !== null || focusedBodyId !== null) {
        focusRafId = requestAnimationFrame(stepFocusLoop);
      }
    };

    const ensureFocusLoop = (): void => {
      if (focusRafId === 0 && (focusFly !== null || focusedBodyId !== null)) {
        focusRafId = requestAnimationFrame(stepFocusLoop);
      }
    };

    const focusBody = (nextId: string | null, clickedBeltAzimuthRad?: number): void => {
      if (!system || activeFlight !== null || rebasingFlight) return;
      const valid = nextId !== null && findSystemBodyMeta(nextId) !== null ? nextId : null;
      const timeNow = getEffectiveClockSeconds(state);
      const beltMatch = valid ? (system.belts ?? []).find((b) => b.id === valid) : undefined;
      if (beltMatch && clickedBeltAzimuthRad !== undefined) {
        focusedBeltAzimuthRad =
          clickedBeltAzimuthRad - beltAngularRateRadPerS(beltMatch, system) * timeNow;
      } else if (!valid || (!beltMatch && !valid.includes('-rock-'))) {
        focusedBeltAzimuthRad = null;
      }
      focusedBodyId = valid;
      state.focus = valid;
      persist();
      const curParams = orbitParams(state.camera);
      const targetDist = valid
        ? recommendedFocusDistanceM(system, valid, timeNow, {
            orbitScaleMode,
            beltAzimuthRad: focusedBeltAzimuthRad,
          })
        : orbitDistance(defaultSystemCamera(system));
      focusFly = {
        startAt: performance.now(),
        durationMs: valid ? 650 : 520,
        startDist: curParams.distance,
        targetDist,
        startTarget: { ...curParams.target },
        startFocusBlend: focusBlend,
        targetFocusBlend: valid ? 1 : 0,
      };
      syncSystemHud();
      ensureFocusLoop();
    };

    const setOrbitScaleMode = (mode: OrbitScaleMode): void => {
      orbitScaleMode = mode;
      if (!system) {
        syncSystemHud();
        return;
      }
      const timeNow = getEffectiveClockSeconds(state);
      created.setSystemViewOptions?.({
        orbitScaleMode,
        focusedBodyId,
        focusBlend,
        beltAzimuthRad: focusedBeltAzimuthRad,
      });
      if (focusedBodyId !== null && focusFly === null) {
        const goal = focusedBodyWorldPositionM(system, focusedBodyId, timeNow, {
          orbitScaleMode,
          focusedBodyId,
          focusBlend,
          beltAzimuthRad: focusedBeltAzimuthRad,
        });
        if (goal) {
          const curParams = orbitParams(state.camera);
          Object.assign(state.camera, orbitTo(curParams.yaw, curParams.pitch, curParams.distance, goal));
          hud.setCamera(state.camera);
        }
      }
      syncSystemHud();
      notice(mode === 'true' ? '1:1 true orbital proportions' : 'orrery r^0.46 spacing');
    };

    const clearSystemFocus = (): void => {
      if (focusRafId !== 0) {
        cancelAnimationFrame(focusRafId);
        focusRafId = 0;
      }
      focusFly = null;
      focusedBodyId = null;
      focusedBeltAzimuthRad = null;
      focusBlend = 0;
      state.focus = null;
      created.setSystemViewOptions?.({
        orbitScaleMode,
        focusedBodyId: null,
        focusBlend: 0,
        beltAzimuthRad: null,
      });
      syncSystemHud();
    };

    focusBodyHook = focusBody;
    clearSystemFocusHook = clearSystemFocus;
    setOrbitScaleModeHook = setOrbitScaleMode;
    created.setSystemViewOptions?.({ orbitScaleMode, focusedBodyId, focusBlend });
    syncSystemHud();
    ensureFocusLoop();

    const controls = system || galaxy || phenomenon
      ? attachOrbitControls({
          element: canvas,
          camera: state.camera,
          frameScaleM,
          maxDistanceM,
          getMinDistanceM: () =>
            system
              ? minimumFocusDistanceM(
                  system,
                  focusedBodyId,
                  getEffectiveClockSeconds(state),
                  { orbitScaleMode },
                )
              : phenomenon && (phenomenon.kind === 'nebula' || phenomenon.kind === 'supernova')
                ? 0.006 * frameScaleM
                : 0.08 * frameScaleM,
          onPan: () => {
            if (focusedBodyId !== null || focusFly !== null) {
              focusFly = null;
              focusedBodyId = null;
              focusedBeltAzimuthRad = null;
              focusBlend = 0;
              state.focus = null;
              created.setSystemViewOptions?.({ orbitScaleMode, focusedBodyId: null, focusBlend: 0 });
              syncSystemHud();
            }
          },
          onChange: () => {
            lastManualOrbitAt = performance.now();
            if (focusFly !== null) {
              focusFly = null;
              focusBlend = focusedBodyId ? 1 : 0;
              created.setSystemViewOptions?.({ orbitScaleMode, focusedBodyId, focusBlend });
            }
            if (created.isMaskActive()) created.interruptMask();
            hud.setCamera(state.camera);
            if (activeFlight === null) syncNearbyPhenomena?.(null, null);
          },
          onCommit: () => {
            if (activeFlight === null && !rebasingFlight) persist();
          },
          onZoomEdge: (edge) => hud.notice(edge === 'max' ? 'max zoom' : 'min zoom'),
          isInFlight: () => activeFlight !== null || rebasingFlight,
        })
      : null;

    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        hud.openSearch?.();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement ||
          target.isContentEditable)
      ) {
        return;
      }

      if (event.key === '/') {
        event.preventDefault();
        hud.openSearch?.();
        return;
      }

      if (event.key === ' ') {
        if (activeFlight) {
          event.preventDefault();
          interruptActiveFlight();
        }
      } else if (event.key === 'Escape') {
        if (created.isMaskActive()) created.interruptMask();
        if (system && focusedBodyId !== null) {
          const meta = findSystemBodyMeta(focusedBodyId);
          focusBody(meta?.parentId ?? null);
        }
      } else if (event.key.toLowerCase() === 'p') {
        if (state.t === null) {
          starRotFrozenS = starRotAccumS;
          state.t = getEffectiveClockSeconds(state);
          simClockInitialized = false;
        } else {
          resumeStarRotationFrom(state.t);
          state.t = null;
          if (timeScale === 0) timeScale = lastNonZeroTimeScale || 1;
          simClockInitialized = false;
        }
        persist();
        const paused = state.t !== null || timeScale === 0;
        syncTimeScaleHud?.();
        hud.setClock(getEffectiveClockSeconds(state), paused);
      } else if (event.key.toLowerCase() === 'r') {
        if (created.isMaskActive()) created.interruptMask();
        focusFly = null;
        focusedBodyId = null;
        focusedBeltAzimuthRad = null;
        focusBlend = 0;
        state.focus = null;
        created.setSystemViewOptions?.({ orbitScaleMode, focusedBodyId: null, focusBlend: 0 });
        syncSystemHud();
        const home = probe ? plainCamera() : arrivalCamera(state.seed, state.address);
        Object.assign(state.camera, home);
        persist();
        hud.setCamera(state.camera);
        syncNearbyPhenomena?.(null, null);
      } else if (event.key.toLowerCase() === 'f') {
        toggleFullscreen();
      } else if (event.key.toLowerCase() === 'h') {
        hudCollapsed = !hudCollapsed;
        hud.setCollapsed?.(hudCollapsed);
        try {
          localStorage.setItem('cairn:hud-collapsed', hudCollapsed ? '1' : '0');
        } catch {
          // Ignore private-browsing storage errors.
        }
      } else if (event.key === 'F9') {
        created.resetPerf();
        syncHudPerf(created.perfStats());
      }
    };

    const onDeviceLost = (event: Event): void => {
      const info = (event as CustomEvent<GPUDeviceLostInfo>).detail;
      failure = `GPU device lost (${info.reason}): ${info.message}`;
      ready = false;
      showFatal(failure);
      created.dispose();
    };

    // Back and Forward are real navigation: the URL is the coordinate, so the page has to enter
    // the coordinate it now names. Rebuilding is honest rather than clever — the renderer is built
    // from one address (see `docs/notes/reentering-a-coordinate.md`).
    const onPopState = (): void => {
      hud.clearNotice();
      clearPendingMask();
      preserveSimClockOnStart = false;
      frozenRebaseSpin = false;
      pendingStarFadeInS = 0;
      void start();
    };

    // Hover identity for the field. The hit list is read from the renderer, which derived it from the
    // instances it actually packed — so a popup can only ever name a galaxy whose light is drawn.
    //
    // Coordinates convert CSS px → device px with the same DPR clamp the renderer resizes with; the
    // hits are in device pixels because that is the frame the packer reasons in.
    let pendingHoverClientX = 0;
    let pendingHoverClientY = 0;
    let pickRafId = 0;
    let pointerOverCanvas = false;

    const runHoverPick = (): void => {
      pickRafId = 0;
      const dpr = renderPixelRatio();
      const rect = canvas.getBoundingClientRect();
      const x = (pendingHoverClientX - rect.left) * dpr;
      const y = (pendingHoverClientY - rect.top) * dpr;

      let best: { text: string; distance: number } | null = null;
      const lastScene = created.sceneFrame();
      const bodyHit =
        system && lastScene && lastScene.lod < 0.5
          ? pickSystemBody(lastScene, canvas.width, canvas.height, x, y, 12, {
              system,
              camera: state.camera,
              timeSeconds: getEffectiveClockSeconds(state),
            })
          : null;
      if (bodyHit) {
        best = {
          text: `${bodyHit.name} · ${bodyHit.subtitle} · ${bodyHit.bodyKind === 'belt' ? 'Click to visit' : 'Click to focus'}`,
          distance: 0,
        };
        canvas.style.cursor = 'pointer';
      } else {
        let nodeHit: ReturnType<typeof pickGalaxyNode> = null;
        if (v2Mode && galaxy) {
          const pickStart = performance.now();
          nodeHit = pickGalaxyNode(
            galaxy,
            state.seed,
            v2Recipe,
            state.camera,
            canvas.width,
            canvas.height,
            x,
            y,
            getGalaxySpinTimeS(),
            nodeOffsetM,
            14,
            currentPickablePhenomena,
          );
          perfTracker.recordPick(performance.now() - pickStart);
        }
        if (nodeHit) {
          best = {
            text: `${nodeHit.name} · ${nodeHit.subtitle} · Ctrl+click to travel`,
            distance: 0,
          };
          canvas.style.cursor = 'pointer';
        } else {
          const v2Hits = created.v2FieldHits();
          if (v2Hits.length > 0) {
            const v2Pick = pickV2FieldHit(v2Hits, x, y);
            if (v2Pick) {
              best = {
                text: `${v2Pick.name} · ${v2Pick.subtitle} · Ctrl+click to travel`,
                distance: 0,
              };
            }
            canvas.style.cursor = best ? 'pointer' : '';
          } else {
            canvas.style.cursor = '';
            for (const hit of created.fieldHits()) {
              if (!hit.interactive) continue;
              const dx = hit.screenX - x;
              const dy = hit.screenY - y;
              const distance = Math.sqrt(dx * dx + dy * dy);
              if (distance > hit.radiusPx) continue;
              if (!best || distance / hit.radiusPx < best.distance) {
                best = { text: fieldLabel(hit.address), distance: distance / hit.radiusPx };
              }
            }
          }
        }
      }

      if (!best) {
        hud.setFieldLabel(null);
        return;
      }
      hud.setFieldLabel(best.text, pendingHoverClientX - rect.left, pendingHoverClientY - rect.top);
    };

    const onPointerMove = (event: PointerEvent): void => {
      pointerOverCanvas = true;
      pendingHoverClientX = event.clientX;
      pendingHoverClientY = event.clientY;
      if (event.buttons !== 0) {
        // A drag is a camera gesture, not a query. Leaving a label pinned mid-orbit is noise.
        if (pickRafId !== 0) {
          cancelAnimationFrame(pickRafId);
          pickRafId = 0;
        }
        hud.setFieldLabel(null);
        return;
      }
      if (pickRafId === 0) {
        pickRafId = requestAnimationFrame(runHoverPick);
      }
    };

    const onWheel = (event: WheelEvent): void => {
      if (!pointerOverCanvas) return;
      pendingHoverClientX = event.clientX;
      pendingHoverClientY = event.clientY;
      if (pickRafId === 0) {
        pickRafId = requestAnimationFrame(runHoverPick);
      }
    };

    let clickDownX = 0;
    let clickDownY = 0;
    let clickTracking = false;
    let clickWithCtrl = false;

    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0) return;
      clickDownX = event.clientX;
      clickDownY = event.clientY;
      clickTracking = true;
      clickWithCtrl = event.ctrlKey;
    };

    const onPointerUp = (event: PointerEvent): void => {
      if (!clickTracking || event.button !== 0) return;
      const ctrlHeld = event.ctrlKey || clickWithCtrl;
      clickTracking = false;
      clickWithCtrl = false;
      if (Math.hypot(event.clientX - clickDownX, event.clientY - clickDownY) >= 5) return;

      const dpr = renderPixelRatio();
      const rect = canvas.getBoundingClientRect();
      const x = (event.clientX - rect.left) * dpr;
      const y = (event.clientY - rect.top) * dpr;

      if (!ctrlHeld) {
        if (activeFlight !== null || rebasingFlight) return;
        const lastScene = created.sceneFrame();
        if (system && lastScene && lastScene.lod < 0.5) {
          const bodyHit = pickSystemBody(lastScene, canvas.width, canvas.height, x, y, 12, {
            system,
            camera: state.camera,
            timeSeconds: getEffectiveClockSeconds(state),
          });
          if (bodyHit) {
            hud.setFieldLabel(null);
            focusBody(bodyHit.id, bodyHit.azimuthRad);
          }
        }
        return;
      }

      const nodeHit =
        v2Mode && galaxy
          ? pickGalaxyNode(
              galaxy,
              state.seed,
              v2Recipe,
              state.camera,
              canvas.width,
              canvas.height,
              x,
              y,
              getGalaxySpinTimeS(),
              nodeOffsetM,
              14,
              currentPickablePhenomena,
            )
          : null;
      if (nodeHit) {
        hud.setFieldLabel(null);
        engageTravel(nodeHit.address);
        return;
      }

      const v2Hits = created.v2FieldHits();
      if (v2Hits.length === 0) return;

      const chosen = pickV2FieldHit(v2Hits, x, y)?.address ?? null;
      if (chosen) {
        hud.setFieldLabel(null);
        engageTravel(chosen);
      }
    };

    const onPointerLeave = (): void => {
      pointerOverCanvas = false;
      clickTracking = false;
      clickWithCtrl = false;
      if (pickRafId !== 0) {
        cancelAnimationFrame(pickRafId);
        pickRafId = 0;
      }
      canvas.style.cursor = '';
      hud.setFieldLabel(null);
    };

    window.addEventListener('keydown', onKey);
    window.addEventListener('ugb:device-lost', onDeviceLost);
    window.addEventListener('popstate', onPopState);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('wheel', onWheel, { passive: true });
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeave);

    return {
      dispose() {
        cancelActiveFlightLoop();
        if (focusRafId !== 0) {
          cancelAnimationFrame(focusRafId);
          focusRafId = 0;
        }
        focusBodyHook = null;
        clearSystemFocusHook = null;
        setOrbitScaleModeHook = null;
        if (pickRafId !== 0) {
          cancelAnimationFrame(pickRafId);
          pickRafId = 0;
        }
        created.setNearbyPhenomena?.([]);
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('ugb:device-lost', onDeviceLost);
        window.removeEventListener('popstate', onPopState);
        canvas.removeEventListener('pointermove', onPointerMove);
        canvas.removeEventListener('wheel', onWheel);
        canvas.removeEventListener('pointerdown', onPointerDown);
        canvas.removeEventListener('pointerup', onPointerUp);
        canvas.removeEventListener('pointerleave', onPointerLeave);
        canvas.style.cursor = '';
        hud.setFieldLabel(null);
        hud.dispose?.();
        syncTimeScaleHud = null;
        controls?.dispose();
        created.dispose();
        if (renderer === created) {
          renderer = null;
          ready = false;
        }
      },
    };
  } finally {
    retireNow();
    if (!maskAdopted) {
      travelMask?.snapshot?.texture.destroy();
    }
  }
}

/**
 * Build the app for the coordinate `location.search` names, retiring whatever was there.
 *
 * Every entry point goes through here — boot, Back/Forward, a committed travel — because all
 * three are "the URL changed, enter it". The generation counter makes the latest call win: an
 * older init that finishes late throws at its next checkpoint instead of installing a stale scene.
 */
async function start(): Promise<void> {
  if (!preserveSimClockOnStart) {
    simClockInitialized = false;
  }
  preserveSimClockOnStart = false;
  const attempt = ++bootGeneration;
  const previous = app;
  app = null;
  ready = false;

  let retired = false;
  const retirePrevious = (): void => {
    if (retired) return;
    retired = true;
    previous?.dispose();
  };

  try {
    app = await init(attempt, previous ? retirePrevious : undefined);
  } catch (error) {
    retirePrevious();
    preserveSimClockOnStart = false;
    frozenRebaseSpin = false;
    rebasingFlight = false;
    // A superseded attempt must not paint a fatal panel over the newer one.
    if (disposed || attempt !== bootGeneration) return;
    failure = error instanceof Error ? error.message : String(error);
    ready = false;
    console.error('[ugb] init failed:', error);
    showFatal(error);
  }
}

if (import.meta.hot) {
  // Wiring changes restart the app without a page reload; the GPUDevice survives because it
  // is cached on device.ts's HMR data. Shader edits do not come through here at all.
  import.meta.hot.accept();
  import.meta.hot.dispose(() => {
    disposed = true;
    clearPendingMask();
    diagnosticsPanel?.dispose();
    diagnosticsPanel = null;
    app?.dispose();
    app = null;
  });
}

void start();

function toggleFullscreen(): void {
  const change = document.fullscreenElement
    ? document.exitFullscreen()
    : document.documentElement.requestFullscreen();

  void change.catch((error: unknown) => {
    console.warn('[ugb] fullscreen toggle failed:', error);
  });
}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `load-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }
}