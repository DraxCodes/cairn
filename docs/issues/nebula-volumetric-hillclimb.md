# Nebula Hierarchical Volumetric Hillclimb (`b33-horsehead`)

- **Branch:** `agent/antigravity-v2-skeleton`
- **Baseline commit:** `e6f7f91`
- **Rubric:** `perception` ([`.opencode/skills/hillclimb/references/rubrics/perception.md`](../../.opencode/skills/hillclimb/references/rubrics/perception.md))
- **Target score:** `8/10`
- **Hard iteration cap:** `10` (stop immediately upon hitting `>= 8/10`, after `2` consecutive non-improving iterations, or at iteration `10`)
- **Proof target:** Orion B / Horsehead Complex (`b33-horsehead`, `v2/0.0.0.0.2.100005`), engineered as a composable data-driven multi-scale volumetric architecture that translates directly to Pillars of Creation (`m16-eagle`), Orion Nebula (`m42-orion`), Carina, Veil, and unlimited future real-world and procedural nebulae.

---

## 1. Visual Reference Set & Target Quality Bar

All 6 user-supplied reference targets are staged locally (gitignored) in `.scratch/nebula-hillclimb/refs/`:

| Ref file | View / Scale | Required Visual Properties |
| --- | --- | --- |
| `ref-01-wide-arch-monumental.jpg` | Ultra-wide Orion B (~150 ly) | Towering overarching dust/gas arch behind `IC 434` conveying monumental depth and scale; fiery Flame Nebula (`NGC 2024`) on the left; Alnitak glare; tiny dark Barnard 33 spire on the glowing ridge crest (~5–6% of complex width). |
| `ref-02-wide-flame-landscape.jpg` | Wide Orion B landscape | Blazing blue-white Alnitak above/left of Flame; rich `NGC 2024` orange-gold core carved by a razor-sharp **dark branching dust tree**; blue `NGC 2023` reflection pocket embedded below-left of B33; sweeping dark foreground mountain peaks. |
| `ref-03-wide-rich-depth.jpg` | Wide HDR deep-sky | Volumetric stratification across depth planes — faint foreground brown/ochre dust veils, sculpted molecular ridge line with secondary mini-pillars, bright ionization wall, and distant glowing H-alpha curtains with natural extinction against starfields. |
| `ref-04-mid-optical-ridge.jpg` | Mid approach (IC 434 crest + NGC 2023) | Crisp sunlit ionization rim along the diagonal ridge, blue reflection striations inside `NGC 2023`, secondary coastal dust nubs along the ridge, and unmistakable dark Horsehead silhouette with glowing backlit edge. |
| `ref-05-closeup-optical-horsehead.jpg` | Tight optical Horsehead | Crisp muzzle/snout overhang, inner nostril fold shadows, translucent magenta/crimson H-alpha halo grazing the crest, subtle ochre/warm internal scatter along thinner flanks, and dense ink-black core blocking background glow. |
| `ref-06-closeup-hubble-ir-sculpted.jpg` | Deep zoom (Hubble 3D IR look) | Zooming into Barnard 33 reveals billowing **mountainous dark-amber/ochre dust peaks**, crisp sunlit/backlit silver-blue and crimson wispy edges, pinpoint foreground stars, zero fog clip-out or disappearance, and higher fractal clarity the closer the camera flies. |

---

## 2. Verified Architecture (Why Volumetric + Live Light-Marching)

Pure triangle meshes (`Option B`) were explicitly evaluated and **rejected** for nebula gas/dust clouds: solid geometry reads like clay/rock up close, cannot represent wispy branching filaments (Flame Nebula) or a 150 ly translucent overarching arch, pops hollow during interior fly-throughs, and does not generalize cleanly across nebulae. (`Option B` / `.glb` meshes remain reserved for solid hardware assets — ships, stations, Stargates.)

This hillclimb upgrades the existing raymarcher into a **Hierarchical Multi-Scale Volumetric Pipeline with Live Directional Self-Shadowing**:

### 2.1 `.cvol` v3 Dual-Scale Hierarchical Container (Backward-Compatible)
- **Files:** `src/gpu/nebula-volume-format.ts`, `src/gpu/nebula-volume-cache.ts`, `src/render/v2-phenomenon-scene.ts`.
- Preserve full backward compatibility with `.cvol` v2 so `m16-eagle.cvol`, `m42-orion.cvol`, and procedural nebulae keep rendering untouched.
- Extend v3 header & cache to optionally carry a **Nested Hero 3D Atlas**:
  - **Macro physical 3D volume** (`128³` RGBA8: `[dust, gas, self_light, rim_mask]`) + **Macro spectral tint 3D volume** (`64³` RGBA8: `[tintR, tintG, tintB, multi_scatter_bounce]`) covering the full ~150 ly complex.
  - **Nested Hero 3D Atlas** packed into **one** `texture_3d<f32>` binding (`128³` for 1 hero or `256×128×128` tiled for up to 2 heroes, fitting cleanly inside WebGPU's 3-bind-group phenomenon layout at ~8–16 MB VRAM).
  - Store up to 2 Hero AABB transforms (`center`, `halfExtents`, `tileBounds`, `gain`) in the `.cvol` v3 header and pack into the phenomenon uniform buffer.
  - **Tile isolation rule:** Clamp sampled local hero UVW strictly to `[0.5 / 128, 127.5 / 128]` inside each tile so hardware trilinear filtering never bleeds across adjacent hero tiles.

### 2.2 Composable 3D Volumetric Scene Baker (Generalizes Across Nebulae)
- **Files:** `tools/bake-nebula-volumes.mjs`, `tools/nebula-bake-manifest.json`, `public/catalog/milky-way/nebulae.json`.
- Refactor baking from single-photo 2D projection into composable 3D volumetric building-block primitives driven by manifest configuration:
  - `overarching-arch` (giant multi-layered background gas/dust vault for monumental depth),
  - `ionization-wall` (sheet/curtain with directional UV edge),
  - `molecular-ridge` (multi-peak undulating dark dust mountain belt with secondary coastal spires),
  - `branching-dust-tree` (3D domain-warped dendritic absorption filaments for Flame Nebula & Elephant Trunks),
  - `reflection-cavity` (embedded scattering star pocket with radial filaments, e.g., NGC 2023),
  - `hero-pillar-sculpture` (high-density 3D curved SDF + multi-octave Worley/ridged overhangs written into its dedicated Hero sub-volume at ~30× linear resolution relative to the macro complex).
- **Horsehead / Orion B allocation:**
  - Macro volume (`radiusLy` enlarged from `36` to `~75–85 ly` radius = `150–170 ly` diameter) captures the wide overarching arch, `IC 434` wall, sweeping southern mountain ridge, bright Alnitak, and blue `NGC 2023`.
  - **Hero 0:** Sculpted 3D `Barnard 33` (`~4.5 ly` tall = ~5–6% of complex width) anchored on the ridge crest near `(0, wallY, 0)`.
  - **Hero 1:** `NGC 2024` Flame Nebula bright fiery emission pocket & branching dark dust tree on the left flank.
- **Generalization invariant:** Keep every primitive parameterized in `tools/nebula-bake-manifest.json` so after Horsehead clears 8/10, `m16-eagle` (Hero 0 = Pillars of Creation, Hero 1 = Stellar Spire), `m42-orion`, `ngc3372-carina`, and procedural morphologies immediately adopt the same pipeline.

### 2.3 Multi-Scale Raymarcher + Live Directional Self-Shadowing & Anti-Stipple
- **Files:** `src/gpu/phenomenon.wgsl`, `src/gpu/volumetric-pass.ts`, `src/gpu/renderer.ts`, `src/gpu/pipelines.ts`.
- **Fix zoom-in disappearance permanently:**
  - Eliminate aggressive near-camera fade/cutout (`near_fade_edge = 0.16`, `interior_density = 0.42`) when approaching dense landmarks.
  - Anchor `Barnard 33` crest at the scene focus / POI zoom target (`localOffset` calibrated to exact crest coordinates) so zoom never flies past into blank fog.
  - Replace fixed uniform steps with **camera-relative exponential/perspective step sizing** (`dt = max(dt_min, t * step_k)`) plus **Hero AABB interval step-clamping** so rays crossing a nested Hero box automatically take fine steps through the hero sculpture even from far or mid range.
- **Live directional light-marching (Mountainous Peaks & Backlit Rims):**
  - Instead of pre-blurred static shadow texels, evaluate **3–5 short directional shadow taps** toward the primary ionizing source (`Sigma Orionis` / `Alnitak`) whenever `dust > 0.02`, sampling high-frequency 3D ridged/Worley detail from `noise_lut` + macro/hero dust density.
  - Compute real Beer-Powder attenuation + Henyey-Greenstein forward scattering + dense-edge rim glow so every dust fold, overhang, and branching filament catches crisp silver-blue / crimson backlit edges and warm internal ochre scatter.
- **Continuous zoom-in fractal LOD:** Blend band-limited 3D ridged multifractal & Worley erosion octaves smoothly as `t` shrinks (`150 ly -> 20 ly -> 3 ly -> < 1 ly`) so micro-crags sharpen instead of washing out.
- **Eliminate diagonal stipple & slices:** Render native full-resolution volumetric buffer up to `2560px` width (and high/adaptive resolution `0.75–1.0` at 4K tuned to keep `>= 60 FPS`), use Interleaved Gradient Noise (IGN) jitter instead of diagonal R2 striping, early transmittance exit (`transmit < 0.015`), and empty-space skipping.

---

## 3. Ordered Iteration Plan (Max 10 Iterations, Stop at >= 8/10)

Each iteration targets the single highest-impact flaw, verifies against the full floor, captures `capture-horsehead.mjs --iter <N>`, scores via `quality-gatekeeper` against `.scratch/nebula-hillclimb/refs/ref-01..ref-06` using `.opencode/skills/hillclimb/references/rubrics/perception.md`, commits atomically on score improvement, or reverts on stagnation/regression.

1. **Iter 1 — Baseline capture & zoom/scale/stipple triage:** Record `baseline` scores (`01`..`10`) and GPU timings; expand `b33-horsehead` macro scale ratio (`~150 ly` diameter), fix near-camera fade/clip & B33 focus offset so `04-deep-zoom-horsehead` never disappears.
2. **Iter 2 — `.cvol` v3 Dual-Scale Hierarchical format + Hero AABB stepping & tile-clamp:** Ship v3 binary container, WebGPU cache upload, uniform packing, unit tests, and dense Hero AABB interval raymarching in `phenomenon.wgsl` (proving `03`/`04` keep razor-sharp silhouette from `01` wide to `04` deep zoom).
3. **Iter 3 — Composable Macro Complex + Hero Sculptures (`Barnard 33` & `Flame`):** Upgrade `bake-nebula-volumes.mjs` with `overarching-arch`, `molecular-ridge`, `branching-dust-tree`, `reflection-cavity`, and `hero-pillar-sculpture` blocks for Orion B / `b33-horsehead`.
4. **Iter 4 — Live 3–5 tap Directional Light-Marching + Beer-Powder Mountainous Peaks:** Replace flat static shadow lookups inside `dust` with live high-frequency 3D shadow marching + warm subsurface amber scatter + crisp sunlit silver-blue / crimson backlit rims across all 360°.
5. **Iter 5 — Anti-Stipple / Full-Res Volumetric Pass + Distance-Adaptive Micro-Detail:** Replace half-res diagonal stippling with IGN jitter + full/adaptive res volumetric pass tuning while holding `>= 120 FPS @ 1080p` and `>= 60 FPS @ 4K`.
6. **Iter 6 — Starlight Halos, Foreground Stars, Color Grading & Wide-to-Deep Flow Polish:** Tune Alnitak glare, `NGC 2023` reflection wisps, overarching arch depth layering, and wide -> deep close-up transition fidelity.
7. **Iter 7–10 — Targeted Gatekeeper Flaw Closure + Blindspot Pass:** Address remaining flaws named by `quality-gatekeeper` until score reaches `>= 8/10` (run mandatory `visual-review.mjs` blindspot pass before final `SHIP`, or stop cleanly if `2` consecutive iterations fail to advance or cap `10` is reached).

---

## 4. Verification Floor & Acceptance Gate

Every kept iteration must pass ALL of:
- `npm test` (zero regressions; add unit tests for `.cvol` v3 encode/decode, uniform packing, Hero AABB math, and POI alignment)
- `npm run build` (`tsc --noEmit && vite build`, exit `0`)
- `node .scratch/nebula-hillclimb/capture-horsehead.mjs --iter <N>` (`0` console/page/WebGPU errors, HTTP `200` on `.cvol` assets, measured uncapped `'rich'` FPS `>= 120 FPS @ 1080p` and `>= 60 FPS @ 4K`)
- Visual inspection of every shot in `.scratch/nebula-hillclimb/iter-<N>/` against `.scratch/nebula-hillclimb/refs/` (wide monumental arch & 5–6% B33 scale, Flame branching tree, mid ridge & NGC 2023, close-up & deep zoom detail increase without disappearance, 45°/90°/165° 3D volume integrity, Eagle + procedural regression)
- Parallel `/code-review` (`Standards` + `Spec`) with `Model: "flash"` before concluding the session.

---

## 5. Model Delegation & Environment Guardrails

- **Delegate grunt work to cheaper models** (`invoke_subagent`):
  - `Model: "flash_lite"`: directory/manifest checks, boilerplate unit-test scaffolding, JSON recipe updates, parsing benchmark logs, verifying regression screenshots/metadata.
  - `Model: "flash"`: codebase grep/research, running/triaging test suites, and running the parallel `Standards` and `Spec` `/code-review` passes.
  - Keep core WGSL raymarch/light-march engineering, hierarchical baker math, and visual rubric scoring/blindspot adjudication on the main model.
- **Protected / untouchable files:** NEVER edit or stage `opencode.json`, `package.json`, `package-lock.json`, `.opencode/`, or `data/`. Zero new npm dependencies.
- **Dev server:** External Vite server runs at `http://127.0.0.1:5173/`. NEVER start, stop, or restart Vite.
- **Windows PowerShell hygiene:** Separate commands with `;` (never `&&`), commit via a temporary message file (`git commit -q -F ...`), never redirect `>` into tracked repo files.
- **Handover:** Leave the branch clean with a `docs/notes/two-agent-workflow.md` handover summary in the final response.
