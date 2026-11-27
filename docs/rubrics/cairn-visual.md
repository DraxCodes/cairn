# Cairn 3D Visual & Performance Rubric (`cairn-visual`)

Standalone 1–10 visual fidelity, continuity, and GPU performance rubric for Cairn's WebGPU 3D universe (galaxies, nebulae, exotic phenomena, solar systems, transitions, and travel). Replaces `perception` when hillclimbing Cairn's 3D scenes, shaders, populations, and camera/flight systems; keep `perception` for HUD typography, layout, and general copy, except glaring broken-flight HUD states or raw `v2/...` IDs on travel/system surfaces (scored here as travel failures).

Scores are whole numbers. Every level is defined by observable visual, motion, and GPU telemetry evidence—never taste adjectives alone.

- **Aesthetic anchor:** **SpaceEngine + NASA/JWST observational realism** — physically grounded light transport, subtle dark-adapted colors, authentic HDR dynamic range without blown-out clipping, crisp pinpoint stars, naturalistic atmospheres/rings/terrain, and vast astrophysical scale. Avoid arcade neon palettes and toy-like circular/cotton-ball blobs.
- **Target score:** **8** (ship-ready) unless a task or spec explicitly writes `Target score: 10`.
- **Floor:** The seam's `checks` (`npm test` and `npm run build`), plus **0 console errors** and **0 WebGPU validation errors** in the live browser. A red floor cannot score 8 and cannot ship.

---

## Hard GPU Performance Budget

Measured live via Cairn's Diagnostics panel and `#hud-fps` in Chrome/Edge WebGPU on the owner's reference GPU (**AMD Radeon RX 7800 XT / RDNA-3**, `'rich'` tier), plus dense worst-case stress scenes (inside galactic core with overlapping nebulae, ringed planet + asteroid belt + host star close-up, mid-flight Hyperdrive approach):

| Viewport | FPS Floor | GPU Frame P95 Ceiling | CPU Frame EMA Ceiling | Notes |
| --- | --- | --- | --- | --- |
| **1080p / 1440p** (`1920x1080`, `2560x1440`, DPR 1) | **>= 120 FPS** | **<= 8.3 ms** | **<= 2.0 ms** | Default target on RX 7800 XT |
| **4K / 2x DPR** (`3840x2160` or `1920` DPR 2) | **>= 60 FPS** | **<= 16.6 ms** | **<= 2.5 ms** | High-res ceiling; no thermal/overdraw collapse |

Architectural discipline: overlapping raymarched volumes (stacked nebulae, galactic sky dust, atmospheres) must bound screen-space overdraw, adaptive step counts, and draw slots so frame time stays flat even when looking straight through the galactic plane. Adding visual fidelity that breaches this budget is a regression, not an upgrade.

---

## The Four 3D Tiers

### Tier 1 — Intergalactic Field & Galaxies
- All 6 morphologies (`spiral`, `barred-spiral`, `elliptical`, `lenticular`, `irregular`, `ring`) read cleanly with distinct structure.
- Radial and azimuthal star distributions are organic—no inner-ring core pile-ups (`rNorm` delta spikes), no outer `r = 1.0` rim rings, no straight star-line cuts, no Cartesian grid alignment.
- Volumetric gas, dust lanes, central bulges/bars, and H-II star-forming regions align spatially and rotationally with the 60k star field.
- Distant background galaxies look crisp and diverse at every tilt angle, with zero billboard shear, quad-edge clipping, seams, or NaN/Inf artifacts.
- **Deep-space & intergalactic sky richness floor:** Zooming outside any galaxy into intergalactic space must preserve a richly populated 360° deep-field backdrop—crisp multi-scale background galaxies (varied morphologies, tilts, and colors) alongside a natural deep-space starfield—never a sterile black void caused by over-pruning background stars or over-dimming external galaxies.
- **Edge-on 3D volume realism:** Viewing any disc galaxy edge-on (`~0°` inclination) must show genuine 3D spheroidal central bulge thickness and an equatorial dust silhouette rather than collapsing into a flat 2D card or razor line.
- **Differential spin & time-acceleration stability:** Spiral and barred-spiral arms must remain organically wound across real-time playback, post-Hyperdrive simulation clocks, and accelerated time speeds (`1mo/s`–`1yr/s`)—never shearing into tightly coiled concentric "bullseye" rings.
- **Reciprocal spatial visibility & hover-to-pixel integrity:** After flying `A → B` (e.g., `Milky Way ↔ Andromeda`, `Milky Way ↔ LMC/SMC`, or purely procedural galaxy pairs), turning toward `A` must show `A` visibly at plausible angular scale and brightness; every hoverable sky tooltip must sit over a clearly rendered visible object (never blank black pixels).
- **Purely procedural (non-catalog) galaxy variety:** Non-catalog procedural galaxies generated from scratch across seeds/addresses must show genuine morphological, structural, and palette diversity across all 6 archetypes without cookie-cutter repetition or broken irregular/ring arm math.

### Tier 2 — Nebulae & Exotic Phenomena
- **Astrophysical scale hierarchy:** At galaxy-wide scale, nebulae must **never** appear as haphazardly scattered circular balls or polka dots with sharp spherical edges. Emission nebulae must read as **sparse, irregular, asymmetrical wispy clouds, filaments, and dark-dust pillars** embedded coherently along spiral-arm dust lanes; small planetary and supernova remnants stay compact/sub-resolution at galaxy scale and only resolve cleanly within local range (`< ~500 ly`).
- **Organic 3D shape (catalog & purely procedural):** Every nebula—including non-landmark purely procedural nebulae across morphologies—has eroded, ragged, non-spherical boundaries driven by multi-scale domain-warped 3D density + dark dust absorption, never an obvious glowing ball or hard bounding sphere.
- **Nebula immersion:** Visiting child POIs or stars inside a nebula (`OB`, `YSO`, `Protostar`, `Nursery Core`, `Bok Globule`, `Herbig-Haro`) keeps the enclosing 360° nebula gas and dust visibly atmospheric in all directions without washing out the foreground star or freezing sky translucency.
- **Exotic & purely procedural phenomena:**
  - **Black holes** (both `Sagittarius A*` and non-catalog stellar-mass, blazar/quasar, and tidal-disruption variants): Schwarzschild geodesic lensing, Einstein photon ring, Doppler-beamed accretion disc, and optional polar jets with bounded raymarch cost.
  - **Supernova remnants** (purely procedural non-catalog remnants): tangled 3D shocked filaments + believable pulsar wind core/jet asymmetry rather than spherical bubbles.
  - **Rogue stars:** Nuanced spectral granulation, Eddington limb darkening, and photosphere clearly brighter than the delicate outer corona/spikes—never flat white clipping or inverted dark disc vs. bright halo.
  - **Rogue planets:** Physically grounded faint interstellar rim/ambient lighting with subtle atmospheric Fresnel scatter, cloud banding or geothermal crust rifts, and optional dim rings—neither a flat black silhouette nor ungrounded harsh solar daylight.
  - **Megastructures** (`dyson-swarm`, `dyson-sphere`, `ringworld`, `gate`, `derelict-array`): coherent engineering silhouettes, crisp metallic + emissive seam readability, and zero aliasing shimmer or z-fighting.

### Tier 3 — Solar Systems, Stars & Bodies
- **Stars:** Crisp convection granulation, limb darkening, nuanced spectral color temperature, delicate natural corona and thin optical diffraction spikes—never a flat saturated disc, orange limb bezel, or hard square sprite.
- **Planets:** Physically plausible atmospheric Rayleigh/Mie limb scattering, varied cloud belts/weather systems, micro-relief terrain/craters/oceans with accurate specular roughness, polar caps, crisp day/night terminators, and multi-band translucent rings with real planet-shadow projection.
- **Moons, Dwarf Planets, Asteroids & Comets:** Distinct rocky/icy cratering, truly asymmetric sculpted asteroids arranged in believable multi-body belts, and comets with diffuse coma plus distinct dust and ion tails oriented away from the star.
- **Purely procedural (non-Sol) star systems & exoplanets:** Non-catalog procedural star systems across M/K/G/F/A/B/O hosts (both inside the Milky Way and inside external catalog/procedural galaxies) must generate cohesive, varied worlds—temperate/ocean, arid desert, frozen/cryo lineae, volcanic sulfur, cratered rock, and ringed gas/ice giants—with non-repetitive surface detail, host-star-accurate lighting tint, and clean scale handling in both **`Orrery`** and **`1:1 Orbits`** modes.
- All bodies survive tight orbital close-up (~3–9 body radii) without UV seam pinches, pole pinching, facet popping, crushed pitch-black day-side normal blotches, or Z-fighting.

### Tier 4 — Scroll Continuity, Transitions & Travel
- **Scale transitions (wheel zoom):** Scrolling smoothly from intergalactic space → galaxy → inner disc → star system → planet → moon (and back out) must be **strictly continuous and monotonic** in both **`Orrery`** and **`1:1 Orbits`** views. Zero sudden pop-in or pop-out, zero mid-zoom blackout troughs where dust vanishes before sky clouds arrive, zero abrupt brightness/LOD jumps, and zero sudden colour shifts across adjacent wheel notches.
- **Pre-rebase vs. post-rebase visual identity parity:** Real flight arrivals (especially `Ctrl+click` Hyperdrive between galaxies, plus intra-galaxy star, nebula, and anomaly flights) must preserve the target's visual orientation, apparent scale, morphology, and arm winding across the exact rebase instant—**zero janky "two-galaxy / two-object swap or flick"** between the distant sky billboard and the arrived local scene.
- **Continuous travel & rebase:** Selecting any compass/canvas/HUD target (across galaxies, stars, nebulae, sibling nebula POIs, or purely procedural anomalies) and travelling under any drive (`Sublight`, `Warp`, `Transwarp`, `Slipstream`, `Hyperdrive`, `Wormhole`) must slew smoothly, track moving targets, decelerate naturally into orbit, complete arrival cleanly (clearing `#hud-flight`), keep drive streaks/warp effects aligned without popping on brake, preserve camera orientation without sideways jumps or flips, and support smooth post-arrival dragging with **zero departure-scene flicker**.
- **Surface integrity, reciprocal pins & HUD sync:** Travel banners, destination labels, and `came from` compass pins (including reciprocal back-links from visited external galaxies) display real names rather than raw `v2/...` strings or frozen progress counters, and hover tooltips track live camera distance without lagging a scroll step behind.

---

## Hard Score Caps (Disqualifiers)

No aesthetic polish elsewhere can override these caps:

1. **Broken travel, stuck arrival, or pre/post-rebase visual swap -> Cap at <= 4.** Any failed arrival, permanently stalled `#hud-flight` banner, rebase sideways snap/flip, **janky pre-to-post-rebase identity swap/flick** (sudden jump in galaxy shape, tilt, scale, or arm winding at arrival), post-arrival drag flicker back to the origin, or departing system shooting ahead of the camera.
2. **Scroll/zoom pop-in, blackout trough, or abrupt LOD jump -> Cap at <= 5.** Any single wheel notch or approach transition causing objects, galaxies, nebulae, belts, or dust layers to blink in/out, drop brightness between shaders (`blackout trough`), or snap shape (including `Orrery` / `1:1 Orbits`).
3. **Circular/bubble-edged nebulae or scattered nebula dots at galaxy scale -> Cap at <= 5.** Any view where nebulae read as scattered glowing spheres, bubbles, or hard-rimmed discs across a galaxy (such as small uniform circles scattered over spiral arms).
4. **Visible shader/geometry artifacts, bullseye spin coiling, edge-on pancake collapse, or empty-void / invisible-target regressions -> Cap at <= 5.** Any `atan2` seam, inner/outer ring star-line pile-up, **over-wound concentric-ring "bullseye" spiral galaxies** from accumulated differential spin, **flat 2D razor collapse on edge-on disc galaxies**, **hover tooltips floating over invisible/blank black space**, **barren empty-void intergalactic skies** (over-pruned background stars/galaxies), zebra striping, billboard clipping, UV pole pinch, blown-out white clipping, or NaN/Inf pixel corruptions.
5. **Missing GPU/FPS budget -> Cap at <= 6.** Below **120 FPS** (`> 8.3 ms` GPU P95) at 1080p/1440p, or below **60 FPS** (`> 16.6 ms`) at 4K on the RX 7800 XT reference machine in any real scene or stress case.
6. **Red floor -> Cannot score 8 and cannot ship.** Any failing `npm test`, `npm run build`, runtime exception, console error, or WebGPU validation warning.

---

## How to Look — Required Evidence Battery

Static single screenshots cannot verify motion transitions, circular-edge erasure across zoom levels, rebase parity, procedural variety, or GPU frame budgets. Before assigning a score:

- **Broad / full runs** require all **6 pillars** below.
- **Single-subsystem iterations** (e.g., tweaking planet clouds or nebula density alone) may scope Pillars 3, 4 & 5 to the touched tier(s), **plus MUST always run Pillar 1 (Scroll Continuity across the touched boundary), Pillar 2 (if travel/rebase/sky is touched), and Pillar 6 (Live GPU Telemetry)**.

1. **Pillar 1 — Scroll-Ramp Continuity & Edge-On Strip:** Capture **4–6 consecutive incremental wheel-zoom frames** crossing the active scale joint(s): e.g., `galaxy exterior -> mid transition -> inside disc` (at oblique ~0.6–1.45 rad tilt, tested on both Milky Way and a non-home/procedural galaxy), `system approach -> orrery -> planet close-up -> moon` (plus **`1:1 Orbits`** spot-check), reverse zoom-out, and an **edge-on (`~0°` inclination) galaxy check** verifying 3D bulge/dust thickness. Inspect adjacent frames side by side for brightness troughs, pops, stale hover distances, or disappearing elements.
2. **Pillar 2 — Live Flight, A/B Rebase Parity & Reciprocal Sightline Strip:** Execute real **`Ctrl+click` Hyperdrive** travel (not URL deep-links alone) on at least one Local Group pair (e.g., `Milky Way → Andromeda` or `LMC → SMC`) and one purely procedural galaxy, plus one intra-galaxy star/system travel and one nebula POI-to-POI travel (`OB-1 → HH-2 → Nursery Core`). Capture: (a) **A/B pre-rebase (`T-0.1s` approaching) vs. post-rebase (`T+0.1s` arrived)** frame pair proving seamless visual identity, (b) **reciprocal look-back + `came from` check** (turning around to verify the departure galaxy is clearly visible over blank sky and hover tooltips match visible pixels), (c) **360° intergalactic sky richness check**, (d) **post-flight / accelerated-time (`1yr/s`) spin stability check** for zero concentric bullseye coiling, and (e) mid-flight VFX, `#hud-flight` teardown, and post-arrival mouse drag.
3. **Pillar 3 — Nebula Scale Sweep:** Capture galaxy overview (~1.6 R–2.5 R), mid-disc oblique (~0.8 R–1.2 R), nebula approach (~150–400 ly), and nebula POI interior (with camera rotated 180° away from nebula core) across both catalog nebulae (`The Hollow Halo`, `Orion M42`) and **at least one purely procedural non-landmark nebula** to prove organic wispy silhouettes, hidden compact remnants at macro distance, and vivid interior immersion.
4. **Pillar 4 — Sol & Landmark Body Close-Up Fidelity Gallery:** Capture tight close-ups (~3–9 body radii) of Sol, Earth, Saturn with shadowed rings, Moon, asteroid belt rock, comet, and `Sagittarius A*` black hole accretion disc/lensing.
5. **Pillar 5 — Purely Procedural & Exotic Diversity Gallery:** Capture close-ups and overviews of **purely procedurally generated objects with zero real-world catalog baseline** to guard against cookie-cutter uniformity or broken edge generators:
   - At least **2 purely procedural non-catalog galaxies** across distinct morphologies (`lenticular`, `ring`, `irregular`, or procedural `spiral`), including sky backdrop check.
   - At least **1 purely procedural non-Sol star system** (inside Milky Way or an external galaxy) with host star + **2+ distinct procedural exoplanets/moons** in tight close-up.
   - At least **1 rogue planet**, **1 rogue star**, **1 procedural supernova remnant or non-`Sgr A*` black hole**, and **1 megastructure**.
6. **Pillar 6 — Live GPU Telemetry Snapshot:** Record live Diagnostics & HUD metrics (`FPS`, `Frame P50/P95/Max ms`, `GPU HDR/Main/Tot ms`, `CPU Frame EMA ms`, `Draws / Instances`, `Viewport`) in both standard scenes and worst-case overlapping volume scenes (galactic core, overlapping nebula interior, busy `1:1`/orrery system, post-Hyperdrive external galaxy), alongside console/WebGPU error counts (`0` required).

---

## Levels (1–10)

### 10 — Commercial Space-Sim Reference
> Indistinguishable in craft from a flagship desktop space simulator (SpaceEngine / NASA Eyes). Photorealistic across every cosmic scale at locked high frame rates.
- Every probe in all 6 pillars passes with **zero disqualifiers** and zero hedge flaws.
- Galaxies, nebulae, black holes, stars, and worlds—catalog and purely procedural alike—look authentically physical across all viewing angles and zoom depths; transitions, intergalactic Hyperdrive rebases, and reciprocal sightlines feel completely seamless.
- Comfortably exceeds GPU budget (`>= 144 FPS` @ 1080p/1440p, `>= 75 FPS` @ 4K on RX 7800 XT) with bounded draw/raymarch cost even in worst-case galactic core stress views.

### 9 — Ship-Grade, with One Named Minor Edge
- All main paths and 6 pillars pass cleanly with zero hard caps triggered.
- Visual realism, transitions, travel, A/B rebase parity, sky richness, nebulae, procedural diversity, and GPU budgets meet level-10 expectations except **one** minor low-exposure imperfection (e.g., a subtle transition gradient on a rare irregular dwarf galaxy or one uncommon body surface detail at extreme graze zoom).
- If no concrete imperfection can be named, score 10; if the flaw sits on a core loop or triggers a hard cap, score 7 or lower.

### 8 — Clean, Cohesive & Performant (Default Ship Target)
> Everything feels continuous, physical, grand in scale, and effortlessly responsive on desktop hardware.
- **Zero hard caps triggered** (`npm test` + `npm run build` green; `0` console/WebGPU errors; `>= 120 FPS` @ 1080p/1440p and `>= 60 FPS` @ 4K on RX 7800 XT).
- Scroll strips across galaxies (including non-home & edge-on tilts), nebulae, and systems (`Orrery` & `1:1 Orbits`) show smooth, continuous density/detail handoffs with zero pops, blackout gaps, or sudden disappearance.
- Intergalactic space remains richly populated (natural deep-space starfield + crisp diverse background galaxies); flying `A → B` preserves A/B visual continuity on arrival, preserves reciprocal visibility back toward `A` with working `came from` pins, keeps tooltips locked onto visible objects, and keeps spiral arms naturally wound under spin/time acceleration.
- Nebulae across galaxies read as natural irregular arm-aligned wisps/filaments/dust structures (zero scattered circular bubbles), interior POIs sit visibly embedded in 3D cloud volumes, and purely procedural galaxies, systems, exoplanets, rogue worlds/stars, remnants, and megastructures look varied and grounded alongside catalog landmarks.
- Travel arrives reliably with clean HUD teardown and zero post-arrival flicker or rebase jumps.
- Any remaining weaknesses are minor fine-detail polish items (e.g., micro-noise richness on one asteroid or procedural planet class) that do not break scale, realism, continuity, or framerate.

### 7 — Nearly Ready (One Core Visual or Transition Rough Edge)
- Core systems work reliably and meet the GPU budget, but **one** clear visible weakness remains on a primary path without triggering a hard cap (e.g., minor tonal step in a crossfade, a procedural planet/cloud archetype slightly repetitive close-up, external galaxy spin noticeably tight but not ring-collapsed, or background sky slightly sparse).
- Travel arrives properly with clean pre/post-rebase alignment and no disqualifying artifact or FPS collapse.

### 6 — Functional with Performance Miss or Multiple Visual Seams
- Correct functionality, no hard travel/artifact failure below 6, **OR** visually strong (> 7) while missing the **120 FPS / 60 FPS** RX 7800 XT GPU budget (capped here until optimized).
- Otherwise shows multiple modest seams: mild scale discontinuities, thin edge-on galaxy silhouettes, faint/hard-to-spot departure galaxy on look-back, overly uniform procedural patterns, or slightly flat lighting across planets/nebulae/procedural worlds.

### 5 — Usable Geometry, Broken Scale Realism or Popping Transitions
> Works mechanically, but visually breaks immersion via popping LODs, circular/toy-like nebulae, blackout zoom troughs, bullseye spin coiling, barren skies, or visible shader seams.
- **Any hard-cap-5 defect** present: scattered circular/bubble-edged nebulae at galaxy scale, sudden scroll pop-in/out or brightness trough, visible `atan2` seams, over-wound concentric bullseye rings, flat 2D edge-on disc collapse, barren empty-void intergalactic backdrop, invisible hovered sky targets, ring star-line pile-ups, banding, or blown-out exposure clipping.
- Travels generally reach destinations, though coarse visual handoffs spoil the illusion of continuous 3D space.

### 4 — Broken Transitions / Unfinished Travel
- **Any hard-cap-4 travel failure:** stuck `Hyperdrive` / flight progress banners, missing arrival destinations, sideways rebase jumps/flips on arrival, **janky pre-to-post-rebase swap/flick between two mismatched views of the arrived galaxy**, or post-arrival camera drag flickering back to departure space.
- Multiple visual artifacts or missing visual context (e.g., stars supposedly inside a nebula floating in pitch-black empty space).

### 3 — Unstable or Visually Broken Pipeline
- Major rendering corruption: z-fighting, inverted normals, missing planetary atmospheres/stars, NaN/black tiles, or severe GPU stalls (`< 30 FPS`) during normal panning or flight.

### 2 — Mostly Broken
- Multiple core scenes render blank/broken or WebGPU validation fails repeatedly; navigation/zoom frequently leaves the camera lost in empty space.

### 1 — Unusable
- WebGPU fails to initialize, crashes on load, or produces unusable frames.

---

## The Gate & Anti-Inflation Rules

- **Below 8:** Name every failing pillar/cap with exact evidence (scene/address, camera coordinates, wheel step or frame count, GPU telemetry), fix the highest-impact flaws one logical change at a time, and iterate.
- **8 or above:** Stop and ship (unless `Target score: 10` was explicitly requested).
- **Blindspot pass:** On reaching the first **SHIP** or **STOP** verdict, run one independent visual review via `visualReview.model` (neutral manifest + state brief with zero flaw hints). Confirmed findings that expose a missed disqualifier block shipping.
- **Anti-inflation:**
  - Never average across tiers: a 9/10 planet shader with circular galaxy nebulae, bullseye spiral coiling, or a barren intergalactic sky is capped at **<= 5**.
  - Never accept static hero shots or URL deep-links as proof for continuity, Hyperdrive arrival parity, reciprocal sightlines, procedural diversity, or performance.
  - Never hit GPU budgets by gutting deep-space star density, over-dimming background galaxies into invisibility, or silently dropping `'rich'` tier fidelity (except explicitly bounded adaptive LOD); always document the live `'rich'` FPS telemetry alongside every score.

---

## Scorecard Shape

```text
Rubric: cairn-visual
Score: 6/10 — Functional with Performance Miss or Multiple Visual Seams
Target: 8
Caps Triggered: none | cap <= 4 (rebase swap) | cap <= 5 (zoom trough / bullseye / void sky) | cap <= 6 (1080p 94 FPS < 120 FPS)
Evidence:
  Scroll strip: <shots & distances crossed + edge-on galaxy + 1:1/Orrery check>
  Travel strip: <Ctrl+click routes tested, A/B pre/post-rebase parity, look-back + came from check, spin at 1yr/s, #hud-flight state>
  Nebula sweep: <catalog + purely procedural addresses & ranges checked>
  Body gallery: <Sol & landmark close-ups checked>
  Procedural gallery: <non-catalog galaxies, non-Sol star systems/exoplanets, rogue planet/star, SN/BH, megastructure checked>
  GPU telemetry: <resolution, FPS, GPU P95 ms, CPU EMA ms, draws/instances, console errors>
Flaws holding score down:
  1. <tier & cap> — <what is visible/measured> — <exact address/camera/condition>
  2. ...
Why not 8: <exact level-8 criteria or cap missing>
Why not <score - 1>: <lower cap/trait cleanly absent>
Floor: npm test <result>; npm run build <result>; live console/WebGPU errors <count>
```
