---
date: 2026-11-28
verified_against: 81f6bb8
files:
  - tools/bake-nebula-volumes.mjs
  - tools/nebula-bake-manifest.json
  - src/gpu/phenomenon.wgsl
  - src/gpu/nebula-volume-format.ts
status: active
---

# Full-3D `.cvol` v3 Nebula Baking & WGSL Raymarching Traps

1. **Flat Z-slabs and 2-plane gas-vs-dust splits look like a cardboard "slice" when orbited (~45°–165°).**
   - **Cause.** Global front Z cuts (`smoothstep(-0.02, -0.14, pz)`), thin planar walls (`zCenter` / `zThickness`), smooth ovoid `outerEnv` envelopes, and offsetting Hero gas behind Hero dust (`wz + 0.12` vs `wz - 0.08`) make nebulae collapse into pasted 2D plates at oblique and top-down angles (`tools/bake-nebula-volumes.mjs`).
   - **What to do instead.** Use full-3D aspect proportions (`[1.85, 1.62, 1.68]` for complex regions), turbulent `rSph`/`rBox` outer falloff, curved 3D shell/bowl walls (`archRadiusZ`, `bowlCurveX`, `bowlCurveY`), carved asymmetric multi-lobe molecular continents (`wingForwardZ`, `lobes`, `outer-filament-halo`), 3D-embedded internal dust lanes across `z ∈ [-0.5, +0.5]`, and localized cylindrical `sightlineClear` channels in front of close-up landmarks instead of global Z-plane cuts.

2. **Geometric Hero sphere masks (`w_h0` / `w_h1`) stamp circular shell seams.**
   - **Cause.** Attenuating macro gas/dust, blending `phys.b` light, raising `close_rim_boost`, or step-jumping `dust_ext_scale` (`5.8` -> `42.0` / `62.0`) on `w_h0 > 0.02` or `w_h1 > 0.001` (`src/gpu/phenomenon.wgsl`) carves visible spherical rings even where Hero air is empty (obvious in top-down `08b-top-65` and deep zoom).
   - **What to do instead.** Gate all Hero macro carving, light blending, shadow sampling, close-rim boost, and `dust_ext_scale` smoothly by actual sampled Hero material density (`h0_mat`, `h1_mat`) rather than geometric bounding-sphere weights.

3. **Constant tiny `min_dt` inside Hero bounds causes deep-zoom black eclipse rings.**
   - **Cause.** Clamping `min_dt` inside `hero_blend` to a fixed tiny value (`0.0022`) lets rays passing through empty air inside a Hero bounding sphere burn all `max_steps` before reaching background emission at `t_end` (`src/gpu/phenomenon.wgsl`).
   - **What to do instead.** Scale Hero minimum step size relative to remaining path (`min_dt = mix(floor_dt * 0.82, floor_dt * 0.36, smoothstep(0.05, 0.55, hero_blend))`) and retain empty-space skipping (`t = min(t_end, t + dt * 1.48)` when `phys_coarse.r + phys_coarse.g < 0.006 && w_h0 <= 0.001 && w_h1 <= 0.001`).

4. **Jimenez IGN produces a slanted moiré dot-grid on steep dark dust without TAA.**
   - **Cause.** On native `1:1` passes without temporal accumulation, Jimenez's `fract(52.9829189 * fract(dot(px, vec2f(0.06711056, 0.00583715))))` is a near-periodic lattice whose phase variation across high per-step dust opacity prints diagonal hatch lines onto cloud surfaces (`src/gpu/phenomenon.wgsl`).
   - **What to do instead.** Use a decorrelated integer bitwise spatial hash (`[0.15, 0.85)`) in `ign_jitter` combined with a soft-knee macro extinction ramp (`macro_ext_knee = mix(0.28, 1.0, smoothstep(0.08, 0.50, dust_e))`) and softer macro dust scatter albedo so thick dark clouds stay velvety smooth.

5. **Performance floor & multi-angle visual proof (`>= 120 FPS @ 1080p`, `>= 60 FPS @ 4K` on `'rich'`).**
   - **Cause.** Naive 3-tap multi-volume live shadows (`45+` texture fetches/step) and unfiltered `4K` native raymarching cut FPS below half; meanwhile front + 45°/90°/165° orbits alone missed planar Flame disc/slice artifacts visible only at ~65° oblique and ~65° top-down.
   - **What to do instead.** Keep the 2-tap single-volume live shadow march (`sample_dust_shadow_fast`), `max_steps <= 48` (wide `40`), and adaptive volumetric target sizing (`computeVolumetricTargetSize`: `1:1` up to `2560×1440`, `0.65×` at `4K`), and always include `~65° oblique` and `~65° top-down` orbital views in validation captures.
