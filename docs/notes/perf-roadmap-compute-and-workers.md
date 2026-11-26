---
date: 2026-11-26
verified_against: agent/antigravity-v2-skeleton (post-Phase 1 optimization pass)
files:
  - src/render/galaxy-scene.ts
  - src/render/v2-field-scene.ts
  - src/render/galaxy-pick.ts
  - src/gpu/renderer.ts
  - src/gpu/phenomenon.wgsl
  - src/gpu/galaxy-body.wgsl
  - src/gpu/galaxy.wgsl
  - src/universe/v2/galaxy-population.ts
status: active
---

# Performance Roadmap: WebGPU Compute Shaders & Web Workers

## Phase 1 Measured Baseline vs. Optimized (AMD RDNA 3, `1245×1274`, `rich` tier)

- `writeGalaxyFrame` (60k stars): **4.313 ms → 1.200 ms** CPU median (`C_flight` live EMA: **4.77 ms → 1.97 ms**)
- `selectV2SkyObjects` + `writeV2BodyFrame`: **3.494 ms → 0.318 ms** (`C_flight` live `v2SkyQueries`: **218 → 0** within local cell; `writeV2BodiesMs`: **2.20 ms → 0.137 ms**)
- `pickGalaxyNode` warm hover: **9.861 ms → 0.012 ms** (`A_hover` live `pickMs` EMA: **2.825 ms → 0.125 ms**)
- `C_flight` overall frame pacing: **111.2 FPS → 164.8 FPS** (`frameDeltaP95Ms`: **12.20 ms → 6.10 ms**, `cpuFrameMs`: **7.06 ms → 2.16 ms**)
- `B_nebula` volumetric raymarching (13 overlapping phenomena): `gpuMainPassMs` **4.757 ms → 3.613 ms**
- `A_orbit` galaxy HDR pass: `gpuHdrPassMs` **0.269 ms → 0.193 ms**

## 1. WebGPU Compute Shaders (Highest ROI for Remaining Bottlenecks)

### A. Prebaked Tileable 3D Noise LUT (`texture_3d<f32>`)
- **Problem.** `src/gpu/phenomenon.wgsl` (`render_nebula`, `render_supernova`, `render_rogue_star`, `render_rogue_planet`) evaluates runtime 3D `value_noise3` and `fbm3` (8–24 `hash31` calls per raymarch sample). At 13 overlapping phenomena in `B_nebula`, `gpuMainPassMs` is still **3.61 ms** on RDNA 3 and scales linearly with pixel area on 4K/DPR=2 or integrated GPUs.
- **Design.** Run a one-time compute shader at `initDevice` / `createRenderer` startup to bake a tileable `64³` or `128³` `rgba16float` (or `rgba8unorm`) `texture_3d<f32>` storing multi-octave value/Perlin+Worley channels (`R`: low-freq warp, `G`: 3-octave FBM, `B`: high-freq filament/dust, `A`: Worley cellular). Replace runtime `value_noise3` / `fbm3` loops in `phenomenon.wgsl` with hardware trilinear `textureSampleLevel` fetches.
- **Expected payoff.** **3–6× fragment speedup** on nebulae/supernovae with near-zero startup cost (<2 ms once).

### B. GPU-Side Galaxy Star Culling, Rotation & Indirect Draw
- **Problem.** During continuous flight (`C_flight`), `writeGalaxyFrame` packs 60k stars on CPU (`~1.97 ms` EMA) solely because `ADR-0008` requires double-precision `star.x - camera.x` subtraction.
- **Design.** Upload static star coordinates once per galaxy as split float32 pairs (`hi + lo`, ~48 bits mantissa precision) or galaxy-centre-relative `f32` offsets + one CPU double subtraction for `galaxyCentre - camera`, then run a WebGPU compute pass (`@workgroup_size(256)`) to apply differential rotation, home-gap fade, frustum culling, and `drawIndirect` buffer compaction.
- **Expected payoff & constraint.** Cuts `C_flight` `writeGalaxyMs` from `~2.0 ms` to `<0.05 ms` CPU, freeing CPU headroom on mobile/laptops. Must preserve `ADR-0008` precision invariants verified by `src/frame/precision-probe.test.ts` and `src/render/galaxy-scene.test.ts`.

## 2. Web Workers (Recommended Only for Initial Generation / Multi-Galaxy Streaming)

- **Target.** `generateGalaxyV2('rich')` in `src/universe/v2/galaxy-population.ts` takes **~63 ms** synchronously on boot and on every inter-galaxy travel (`start()` in `src/main.ts`), causing a noticeable single-frame hitch when jumping between galaxies.
- **Design.** Offload `generateGalaxyV2` to a module Web Worker returning `Transferable` `Float64Array`/`Float32Array` typed buffers (`positions`, `brightness`, `colors`, `sizes`, `addressLevels`, `flags`) rather than 60k JS objects. Keep a fast synchronous recipe/core preview until the worker resolves, or pre-warm neighboring galaxies when approaching a galaxy border.
- **What NOT to move to a Worker.** Per-frame updates (`writeGalaxyFrame`, `writeV2BodyFrame`, `pickGalaxyNode`) now total **<2.2 ms** during flight and **~0.08 ms** idle; `postMessage` synchronization and buffer copies would cost more than they save.
- **Why not Rust/WASM.** With TypedArray packing and WebGPU compute available, WASM adds build complexity and JS/GPU boundary marshaling without improving WebGPU throughput.
