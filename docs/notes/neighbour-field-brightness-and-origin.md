---
date: 2026-11-25
verified_against: c49c9bf + neighbour field (ADR-0022 items 5–7), `GALAXY_VERSION 8`
files: [src/universe/field.ts, src/universe/field-sample.ts, src/render/galaxy-scene.ts]
status: active
---

# A neighbour's brightness is not the home galaxy's

**Cause.** Two independent multipliers make a field sample dimmer than the same-shaped home star, and
neither is visible from the sampler's code:

1. **The generator folds `brightness` into the instance colour.** `writeGalaxyFrame` writes
   `star.color * (star.brightness * emissionScale)` and puts the *reveal* in the alpha slot
   (`src/render/galaxy-scene.ts`, the `pack` closure). So a home star's painted brightness is its
   luminosity, not its tint.
2. **The uniform carries a gain.** `galaxyGain(resolve)` is ≈ **4.9** at resolve 1
   (`GALAXY_GAIN 0.194` × `(BOOT_MEAN_PX/RESOLVED_MEAN_PX)²` × `BOOT_PROFILE_INTEGRAL/RESOLVED_PROFILE_INTEGRAL`),
   and `fs_star` multiplies `color.rgb` by `color.a * frame_info.y * frame_info.z`.

A field sample that reuses `starColor()` (a tint, 0–1) with a flat amplitude and a neutral uniform
(`gain = 1`, `exposure = 1`) is therefore ~5–100× fainter than a home star at the same screen footprint.
On `layer3-field-1080p` the 0.05 amplitude that looked plausible on paper rendered a 25 px smudge that
was indistinguishable from the home starfield: p99 luminance 0.24 at the *brightest* pixel in a 48 px
box, and the same box median as empty sky.

**What to do instead.**

- **Calibrate the field against pixels, not against `galaxyGain`.** Pick the amplitude by measuring a
  48 px box at a real hit target (`.scratch/field-sweep.mjs` does this by patching the two constants and
  rebuilding). Values in use: `FIELD_SURFACE_AMPLITUDE 0.30`, `FIELD_POINT_AMPLITUDE 0.60`.
- **Keep the field uniform neutral.** Giving the field `galaxyGain` to "match" the home pass multiplies
  every sample by ~4.9 and drives a 12 px smudge past the 0.79 `ceil_lum`; the tone curve then flattens
  it into a white dot, which is the failure ADR-0015 exists to prevent. The field's flux belongs in the
  instance colour.
- **A tiled smudge is denser, not brighter.** A smudge paints 200–1200 samples at the same amplitude; its
  surface brightness comes from overlap. Raising the *per-sample* amplitude to compensate for a sparse
  sample count inverts the "big and faint" law — raise `FIELD_SAMPLES_PER_PX2` instead if the disc looks
  grainy.

# The candidate walk reaches the galaxy you are inside

**Cause.** `selectField` enumerates `v1/±1..±128` from the **galaxy** address. At the root (`v1/0`) that
never includes the home galaxy, but the origin of a star scene is `v1/4`, and `v1/4` is in the walk.
`galaxyPosition(seed, v1/4)` equals the home star's own position, so the distance is the camera's few
thousand AU, `2·atan(R/d)` is ~π, and the scene draws its own disc a second time as a **2,473 px ghost**
at transmission 0.04. The first cut passed the "never draws the galaxy the camera is inside" test
because that test only ran at the root.

**What to do instead.**

- Exclude by `formatAddress(address) === formatAddress(origin)` in the walk (`src/universe/field.ts`).
- Test the exclusion at a **star** address (`v1/4.1.-2.7` → galaxy `v1/4`), not only at the root; see
  *excludes the home galaxy when the camera is inside a star* in `src/universe/field.test.ts`.
- The field is also `null` unless `RendererOptions.galaxyAddress` is set, so probe mode and the root
  camera draw no field at all.

# Selection is cached on position, packing on orientation

**Cause.** `writeField` was first keyed on
`${camera.x},${camera.y},${camera.z},${camera.yaw},${camera.pitch},${width},${height}`. Selection walks
256 candidate addresses and samples up to 3,406 stars, so an orbit — which changes only yaw/pitch and
cannot change which galaxies are nearby — paid the whole selection and sampling cost on every drag.

**What to do instead.**

- Two caches, two keys: `selectionKey = position, width, height` guards `selectField` +
  `sampleFieldGalaxy`; `key = selectionKey, yaw, pitch` guards `writeFieldFrame` (world-space samples
  → camera-relative quads and screen-space hits). Both live in `src/gpu/renderer.ts`.
- The hysteresis set (`lastFieldHeld`) is updated in the **selection** branch, not the packing branch,
  or an orbit would re-seed it from an unchanged set.
- Hits are device pixels; convert pointer coordinates with `renderPixelRatio()` from `src/lib/device.ts`
  — the same clamp the canvas backing store uses. A second copy of the clamp drifts silently.