import './styles.css';
import { initDevice, type GpuContext } from './gpu/device';
import { createRenderer, type FrameSnapshot, type RendererHandle } from './gpu/renderer';
import { createPrecisionProbe } from './frame/precision-probe';
import { formatAddress, parseAddress, sameAddress, type Address } from './frame/address';
import { mountHud, showFatal, type CompassEntry } from './ui/hud';
import { attachOrbitControls, orbitDistance, orbitTo } from './input/orbit-controls';
import { defaultSystemCamera, displayScaleM } from './render/system-scene';
import { GALAXY_MAX_DISTANCE_M, galaxyMaxDistanceM } from './render/galaxy-scene';
import { notchFactor, SYSTEM_EXTENT_M } from './render/scale';
import { maskMethodFor, type MaskMethod } from './render/tier-mask';
import { AU_M, describeSystem, type StarSystem } from './universe/system';
import { resolveSystem } from './universe/authored';
import { generateGalaxy, type Galaxy, type GalaxyTier } from './universe/galaxy';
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
  approachDistance,
  changeFlightDrive,
  classifyIntergalactic,
  classifyNode,
  galaxyCentreOffsetV2,
  galaxyRecipe,
  generateGalaxyV2,
  isV2Address,
  objectPositionV2,
  queryLocalField,
  slewAngles,
  startFlight,
  stepFlight,
  stopFlight,
  v2KindOf,
  v2NodeName,
  v2ObjectName,
  v2ObjectOf,
  type FlightState,
  type GalaxyRecipe,
  type NodeKind,
  type TravelDrive,
} from './universe/v2';
import { createFlightFx, type FlightFxHandle } from './render/flight-fx';
import { MPC_M, type RootPosition } from './universe/layout';
import {
  defaultPhenomenonCamera,
  resolveV2Phenomenon,
  type V2PhenomenonDescriptor,
} from './render/v2-phenomenon-scene';
import { placement } from './universe/placement';
import { galaxyFraming, nearestAnchors, planZoomOut } from './universe/navigation';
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
/** The compass rows this boot is showing, so the debug surface can report them. */
let currentCompass: readonly CompassEntry[] = [];
/** Staged tier mask handoff from `commitTravel()` into the next `init()` rebuild. */
let pendingMask: {
  method: MaskMethod;
  departureAddress: Address;
  snapshot: FrameSnapshot | null;
} | null = null;
/** Currently selected v2 travel drive id. */
let selectedDriveId = 'slipstream';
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
/** Staged destination approach deceleration after the midpoint scene rebase. */
let pendingApproach: {
  drive: TravelDrive;
  arrivalCam: Camera;
  startDistM: number;
  endDistM: number;
  startYaw: number;
  startPitch: number;
  durationS: number;
} | null = null;
let activeApproach: {
  rafId: number;
  lastAt: number;
  elapsedS: number;
  durationS: number;
  drive: TravelDrive;
  arrivalCam: Camera;
  startDistM: number;
  endDistM: number;
  startYaw: number;
  startPitch: number;
} | null = null;

function cancelActiveFlightLoop(keepFx: boolean = false): void {
  if (activeFlight !== null) {
    cancelAnimationFrame(activeFlight.rafId);
    activeFlight = null;
  }
  if (activeApproach !== null) {
    cancelAnimationFrame(activeApproach.rafId);
    activeApproach = null;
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
    };
  },
  get precisionReport() {
    return renderer?.precisionReport() ?? null;
  },
  /** The field's drawn counts and selection, for capture evidence. */
  get field() {
    return renderer?.fieldReport() ?? null;
  },
  /** Hover targets in device pixels, as the pointer hit test sees them. */
  get fieldHits() {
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

  if (v2Mode && !galaxy && v2Obj) {
    // Intergalactic anomaly in the void: offer the 3 nearest neighbouring galaxies.
    const pos = objectPositionV2(state.seed, v2Obj);
    if (!pos) return [];
    return queryLocalField(state.seed, pos, 1)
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
  }

  if (!galaxy) return [];

  let origin = { x: 0, y: 0, z: 0 };
  if (v2Mode) {
    if (v2Obj && !sameAddress(address, v2Obj)) {
      const match = galaxy.stars.find((s) => sameAddress(s.address, address));
      if (match) origin = { x: match.x, y: match.y, z: match.z };
    }
  } else {
    origin = placement(state.seed, address) ?? { x: 0, y: 0, z: 0 };
  }

  const entries: CompassEntry[] = [];

  if (v2Mode && v2Obj) {
    // Surface Sol (in Milky Way) plus one nearby sample of each phenomenon kind.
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

    const wanted: NodeKind[] = ['nebula', 'black-hole', 'supernova', 'megastructure'];
    const found = new Set<NodeKind>();
    for (let i = 1; i < galaxy.stars.length && found.size < wanted.length; i += 1) {
      const star = galaxy.stars[i]!;
      if (sameAddress(star.address, address)) continue;
      const kind = classifyNode(state.seed, star.address);
      if (kind === 'star-system' || found.has(kind)) continue;
      found.add(kind);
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
        note: kind,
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

  if (from && !sameAddress(from, address) && sameParentGalaxy) {
    let position: { x: number; y: number; z: number } | null = null;
    if (v2Mode) {
      const match = galaxy.stars.find((s) => sameAddress(s.address, from));
      position = match ? { x: match.x, y: match.y, z: match.z } : null;
    } else {
      position = placement(state.seed, from);
    }
    if (position) {
      const offset = {
        x: position.x - origin.x,
        y: position.y - origin.y,
        z: position.z - origin.z,
      };
      const distanceM = Math.hypot(offset.x, offset.y, offset.z);
      if (distanceM > 0) {
        const existing = entries.find((entry) => sameAddress(entry.address, from));
        if (existing) {
          entries[entries.indexOf(existing)] = {
            ...existing,
            note: existing.note === null ? 'came from' : `${existing.note} · came from`,
          };
        } else {
          entries.push({
            address: from,
            label: formatAddress(from),
            distanceM,
            offset,
            note: 'came from',
          });
        }
      }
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
    const recipe = galaxyRecipe(state.seed, v2Obj);
    const framing = galaxyFraming(galaxyCentreOffsetV2(recipe), recipe.radiusM);
    const next: UrlState = {
      ...state,
      address: v2Obj,
      camera: orbitTo(framing.yaw, framing.pitch, framing.distanceM),
      cameraExplicit: true,
    };
    writeUrl(next);
    notice(`zoomed out to ${formatAddress(v2Obj)} · no time passed`);
    clearPendingMask();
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
  };

  writeUrl(next);
  notice(`zoomed out to ${formatAddress(plan.address)} · no time passed`);
  clearPendingMask();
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
function openingCamera(
  seed: string,
  address: Address,
  system: StarSystem | null,
  phenomenon: V2PhenomenonDescriptor | null = null,
): Camera | null {
  if (system) return defaultSystemCamera(system);
  if (phenomenon) return defaultPhenomenonCamera(phenomenon);
  if (isV2Address(address)) {
    const v2Obj = v2ObjectOf(address);
    if (!v2Obj) return null;
    const recipe = galaxyRecipe(seed, v2Obj);
    const framing = galaxyFraming(galaxyCentreOffsetV2(recipe), recipe.radiusM);
    return orbitTo(framing.yaw, framing.pitch, framing.distanceM);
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
  if (phenomenon) return defaultPhenomenonCamera(phenomenon);
  const systemAllowed = isV2Address(address)
    ? v2KindOf(address) === 'node' && classifyNode(seed, address) === 'star-system'
    : hasSystemScene(address);
  const system = systemAllowed ? resolveSystem(seed, address) : null;
  return openingCamera(seed, address, system, null) ?? plainCamera();
}

async function init(attempt: number): Promise<AppHandle> {
  const travelMask = pendingMask;
  pendingMask = null;
  let maskAdopted = false;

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
    // The page is on this entry now. A travel from here compares against this address, which is
    // what turns "consecutive same-address pushes" into a replace.
    currentEntryAddress = formatAddress(state.address);

    const driveOptions = DEFAULT_DRIVE_REGISTRY.list().map((d) => ({
      id: d.id,
      label: d.label,
      title: d.description,
    }));

    const interruptActiveFlight = (): boolean => {
      if (activeApproach) {
        cancelActiveFlightLoop();
        created.setPhenomenonOpacity?.(1);
        hud.setFlight(null);
        persist();
        notice('approach stopped');
        return true;
      }
      if (!activeFlight) return false;
      const running = activeFlight;
      pendingApproach = null;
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
      writeUrl(next);
      notice(`flight stopped · rebased to ${stopName}`);
      void start();
      return true;
    };

    const fxCanvas = document.querySelector<HTMLCanvasElement>('#flight-fx');
    const flightFx = createFlightFx(fxCanvas);
    activeFlightFx = flightFx;

    const SLEW_DURATION_S = 0.65;

    const engageTravel = (address: Address): void => {
      const drive =
        DEFAULT_DRIVE_REGISTRY.get(selectedDriveId) ??
        DEFAULT_DRIVE_REGISTRY.recommendDrive(state.address, address);

      if (!isV2Address(state.address) || !isV2Address(address) || !drive.interruptible) {
        cancelActiveFlightLoop();
        commitTravel(formatAddress(address), drive.legacyMethod);
        return;
      }

      const currentObj = v2ObjectOf(state.address);
      const renderOrigin =
        (currentObj ? objectPositionV2(state.seed, currentObj) : null) ??
        rootPosition(state.seed, state.address);
      if (!renderOrigin) {
        cancelActiveFlightLoop();
        commitTravel(formatAddress(address), drive.legacyMethod);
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
        const curStar = currentGalaxy.stars.find((s) => sameAddress(s.address, state.address));
        if (curStar) {
          currentNodeOffset = { x: curStar.x, y: curStar.y, z: curStar.z };
        }
      }
      const camStartRoot: RootPosition = {
        x: renderOrigin.x + currentNodeOffset.x + state.camera.x,
        y: renderOrigin.y + currentNodeOffset.y + state.camera.y,
        z: renderOrigin.z + currentNodeOffset.z + state.camera.z,
      };

      // Resolve the exact visual target position (matching drawn star positions inside the same galaxy).
      let targetRoot: RootPosition | null = null;
      const targetObj = v2ObjectOf(address);
      if (currentObj && targetObj && sameAddress(currentObj, targetObj) && currentGalaxy) {
        if (sameAddress(address, V2_SOL_ADDRESS) || sameAddress(address, currentObj)) {
          targetRoot = { ...renderOrigin };
        } else {
          const star = currentGalaxy.stars.find((s) => sameAddress(s.address, address));
          if (star) {
            targetRoot = {
              x: renderOrigin.x + star.x,
              y: renderOrigin.y + star.y,
              z: renderOrigin.z + star.z,
            };
          }
        }
      }
      targetRoot ??= rootPosition(state.seed, address);
      if (!targetRoot) {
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
      // Hand over to the destination scene approach only once we're close enough to glide
      // smoothly to the arrival orbit (`endDistM`) without skipping remaining light-years.
      const handoverDistM =
        initialFlight.totalDistanceM <= endDistM * 1.25
          ? initialFlight.totalDistanceM
          : Math.min(
              endDistM * 4,
              endDistM + (initialFlight.totalDistanceM - endDistM) * 0.35,
            );

      const tx = initialFlight.targetRootPos.x - initialFlight.startRootPos.x;
      const ty = initialFlight.targetRootPos.y - initialFlight.startRootPos.y;
      const tz = initialFlight.targetRootPos.z - initialFlight.startRootPos.z;
      const horiz = Math.hypot(tx, tz);
      const targetYaw = Math.atan2(-tx, -tz);
      const targetPitch = Math.max(-1.4, Math.min(1.4, Math.atan2(ty, horiz)));
      const startYaw = state.camera.yaw;
      const startPitch = state.camera.pitch;

      const tick = (now: number): void => {
        if (!activeFlight) return;
        const currentDrive = activeFlight.state.drive;
        const dt = Math.min(0.1, Math.max(0, (now - activeFlight.lastAt) / 1000));
        activeFlight.lastAt = now;
        activeFlight.elapsedWallS += dt;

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

        // Phase 2: honest physical speed per drive, with no artificial wall-clock timeout.
        const cruiseTime = activeFlight.elapsedWallS - SLEW_DURATION_S;
        const accel = Math.min(1, cruiseTime / 0.65);

        const nextFlight = stepFlight(
          activeFlight.state,
          dt * accel,
          activeFlight.simScale,
        );
        activeFlight.state = nextFlight;

        state.camera.x = nextFlight.currentRootPos.x - activeFlight.originRootPos.x;
        state.camera.y = nextFlight.currentRootPos.y - activeFlight.originRootPos.y;
        state.camera.z = nextFlight.currentRootPos.z - activeFlight.originRootPos.z;
        hud.setCamera(state.camera);
        const remToOrbitM = Math.max(0, nextFlight.remainingM - endDistM);
        hud.setFlight(`${currentDrive.label} · ${describeDistanceM(remToOrbitM)} left`);

        flightFx.render(currentDrive.id, accel, now / 1000);

        // Hand over to destination approach ONLY once physically within handoverDistM.
        if (nextFlight.arrived || nextFlight.remainingM <= handoverDistM) {
          const startDistM = Math.max(endDistM * 1.02, nextFlight.remainingM);
          const approachStartCam = orbitTo(
            state.camera.yaw,
            state.camera.pitch,
            startDistM,
            arrivalCam.target,
          );
          const clock = advanceClock(state, nextFlight.elapsedSimS);

          const rawApproachS =
            currentDrive.speedMPerS !== null && currentDrive.speedMPerS > 0
              ? (startDistM - endDistM) / (currentDrive.speedMPerS * simScale)
              : 2.4;
          const durationS =
            currentDrive.id === 'sublight'
              ? Math.max(3.5, Math.min(18, rawApproachS))
              : Math.max(1.8, Math.min(10, rawApproachS));

          pendingApproach = {
            drive: currentDrive,
            arrivalCam,
            startDistM,
            endDistM,
            startYaw: state.camera.yaw,
            startPitch: state.camera.pitch,
            durationS,
          };
          cancelActiveFlightLoop(true);
          clearPendingMask();

          const next: UrlState = {
            ...state,
            address: nextFlight.to,
            from: state.address,
            t: clock.ok ? clock.t : state.t,
            epochMs: clock.ok ? clock.epochMs : state.epochMs,
            camera: approachStartCam,
            cameraExplicit: true,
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

    const hud = mountHud(
      state,
      parsed.issues,
      {
        zoomOut: (depth) => {
          cancelActiveFlightLoop();
          commitZoomOut(depth);
        },
        travelTo: (address) => {
          engageTravel(address);
        },
        selectDrive: (driveId) => {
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
        stopFlight: () => {
          interruptActiveFlight();
        },
      },
      travelMask?.departureAddress,
    );
    hud.setDrives(driveOptions, selectedDriveId);
    notice = (text) => hud.notice(text);
    hud.setStatus('acquiring GPU device');

    // The probe is a debug scene, so it is built once at boot: its marker offsets never change.
    const probe = state.precision ? createPrecisionProbe() : null;

    // The system is resolved from the address alone (ADR-0005): an authored node (spec §3.6) wins,
    // otherwise the generator does. A shared link reproduces either one exactly; nothing is cached.
    //
    // **Not every address is a star.** A sector is a wedge of the disc, and `generateSystem` is
    // total, so resolving one there invented a whole planetary system for a place that has none.
    // `hasSystemScene` is the ladder's answer; the sector's scene is the galaxy it slices, which
    // `galaxy` below supplies even when `system` is null.
    const v2Mode = isV2Address(state.address);
    const v2Obj = v2Mode ? v2ObjectOf(state.address) : null;
    const v2IsGalaxy = Boolean(v2Obj && classifyIntergalactic(state.seed, v2Obj) === 'galaxy');
    const phenomenon = !probe && v2Mode ? resolveV2Phenomenon(state.seed, state.address) : null;
    const systemAllowed = v2Mode
      ? v2KindOf(state.address) === 'node' && classifyNode(state.seed, state.address) === 'star-system'
      : hasSystemScene(state.address);

    const system = probe || !systemAllowed ? null : resolveSystem(state.seed, state.address);
    const v2Recipe: GalaxyRecipe | null =
      !probe && v2Obj && v2IsGalaxy ? galaxyRecipe(state.seed, v2Obj) : null;
    const galaxy = !probe
      ? v2Obj
        ? v2IsGalaxy
          ? generateGalaxyV2(state.seed, v2Obj, GALAXY_TIER)
          : null
        : state.address.levels.length >= GALAXY_DEPTH
          ? generateGalaxy(state.seed, state.address, GALAXY_TIER)
          : null
      : null;
    currentGalaxy = galaxy;

    // A camera at the origin is inside the star. When the URL did not name one, the scene picks a
    // framing that shows what is there and writes it back to the URL. The precision probe is
    // exempt: its camera is part of the negative control and must stay exactly as the link set it.
    if (!state.cameraExplicit && !probe) {
      const framing = openingCamera(state.seed, state.address, system, phenomenon);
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
    hud.setGpu(gpu);
    hud.setStatus('creating pipeline');

    const validSnapshot =
      travelMask?.snapshot && travelMask.snapshot.deviceId === gpu.deviceId
        ? travelMask.snapshot
        : null;
    if (travelMask?.snapshot && !validSnapshot) {
      travelMask.snapshot.texture.destroy();
    }

    const context = canvas.getContext('webgpu');
    if (!context) throw new Error('Could not get a WebGPU context from the canvas.');

    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device: gpu.device, format, alphaMode: 'opaque' });

    const created = await createRenderer({
      device: gpu.device,
      deviceId: gpu.deviceId,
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
      phenomenon,
      phenomenonOpacity: pendingApproach ? 0 : 1,
      galaxyTier: GALAXY_TIER,
      precision: probe,
      precisionMode: state.precision ?? 'fixed',
      travelMask: travelMask
        ? {
            method: travelMask.method,
            departure: validSnapshot,
            onMidpoint: () => hud.setAddress(state.address),
          }
        : null,
      getTime: () => clockSeconds(state, Date.now()),
      onFirstFrame: () => {
        ready = true;
        hud.setStatus('ready');
        if (probe) hud.setPrecision(created.precisionReport(), state.precision);
      },
      onStats: (stats) => {
        hud.setFps(stats.fps);
        hud.setClock(stats.time, state.t !== null);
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
        if (phenomenon) {
          hud.setScene(`${phenomenon.name} · ${phenomenon.subtitle}`);
        } else if (system) {
          // The zoom rate follows the orbit distance (eye to target), not the eye's distance from
          // the frame origin: after a pan both move together, so the wheel keeps its feel.
          const distance = orbitDistance(state.camera);
          const boost = notchFactor(distance, WHEEL_BASE) / WHEEL_BASE;
          if (identity > 0.5) {
            hud.setScene('one galaxy · ×1 real');
          } else if (boost > 1.02) {
            hud.setScene(`${describeSystem(system)} · void ×${boost.toFixed(1)}`);
          } else {
            hud.setScene(describeSystem(system));
          }
        } else if (galaxy) {
          // No star at this rung: the galaxy is the whole scene (see `hasSystemScene`). It reads
          // the same as the zoom-out row, because it is the same picture and the same claim.
          if (v2Recipe) {
            hud.setScene(
              identity > 0.5
                ? `${v2Recipe.morphology} galaxy · ×1 real`
                : `inside ${v2Recipe.morphology} galaxy · ×1 real`,
            );
          } else {
            hud.setScene(identity > 0.5 ? 'one galaxy · ×1 real' : 'inside one galaxy · ×1 real');
          }
        }
      },
      onPipeline: (generation, error) => hud.setPipeline(generation, error),
      onTierDrop: (tier) => hud.notice(`quality: ${tier} · long frames`),
    });

    maskAdopted = true;

    if (disposed || attempt !== bootGeneration) {
      created.dispose();
      throw new Error('App was superseded while creating the renderer.');
    }
    renderer = created;

    if (urlForState(state, location.pathname) !== location.pathname + location.search) {
      persist();
    }

    hud.setCamera(state.camera);
    if (phenomenon) hud.setScene(`${phenomenon.name} · ${phenomenon.subtitle}`);
    else if (system) hud.setScene(describeSystem(system));
    else if (galaxy) hud.setScene('one galaxy · ×1 real');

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
    const controls = system || galaxy || phenomenon
      ? attachOrbitControls({
          element: canvas,
          camera: state.camera,
          frameScaleM,
          maxDistanceM,
          onChange: () => {
            if (created.isMaskActive()) created.interruptMask();
            hud.setCamera(state.camera);
          },
          onCommit: persist,
          onZoomEdge: (edge) => hud.notice(edge === 'max' ? 'max zoom' : 'min zoom'),
        })
      : null;

    // If arriving from a v2 continuous flight, smoothly decelerate and fade the destination in.
    const stagedApproach = pendingApproach;
    pendingApproach = null;
    if (stagedApproach) {
      const tickApproach = (now: number): void => {
        if (!activeApproach) return;
        const dt = Math.min(0.05, Math.max(0, (now - activeApproach.lastAt) / 1000));
        activeApproach.lastAt = now;
        activeApproach.elapsedS += dt;
        const u = Math.min(1, activeApproach.elapsedS / activeApproach.durationS);
        const dist = approachDistance(
          activeApproach.startDistM,
          activeApproach.endDistM,
          u,
        );
        const angles = slewAngles(
          activeApproach.startYaw,
          activeApproach.startPitch,
          activeApproach.arrivalCam.yaw,
          activeApproach.arrivalCam.pitch,
          u,
        );
        const cam = orbitTo(
          angles.yaw,
          angles.pitch,
          dist,
          activeApproach.arrivalCam.target,
        );
        Object.assign(state.camera, cam);
        created.setPhenomenonOpacity?.(Math.min(1, u / 0.45));
        hud.setCamera(state.camera);
        const remM = Math.max(0, dist - activeApproach.endDistM);
        hud.setFlight(`${activeApproach.drive.label} · approaching · ${describeDistanceM(remM)}`);
        flightFx.render(activeApproach.drive.id, Math.pow(1 - u, 1.8), now / 1000);

        if (u >= 1) {
          Object.assign(state.camera, activeApproach.arrivalCam);
          created.setPhenomenonOpacity?.(1);
          cancelActiveFlightLoop();
          hud.setFlight(null);
          hud.setCamera(state.camera);
          persist();
          return;
        }
        activeApproach.rafId = requestAnimationFrame(tickApproach);
      };

      activeApproach = {
        rafId: requestAnimationFrame(tickApproach),
        lastAt: performance.now(),
        elapsedS: 0,
        durationS: stagedApproach.durationS,
        drive: stagedApproach.drive,
        arrivalCam: stagedApproach.arrivalCam,
        startDistM: stagedApproach.startDistM,
        endDistM: stagedApproach.endDistM,
        startYaw: stagedApproach.startYaw,
        startPitch: stagedApproach.startPitch,
      };
      created.setPhenomenonOpacity?.(0);
      const remM = Math.max(0, stagedApproach.startDistM - stagedApproach.endDistM);
      hud.setFlight(`${stagedApproach.drive.label} · approaching · ${describeDistanceM(remM)}`);
      flightFx.render(stagedApproach.drive.id, 1, performance.now() / 1000);
    }

    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === ' ') {
        if (activeFlight || activeApproach) {
          event.preventDefault();
          interruptActiveFlight();
        }
      } else if (event.key === 'Escape') {
        if (created.isMaskActive()) created.interruptMask();
      } else if (event.key.toLowerCase() === 'p') {
        state.t = state.t === null ? clockSeconds(state, Date.now()) : null;
        persist();
        hud.setClock(clockSeconds(state, Date.now()), state.t !== null);
      } else if (event.key.toLowerCase() === 'r') {
        if (created.isMaskActive()) created.interruptMask();
        // Reset means "the framing this scene opens with", not "the origin" — the origin is
        // inside the star. `arrivalCamera` is the same answer a fresh link gets, so `r` restores
        // exactly the frame the address arrived with (a sector included). The precision probe is
        // exempt for the same reason boot is: its camera is part of the negative control.
        const home = probe ? plainCamera() : arrivalCamera(state.seed, state.address);
        Object.assign(state.camera, home);
        persist();
        hud.setCamera(state.camera);
      } else if (event.key.toLowerCase() === 'f') {
        toggleFullscreen();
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
      void start();
    };

    // Hover identity for the field. The hit list is read from the renderer, which derived it from the
    // instances it actually packed — so a popup can only ever name a galaxy whose light is drawn.
    //
    // Coordinates convert CSS px → device px with the same DPR clamp the renderer resizes with; the
    // hits are in device pixels because that is the frame the packer reasons in.
    const onPointerMove = (event: PointerEvent): void => {
      if (event.buttons !== 0) {
        // A drag is a camera gesture, not a query. Leaving a label pinned mid-orbit is noise.
        hud.setFieldLabel(null);
        return;
      }
      // The same clamp the renderer resizes with, so the pointer lands on the pixel the packer meant.
      const dpr = renderPixelRatio();
      const rect = canvas.getBoundingClientRect();
      const x = (event.clientX - rect.left) * dpr;
      const y = (event.clientY - rect.top) * dpr;

      let best: { text: string; distance: number } | null = null;
      const v2Hits = created.v2FieldHits();
      if (v2Hits.length > 0) {
        for (const hit of v2Hits) {
          const dx = hit.screenX - x;
          const dy = hit.screenY - y;
          const distance = Math.hypot(dx, dy);
          if (distance > hit.radiusPx) continue;
          const norm = distance / hit.radiusPx;
          if (!best || norm < best.distance) {
            best = {
              text: `${hit.name} · ${hit.subtitle} · click to travel`,
              distance: norm,
            };
          }
        }
        canvas.style.cursor = best ? 'pointer' : '';
      } else {
        canvas.style.cursor = '';
        for (const hit of created.fieldHits()) {
          // Only a smudge is named. A point-tier galaxy is deliberately a star, and labelling it would
          // answer the ambiguity ADR-0022's point tier exists to create.
          if (!hit.interactive) continue;
          const dx = hit.screenX - x;
          const dy = hit.screenY - y;
          const distance = Math.hypot(dx, dy);
          if (distance > hit.radiusPx) continue;
          if (!best || distance / hit.radiusPx < best.distance) {
            best = { text: fieldLabel(hit.address), distance: distance / hit.radiusPx };
          }
        }
      }

      if (!best) {
        hud.setFieldLabel(null);
        return;
      }
      hud.setFieldLabel(best.text, event.clientX - rect.left, event.clientY - rect.top);
    };

    let clickDownX = 0;
    let clickDownY = 0;
    let clickTracking = false;

    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0) return;
      clickDownX = event.clientX;
      clickDownY = event.clientY;
      clickTracking = true;
    };

    const onPointerUp = (event: PointerEvent): void => {
      if (!clickTracking || event.button !== 0) return;
      clickTracking = false;
      if (Math.hypot(event.clientX - clickDownX, event.clientY - clickDownY) >= 5) return;

      const v2Hits = created.v2FieldHits();
      if (v2Hits.length === 0) return;
      const dpr = renderPixelRatio();
      const rect = canvas.getBoundingClientRect();
      const x = (event.clientX - rect.left) * dpr;
      const y = (event.clientY - rect.top) * dpr;

      let chosen: Address | null = null;
      let bestNorm = Infinity;
      for (const hit of v2Hits) {
        const dist = Math.hypot(hit.screenX - x, hit.screenY - y);
        if (dist > hit.radiusPx) continue;
        const norm = dist / hit.radiusPx;
        if (norm < bestNorm) {
          bestNorm = norm;
          chosen = hit.address;
        }
      }
      if (chosen) {
        hud.setFieldLabel(null);
        engageTravel(chosen);
      }
    };

    const onPointerLeave = (): void => {
      clickTracking = false;
      canvas.style.cursor = '';
      hud.setFieldLabel(null);
    };

    window.addEventListener('keydown', onKey);
    window.addEventListener('ugb:device-lost', onDeviceLost);
    window.addEventListener('popstate', onPopState);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeave);

    return {
      dispose() {
        cancelActiveFlightLoop(pendingApproach !== null);
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('ugb:device-lost', onDeviceLost);
        window.removeEventListener('popstate', onPopState);
        canvas.removeEventListener('pointermove', onPointerMove);
        canvas.removeEventListener('pointerdown', onPointerDown);
        canvas.removeEventListener('pointerup', onPointerUp);
        canvas.removeEventListener('pointerleave', onPointerLeave);
        canvas.style.cursor = '';
        hud.setFieldLabel(null);
        controls?.dispose();
        created.dispose();
        if (renderer === created) renderer = null;
        ready = false;
      },
    };
  } finally {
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
  const attempt = ++bootGeneration;
  const previous = app;
  app = null;
  ready = false;
  previous?.dispose();

  try {
    app = await init(attempt);
  } catch (error) {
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