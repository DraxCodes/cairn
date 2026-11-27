import { describeAdapter, type GpuContext } from '../gpu/device';
import { formatAddress, parseAddress, sameAddress, type Address } from '../frame/address';
import type { Vec3 } from '../frame/position';
import { AU_M } from '../universe/system';
import { bearingOf } from '../universe/navigation';
import type { WorldSearchResult } from '../universe/persistence/types';
import type { PrecisionMode, PrecisionReport } from '../frame/precision-probe';
import { formatMetres } from '../lib/format';
import {
  formatNumber,
  clockSeconds,
  formatEpoch,
  type Camera,
  type UrlState,
} from '../state/url-state';

/** One row of the compass: a drawn star, where it is, and how to get there. */
export interface CompassEntry {
  readonly address: Address;
  /** "v1/0.9", or "home star" — the home star's address is the galaxy's. */
  readonly label: string;
  /** Metres from this place. */
  readonly distanceM: number;
  /** Offset from this place's origin, so the bearing can be recomputed as the eye turns. */
  readonly offset: Vec3;
  /** "home" / "came from"; `null` for an ordinary neighbour. */
  readonly note: string | null;
}

/** What the HUD's address lines and compass rows do. Both are user navigation, not framing. */
export interface HudHandlers {
  /** Follow an address line; `depth` is the number of levels the target keeps. */
  zoomOut(depth: number): void;
  travelTo(address: Address): void;
  jumpTo?(address: Address): void;
  searchUniverse?(
    query: string,
    options: { readonly kind?: string; readonly regionId?: string; readonly limit?: number },
  ): Promise<readonly WorldSearchResult[]>;
  selectDrive?(driveId: string): void;
  selectTimeScale?(scale: number): void;
  selectSystemBody?(bodyId: string | null): void;
  selectOrbitScaleMode?(mode: 'orrery' | 'true'): void;
  stopFlight?(): void;
  onToggleCollapse?(collapsed: boolean): void;
}

export interface HudSystemBodyOption {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly kind: 'star' | 'planet' | 'dwarf' | 'comet' | 'moon' | 'belt';
}

export interface HudDriveOption {
  readonly id: string;
  readonly label: string;
  readonly title: string;
}

export interface HudTimeScaleOption {
  readonly scale: number;
  readonly label: string;
  readonly title: string;
}

export interface Hud {
  setStatus(text: string): void;
  setGpu(gpu: GpuContext): void;
  setAddress(address: Address): void;
  setClock(timeSeconds: number, pinned: boolean): void;
  setCamera(camera: Camera): void;
  /** What the scene exaggerates, e.g. "M-type star · 8 planets · bodies drawn ×353–×1019". */
  setScene(text: string): void;
  /** The compass's rows. Called once per navigation; bearings follow `setCamera`. */
  setCompass(entries: readonly CompassEntry[]): void;
  setDrives(drives: readonly HudDriveOption[], activeId: string): void;
  setTimeScales?(options: readonly HudTimeScaleOption[], activeScale: number): void;
  setSystemBodies?(
    bodies: readonly HudSystemBodyOption[],
    moons: readonly HudSystemBodyOption[],
    activeId: string | null,
    orbitMode: 'orrery' | 'true',
  ): void;
  setFlight(text: string | null): void;
  setPrecision(report: PrecisionReport | null, mode: PrecisionMode | null): void;
  setPipeline(generation: number, error: string | null): void;
  setFps(fps: number): void;
  setCollapsed?(collapsed: boolean): void;
  isCollapsed?(): boolean;
  openSearch?(): void;
  closeSearch?(): void;
  isSearchOpen?(): boolean;
  setSearchRegions?(regions: readonly { readonly id: string; readonly name: string }[]): void;
  dispose?(): void;
  /** Transient control feedback (e.g. "max zoom"); auto-hides. */
  notice(text: string): void;
  /** Hide any active transient notice immediately (e.g. on Back/Forward navigation). */
  clearNotice(): void;
  /**
   * Name the neighbouring galaxy under the pointer, or clear it. Position is in **CSS pixels**, so
   * the HUD never needs to know the device pixel ratio the renderer packs at.
   */
  setFieldLabel(text: string | null, xPx?: number, yPx?: number): void;
}

/** Keeps only the latest mounted HUD's document/static-DOM listeners active across navigations. */
let activeHudAbort: AbortController | null = null;

export function mountHud(
  state: UrlState,
  issues: readonly string[],
  handlers: HudHandlers,
  initialAddress: Address = state.address,
): Hud {
  activeHudAbort?.abort();
  const hudAbort = new AbortController();
  activeHudAbort = hudAbort;
  const signal = hudAbort.signal;
  const statusEl = byId('hud-status');
  const seedEl = byId('hud-seed');
  const epochEl = byId('hud-epoch');
  const addressEl = byId('hud-address');
  const timeEl = byId('hud-time');
  const cameraEl = byId('hud-camera');
  const viewEl = byId('hud-view');
  const precisionEl = byId('hud-precision');
  const sceneEl = byId('hud-scene');
  const captionEl = byId('probe-caption');
  const gpuEl = byId('hud-gpu');
  const pipelineEl = byId('hud-pipeline');
  const fpsEl = byId('hud-fps');
  const issuesEl = byId('hud-issues');
  const noticeEl = byId('hud-notice');
  const fieldLabelEl = byId('field-label');
  const compassEl = byId('hud-compass');
  const drivesEl = document.getElementById('hud-drives');
  const timeScalesEl = document.getElementById('hud-time-scales');
  const systemBlockEl = document.getElementById('hud-system-block');
  const bodiesEl = document.getElementById('hud-bodies');
  const moonsEl = document.getElementById('hud-moons');
  const orbitOrreryBtn = document.getElementById('hud-orbit-orrery');
  const orbitTrueBtn = document.getElementById('hud-orbit-true');
  const focusOverviewBtn = document.getElementById('hud-focus-overview');
  orbitOrreryBtn && (orbitOrreryBtn.onclick = () => handlers.selectOrbitScaleMode?.('orrery'));
  orbitTrueBtn && (orbitTrueBtn.onclick = () => handlers.selectOrbitScaleMode?.('true'));
  focusOverviewBtn && (focusOverviewBtn.onclick = () => handlers.selectSystemBody?.(null));
  const flightEl = document.getElementById('hud-flight');
  const flightTextEl = document.getElementById('hud-flight-text');
  const flightStopEl = document.getElementById('hud-flight-stop');
  if (flightEl) flightEl.hidden = true;
  if (flightTextEl) flightTextEl.textContent = '';
  flightStopEl && (flightStopEl.onclick = () => handlers.stopFlight?.());
  const hudRootEl = byId('hud');
  const hudBodyEl = document.getElementById('hud-body');
  const toggleEl = document.getElementById('hud-toggle');
  const searchToggleEl = document.getElementById('hud-search-toggle');
  const searchWrapEl = document.getElementById('hud-search-wrap');
  const searchInputEl = document.getElementById('hud-search-input') as HTMLInputElement | null;
  const searchClearEl = document.getElementById('hud-search-clear');
  const searchFiltersEl = document.getElementById('hud-search-filters');
  const searchRegionsEl = document.getElementById('hud-search-regions');
  const searchResultsEl = document.getElementById('hud-search-results');
  let collapsed = false;

  const applyCollapsed = (next: boolean): void => {
    collapsed = next;
    hudRootEl.classList.toggle('is-collapsed', collapsed);
    if (hudBodyEl) hudBodyEl.hidden = collapsed;
    if (toggleEl) {
      toggleEl.setAttribute('aria-expanded', String(!collapsed));
      toggleEl.textContent = collapsed ? '+' : '−';
      toggleEl.title = collapsed ? 'Expand HUD (H)' : 'Collapse HUD (H)';
    }
    if (collapsed) closeSearch();
  };
  if (toggleEl) {
    toggleEl.onclick = () => {
      applyCollapsed(!collapsed);
      handlers.onToggleCollapse?.(collapsed);
    };
  }

  // ---- Inline HUD Universe Search -----------------------------------------
  const SEARCH_KINDS: readonly { readonly id: string; readonly label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'region', label: 'Regions' },
    { id: 'galaxy', label: 'Galaxies' },
    { id: 'nebula', label: 'Nebulae' },
    { id: 'star-system', label: 'Stars' },
    { id: 'exotic', label: 'Exotics' },
  ];
  let searchOpen = false;
  let searchKind = 'all';
  let searchRegionId = '';
  let searchRegions: readonly { readonly id: string; readonly name: string }[] = [];
  let searchResults: readonly WorldSearchResult[] = [];
  let searchActiveIdx = 0;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let searchSeq = 0;
  let activeSearchPromise: Promise<void> | null = null;

  hudAbort.signal.addEventListener('abort', () => {
    if (searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  });

  const badgeLabelFor = (item: WorldSearchResult): { text: string; cls: string } => {
    if (item.category === 'region') return { text: 'REGION', cls: 'hud__search-badge hud__search-badge--region' };
    if (item.category === 'address') return { text: 'ADDR', cls: 'hud__search-badge' };
    if (item.kind === 'black-hole') return { text: 'BH', cls: 'hud__search-badge hud__search-badge--exotic' };
    if (item.kind === 'supernova') return { text: 'SNR', cls: 'hud__search-badge hud__search-badge--exotic' };
    if (item.kind === 'megastructure') return { text: 'MEGA', cls: 'hud__search-badge hud__search-badge--exotic' };
    if (item.kind === 'galaxy') return { text: 'GALAXY', cls: 'hud__search-badge' };
    if (item.kind === 'nebula') return { text: 'NEBULA', cls: 'hud__search-badge' };
    if (item.category === 'civilization') return { text: 'CIV', cls: 'hud__search-badge hud__search-badge--region' };
    return { text: 'STAR', cls: 'hud__search-badge' };
  };

  const renderSearchFilters = (): void => {
    if (searchFiltersEl) {
      searchFiltersEl.hidden = !searchOpen;
      searchFiltersEl.textContent = '';
      if (searchOpen) {
        for (const k of SEARCH_KINDS) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = searchKind === k.id ? 'hud__drive hud__drive--active' : 'hud__drive';
          btn.textContent = k.label;
          btn.dataset.searchKind = k.id;
          btn.addEventListener('click', () => {
            searchKind = k.id;
            renderSearchFilters();
            void runSearchNow();
            searchInputEl?.focus();
          });
          searchFiltersEl.append(btn);
        }
      }
    }
    if (searchRegionsEl) {
      const showRegions = searchOpen && searchRegions.length > 1;
      searchRegionsEl.hidden = !showRegions;
      searchRegionsEl.textContent = '';
      if (showRegions) {
        const allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.className = searchRegionId === '' ? 'hud__drive hud__drive--active' : 'hud__drive';
        allBtn.textContent = 'All Regions';
        allBtn.addEventListener('click', () => {
          searchRegionId = '';
          renderSearchFilters();
          void runSearchNow();
          searchInputEl?.focus();
        });
        searchRegionsEl.append(allBtn);
        for (const r of searchRegions) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = searchRegionId === r.id ? 'hud__drive hud__drive--active' : 'hud__drive';
          btn.textContent = r.name;
          btn.dataset.regionId = r.id;
          btn.addEventListener('click', () => {
            searchRegionId = searchRegionId === r.id ? '' : r.id;
            renderSearchFilters();
            void runSearchNow();
            searchInputEl?.focus();
          });
          searchRegionsEl.append(btn);
        }
      }
    }
  };

  const navigateFromResult = (item: WorldSearchResult, instantJump: boolean): void => {
    const parsed = parseAddress(item.address);
    if (!parsed.address) return;
    closeSearch();
    if (instantJump && handlers.jumpTo) {
      handlers.jumpTo(parsed.address);
    } else {
      handlers.travelTo(parsed.address);
    }
  };

  const renderSearchResults = (): void => {
    if (!searchResultsEl) return;
    searchResultsEl.textContent = '';
    if (!searchOpen) {
      searchResultsEl.hidden = true;
      return;
    }
    searchResultsEl.hidden = false;
    if (searchResults.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'hud__search-empty';
      empty.textContent = 'No matching regions, systems, nebulae, or galaxies.';
      searchResultsEl.append(empty);
      return;
    }
    if (searchActiveIdx >= searchResults.length) searchActiveIdx = 0;
    searchResults.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = idx === searchActiveIdx ? 'hud__search-item hud__search-item--active' : 'hud__search-item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(idx === searchActiveIdx));
      row.dataset.address = item.address;

      const badgeSpec = badgeLabelFor(item);
      const badge = document.createElement('span');
      badge.className = badgeSpec.cls;
      badge.textContent = badgeSpec.text;

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'hud__search-main';
      mainBtn.title = `Fly to ${item.name} (${item.address})`;
      const nameEl = document.createElement('span');
      nameEl.className = 'hud__search-name';
      nameEl.textContent = item.name;
      const subEl = document.createElement('span');
      subEl.className = 'hud__search-sub';
      const regionSuffix =
        item.regionName && item.regionId && item.regionId !== 'local-group' && item.category !== 'region'
          ? ` · ${item.regionName}`
          : '';
      subEl.textContent = `${item.subtitle ?? item.address}${regionSuffix}`;
      mainBtn.append(nameEl, subEl);
      row.addEventListener('click', (e) => {
        navigateFromResult(item, (e as MouseEvent).shiftKey);
      });

      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'hud__search-jump';
      jumpBtn.textContent = '⚡';
      jumpBtn.title = `Instant jump to ${item.name} (Shift+Enter)`;
      jumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        navigateFromResult(item, true);
      });

      row.append(badge, mainBtn, jumpBtn);
      searchResultsEl.append(row);
    });
  };

  const runSearchNow = (): Promise<void> => {
    const input = searchInputEl;
    if (!handlers.searchUniverse || !input) return Promise.resolve();
    const seq = ++searchSeq;
    const query = input.value;
    if (searchClearEl) searchClearEl.hidden = query.length === 0;
    let promiseRef: Promise<void> | null = null;
    const exec = async (): Promise<void> => {
      try {
        const rows = await handlers.searchUniverse!(query, {
          kind: searchKind === 'all' ? undefined : searchKind,
          regionId: searchRegionId || undefined,
          limit: 24,
        });
        if (seq !== searchSeq || hudAbort.signal.aborted || !searchOpen) return;
        searchResults = rows;
        searchActiveIdx = 0;
        renderSearchResults();
      } catch {
        if (seq !== searchSeq || hudAbort.signal.aborted || !searchOpen) return;
        searchResults = [];
        searchActiveIdx = 0;
        renderSearchResults();
      } finally {
        if (activeSearchPromise === promiseRef) activeSearchPromise = null;
      }
    };
    promiseRef = exec();
    activeSearchPromise = promiseRef;
    return promiseRef;
  };

  const scheduleSearch = (): void => {
    if (searchClearEl && searchInputEl) {
      searchClearEl.hidden = searchInputEl.value.length === 0;
    }
    if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      void runSearchNow();
    }, 110);
  };

  function openSearch(): void {
    searchOpen = true;
    searchWrapEl?.classList.add('is-open');
    searchToggleEl?.setAttribute('aria-expanded', 'true');
    renderSearchFilters();
    renderSearchResults();
    searchInputEl?.focus();
    searchInputEl?.select();
    void runSearchNow();
  }

  function closeSearch(): void {
    searchOpen = false;
    searchSeq += 1;
    activeSearchPromise = null;
    if (searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    searchWrapEl?.classList.remove('is-open');
    searchToggleEl?.setAttribute('aria-expanded', 'false');
    if (searchFiltersEl) searchFiltersEl.hidden = true;
    if (searchRegionsEl) searchRegionsEl.hidden = true;
    if (searchResultsEl) searchResultsEl.hidden = true;
    if (document.activeElement === searchInputEl) searchInputEl?.blur();
  }

  searchToggleEl?.addEventListener(
    'click',
    () => {
      if (searchOpen) closeSearch();
      else openSearch();
    },
    { signal },
  );

  searchClearEl?.addEventListener(
    'click',
    () => {
      if (!searchInputEl) return;
      searchInputEl.value = '';
      searchInputEl.focus();
      void runSearchNow();
    },
    { signal },
  );

  searchInputEl?.addEventListener(
    'focus',
    () => {
      if (!searchOpen) openSearch();
    },
    { signal },
  );

  searchInputEl?.addEventListener(
    'input',
    () => {
      if (!searchOpen) {
        searchOpen = true;
        searchWrapEl?.classList.add('is-open');
        searchToggleEl?.setAttribute('aria-expanded', 'true');
        renderSearchFilters();
      }
      scheduleSearch();
    },
    { signal },
  );

  searchWrapEl?.addEventListener(
    'keydown',
    (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSearch();
        return;
      }
      if (e.target !== searchInputEl) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (searchResults.length > 0) {
          searchActiveIdx = (searchActiveIdx + 1) % searchResults.length;
          renderSearchResults();
          searchResultsEl?.children[searchActiveIdx]?.scrollIntoView({ block: 'nearest' });
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (searchResults.length > 0) {
          searchActiveIdx = (searchActiveIdx - 1 + searchResults.length) % searchResults.length;
          renderSearchResults();
          searchResultsEl?.children[searchActiveIdx]?.scrollIntoView({ block: 'nearest' });
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const instantJump = e.shiftKey;
        const submit = async (): Promise<void> => {
          if (searchDebounceTimer !== null) {
            clearTimeout(searchDebounceTimer);
            searchDebounceTimer = null;
            await runSearchNow();
          } else if (activeSearchPromise) {
            await activeSearchPromise;
          }
          if (hudAbort.signal.aborted) return;
          const chosen = searchResults[searchActiveIdx] ?? searchResults[0];
          const rawInput = searchInputEl?.value.trim() ?? '';
          if (chosen) {
            navigateFromResult(chosen, instantJump);
          } else if (rawInput) {
            const direct = parseAddress(rawInput);
            if (direct.address) {
              closeSearch();
              if (instantJump && handlers.jumpTo) handlers.jumpTo(direct.address);
              else handlers.travelTo(direct.address);
            }
          }
        };
        void submit();
      }
    },
    { signal },
  );

  document.addEventListener(
    'pointerdown',
    (ev) => {
      if (!searchOpen) return;
      const target = ev.target as Node | null;
      if (
        target &&
        !searchWrapEl?.contains(target) &&
        target !== searchToggleEl &&
        !searchToggleEl?.contains(target)
      ) {
        closeSearch();
      }
    },
    { signal },
  );

  const urlIssues = [...issues];
  let shaderError: string | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let displayedAddress = initialAddress;
  let camera = state.camera;
  let entries: readonly CompassEntry[] = [];
  /** The rows whose bearing text is rewritten on every camera change. */
  let bearingEls: { el: HTMLElement; offset: Vec3 }[] = [];

  // A fatal panel can be left over from a previous HMR attempt; this mount owns the page.
  byId('fatal').hidden = true;
  hudRootEl.hidden = false;

  seedEl.textContent = state.seed;
  epochEl.textContent = formatEpoch(state.epochMs);
  renderAddress();

  /**
   * The address as clickable lines (spec §5: "each line clickable to zoom out").
   *
   * The version is the root and the last level is where you are. Every line that is not the
   * current place is a button: a line that cannot be followed (the root, a level whose scale is
   * unknown) still answers with the reason, which teaches the model better than a dead label.
   */
  function renderAddress(): void {
    addressEl.textContent = '';
    const atRoot = displayedAddress.levels.length === 0;
    const segment = (text: string, depth: number | null): void => {
      if (addressEl.childElementCount > 0) {
        const slash = document.createElement('span');
        slash.className = 'hud__slash';
        slash.textContent = '/';
        addressEl.append(slash);
      }
      if (depth === null) {
        const current = document.createElement('span');
        current.className = 'hud__here';
        current.textContent = text;
        current.title = 'you are here';
        addressEl.append(current);
        return;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'hud__crumb';
      button.textContent = text;
      button.title = `zoom out to v${displayedAddress.version}/${displayedAddress.levels
        .slice(0, depth)
        .join('.')}`;
      button.addEventListener('click', () => handlers.zoomOut(depth));
      addressEl.append(button);
    };

    // At the root there is no level to be "here", so the version itself is the current place.
    segment(`v${displayedAddress.version}`, atRoot ? null : 0);
    displayedAddress.levels.forEach((level, index) => {
      const depth = index + 1;
      const isCurrent = depth === displayedAddress.levels.length;
      segment(String(level), isCurrent ? null : depth);
    });
  }

  function renderCompass(): void {
    compassEl.textContent = '';
    bearingEls = [];
    if (entries.length === 0) {
      compassEl.hidden = true;
      return;
    }
    compassEl.hidden = false;

    for (const entry of entries) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'hud__anchor';
      row.dataset.address = formatAddress(entry.address);

      const name = document.createElement('span');
      name.className = 'hud__anchor-name';
      name.textContent = entry.note === null ? entry.label : `${entry.label} · ${entry.note}`;
      name.title = formatAddress(entry.address);

      const bearing = document.createElement('span');
      bearing.className = 'hud__anchor-bearing';
      bearingEls.push({ el: bearing, offset: entry.offset });

      const distance = document.createElement('span');
      distance.className = 'hud__anchor-distance';
      distance.textContent = formatDistance(entry.distanceM);
      distance.title = `${formatMetres(entry.distanceM)} from this place`;

      row.append(name, bearing, distance);
      row.addEventListener('click', () => handlers.travelTo(entry.address));
      compassEl.append(row);
    }

    updateBearings();
  }

  function updateBearings(): void {
    for (const { el, offset } of bearingEls) {
      const { bearingRad, elevationRad } = bearingOf(camera, offset);
      el.textContent = formatBearing(bearingRad);
      el.title = `bearing ${formatBearing(bearingRad)}, elevation ${formatBearing(
        elevationRad,
      )} from the eye`;
    }
  }

  function renderIssues(): void {
    const lines = [...urlIssues];
    if (shaderError) lines.push(`shader: ${shaderError.split('\n')[0] ?? shaderError}`);
    issuesEl.textContent = lines.join('\n');
    issuesEl.hidden = lines.length === 0;
  }

  function setCamera(next: Camera): void {
    camera = next;
    const f = (value: number): string => {
      // A system camera sits at 10¹¹ m, where six decimals of metres is noise and fifteen digits
      // is unreadable. Format by magnitude: light-years out at galaxy scale, AU inside it.
      const magnitude = Math.abs(value);
      if (magnitude >= 0.05 * LY_M) return `${(value / LY_M).toFixed(1)} ly`;
      return magnitude >= 1e6
        ? `${(value / AU_M).toFixed(1)} AU`
        : formatNumber(Number(value.toFixed(1)));
    };
    const angle = (value: number): string => formatNumber(Number(value.toFixed(2)));
    // Position and angles are separate rows: an eye 20 AU out plus yaw/pitch on one line ran
    // past the HUD's fixed width at 1920 and clipped the pitch value mid-number.
    cameraEl.textContent = `${f(camera.x)}, ${f(camera.y)}, ${f(camera.z)}`;
    // A panned view is still the same place, but the eye no longer looks at the frame origin.
    // Say so quietly (the coordinates already moved), and keep the target in the tooltip so a
    // shared link's `tgt` can be checked against the HUD.
    const panned = camera.target.x !== 0 || camera.target.y !== 0 || camera.target.z !== 0;
    viewEl.textContent = `yaw ${angle(camera.yaw)}, pitch ${angle(camera.pitch)}${panned ? ' · panned' : ''}`;
    viewEl.title = panned
      ? `looking at ${f(camera.target.x)}, ${f(camera.target.y)}, ${f(camera.target.z)}`
      : 'looking at the frame origin';
    // The compass is a direction, so its numbers follow the eye rather than the place.
    updateBearings();
  }

  function setScene(text: string): void {
    sceneEl.textContent = text;
  }

  function setClock(timeSeconds: number, pinned: boolean): void {
    timeEl.textContent = `${signed(timeSeconds)} s · ${pinned ? 'pinned' : 'live'}`;
    const epochTimeMs = state.epochMs + timeSeconds * 1000;
    timeEl.title = Number.isFinite(epochTimeMs)
      ? `Simulated UTC: ${new Date(epochTimeMs).toISOString()}`
      : 'Simulated clock offset from epoch';
  }

  function setPrecision(report: PrecisionReport | null, mode: PrecisionMode | null): void {
    if (!report || !mode) {
      precisionEl.textContent = 'normal scene';
      precisionEl.classList.remove('hud__precision--error', 'hud__precision--probe');
      captionEl.hidden = true;
      return;
    }

    const path = report.paths[mode];
    const other = report.paths[mode === 'fixed' ? 'naive' : 'fixed'];
    // One short line each, because the comparison is the evidence: the second line is what
    // this frame would look like without the fix.
    precisionEl.textContent = `${mode} · ${path.spreadPx.toFixed(0)} px · ${formatMetres(path.worstErrorM)}
${mode === 'fixed' ? 'naive' : 'fixed'} · ${other.spreadPx.toFixed(0)} px · ${formatMetres(other.worstErrorM)}`;
    precisionEl.title =
      `Marker spread in CSS px and worst positional error, in a frame whose origin is ` +
      `${formatMetres(report.originDistanceM)} from the camera (${report.width}×${report.height}).`;

    // The screenshot has to explain itself: a viewer who opens the PNG without the HUD needs
    // to know whether the three markers should be together or apart.
    const count = path.markers.length;
    captionEl.textContent =
      mode === 'naive'
        ? `precision probe · naive float32 · ${count} markers, ${path.spreadPx.toFixed(0)} px apart — collapsed onto one point`
        : `precision probe · camera-relative · ${count} markers, ${path.spreadPx.toFixed(0)} px apart`;
    captionEl.hidden = false;
    captionEl.classList.toggle('probe-caption--error', mode === 'naive');

    // Red when the path on screen is the broken one: the negative control must look wrong.
    precisionEl.classList.add('hud__precision--probe');
    precisionEl.classList.toggle('hud__precision--error', mode === 'naive');
  }

  function setPipeline(generation: number, error: string | null): void {
    shaderError = error;
    pipelineEl.textContent = error
      ? `gen ${generation} · shader error, previous still live`
      : `gen ${generation}`;
    pipelineEl.classList.toggle('hud__pipeline--error', Boolean(error));
    renderIssues();
  }

  setCamera(state.camera);
  setClock(clockSeconds(state, Date.now()), state.t !== null);
  setPrecision(null, state.precision);
  renderIssues();

  return {
    setStatus(text) {
      statusEl.textContent = text;
    },
    setGpu(gpu) {
      gpuEl.textContent = describeAdapter(gpu.info);
    },
    setAddress(next) {
      if (sameAddress(displayedAddress, next)) return;
      displayedAddress = next;
      renderAddress();
    },
    setClock,
    setCamera,
    setScene,
    setCompass(next) {
      entries = next;
      renderCompass();
    },
    setDrives(drives, activeId) {
      if (!drivesEl) return;
      drivesEl.textContent = '';
      for (const drive of drives) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = drive.id === activeId ? 'hud__drive hud__drive--active' : 'hud__drive';
        btn.textContent = drive.label;
        btn.title = drive.title;
        btn.dataset.drive = drive.id;
        btn.addEventListener('click', () => handlers.selectDrive?.(drive.id));
        drivesEl.append(btn);
      }
    },
    setTimeScales(options, activeScale) {
      if (!timeScalesEl) return;
      timeScalesEl.textContent = '';
      for (const opt of options) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = opt.scale === activeScale ? 'hud__drive hud__drive--active' : 'hud__drive';
        btn.textContent = opt.label;
        btn.title = opt.title;
        btn.dataset.timeScale = String(opt.scale);
        btn.addEventListener('click', () => handlers.selectTimeScale?.(opt.scale));
        timeScalesEl.append(btn);
      }
    },
    setSystemBodies(bodies, moons, activeId, orbitMode) {
      if (!systemBlockEl || !bodiesEl || !moonsEl) return;
      if (bodies.length === 0) {
        systemBlockEl.hidden = true;
        bodiesEl.textContent = '';
        moonsEl.textContent = '';
        moonsEl.hidden = true;
        return;
      }
      systemBlockEl.hidden = false;
      orbitOrreryBtn?.classList.toggle('hud__drive--active', orbitMode === 'orrery');
      orbitTrueBtn?.classList.toggle('hud__drive--active', orbitMode === 'true');
      if (focusOverviewBtn) focusOverviewBtn.hidden = activeId === null;

      const renderStrip = (
        container: HTMLElement,
        items: readonly HudSystemBodyOption[],
      ): void => {
        container.textContent = '';
        for (const item of items) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = item.id === activeId ? 'hud__drive hud__drive--active' : 'hud__drive';
          btn.textContent = item.label;
          btn.title = item.title;
          btn.dataset.bodyId = item.id;
          btn.dataset.bodyKind = item.kind;
          btn.addEventListener('click', () => handlers.selectSystemBody?.(item.id));
          container.append(btn);
        }
      };

      renderStrip(bodiesEl, bodies);
      if (moons.length === 0) {
        moonsEl.textContent = '';
        moonsEl.hidden = true;
      } else {
        moonsEl.hidden = false;
        renderStrip(moonsEl, moons);
      }
    },
    setFlight(text) {
      if (!flightEl || !flightTextEl) return;
      if (text === null) {
        flightEl.hidden = true;
        flightTextEl.textContent = '';
        return;
      }
      flightTextEl.textContent = text;
      flightEl.hidden = false;
    },
    setPrecision,
    setPipeline,
    setFps(value) {
      fpsEl.textContent = `${Math.round(value)}`;
    },
    setCollapsed(next) {
      applyCollapsed(next);
    },
    isCollapsed() {
      return collapsed;
    },
    openSearch,
    closeSearch,
    isSearchOpen() {
      return searchOpen;
    },
    setSearchRegions(regions) {
      searchRegions = regions;
      if (searchOpen) renderSearchFilters();
    },
    dispose() {
      hudAbort.abort();
      if (activeHudAbort === hudAbort) activeHudAbort = null;
    },
    notice(text) {
      noticeEl.textContent = text;
      noticeEl.hidden = false;
      if (noticeTimer !== null) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        noticeEl.hidden = true;
      }, 1200);
    },
    clearNotice() {
      if (noticeTimer !== null) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
      }
      noticeEl.hidden = true;
    },
    setFieldLabel(text, xPx = 0, yPx = 0) {
      if (text === null) {
        fieldLabelEl.hidden = true;
        return;
      }
      fieldLabelEl.textContent = text;
      fieldLabelEl.style.left = `${Math.round(xPx)}px`;
      fieldLabelEl.style.top = `${Math.round(yPx)}px`;
      fieldLabelEl.hidden = false;
    },
  };
}

/** The light-year in metres; a camera or a star at 10¹⁷ m is unreadable in metres. */
const LY_M = 9.460_730_472_580_8e15;

/**
 * A distance at the magnitude it reads at: a body in metres, a neighbour in AU, a star in light
 * years. One decimal, because the number is a bearing aid, not a measurement.
 */
function formatDistance(metres: number): string {
  const ly = metres / LY_M;
  if (ly >= 0.05) return `${ly.toFixed(1)} ly`;
  if (metres >= 1e6) return `${(metres / AU_M).toFixed(1)} AU`;
  return `${formatNumber(Number(metres.toFixed(0)))} m`;
}

/**
 * A bearing as a person turns their head: `+41°` means to the right, `−41°` to the left, `0°`
 * dead ahead. Deliberately relative to the view rather than a compass rose: the app has no north,
 * and inventing one would be a second coordinate system.
 */
function formatBearing(radians: number): string {
  const degrees = (radians * 180) / Math.PI;
  const rounded = Math.round(Math.abs(degrees));
  if (rounded === 0) return '0°';
  return `${degrees > 0 ? '+' : '−'}${rounded}°`;
}

export function showFatal(error: unknown): void {
  const panel = byId('fatal');
  const message = byId('fatal-message');
  const hud = byId('hud');

  message.textContent = error instanceof Error ? error.message : String(error);
  panel.hidden = false;
  hud.hidden = true;
}

function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${formatNumber(value)}`;
}

function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id} in index.html`);
  return element;
}