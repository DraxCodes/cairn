# Gate brief — Layer 3, iteration 6, `perception` (the resolve pass, second cut)

**Fixed point:** the working tree of `main` at `0904d19` plus the uncommitted resolve change
(`src/render/galaxy-scene.ts`, `src/gpu/galaxy.wgsl`, `src/gpu/renderer.ts`,
`src/render/galaxy-scene.test.ts`, `src/universe/galaxy.ts`). Scored by the `quality-gatekeeper`
seat, read-only.
**Rubric:** `perception`, target 8. **Baseline:** iteration 5 scored **7/10** on this same tree's
ancestor (floor green). Its binding flaw was *"the approach loses its subject below ~1.3 R"* and its
secondary flaw was *"a smooth cream bulge next to crisp arms"*. Both are what this cut answers.
The iteration-4 8/10 remains **withdrawn** — it was scored from a single still and never saw the
approach.

## What the last gate was seeing

The first cut keyed the sprite — footprint, fragment profile and additive gain — on `lod`. That
resolved the field at 2.6 R, but `lod = clamp01(fit · resolved · inclination)` and `fit` is the
"not overfilled" term, which collapses to 0 as the disc fills the frame. So *flying in* silently
reverted every star to the 9.7 px boot sprite, and below ~1.3 R the approach dissolved into grain.
Full mechanism and measurements: `docs/notes/galaxy-never-resolves-on-approach.md`.

## What changed

**1. The sprite keys on proximity, not legibility.** A new scalar
`galaxyResolve(radius, cameraToHomeM)` answers "has the camera left the system?", ramping over
1e-4 R → 1e-3 R. The orrery orbits home at ~1.4e-8 R and the nearest galaxy view is ~0.5 R, so the
ramp sits ~7,000× (four decades) above the orrery and ~500× (under three decades) below any resolved
view: no legitimate framing is inside it, and it is monotonic along both zoom paths. Footprint
(`galaxyFootprint{Min,Max}Px`), profile blend and gain (`galaxyGain`) all follow `resolve`; arm
contrast, exposure and the HUD deliberately keep `lod`.

- `resolve` 0: the boot sprite (4.65–5.05 px, wide profile, gain 0.194). ADR-0015's dust band.
- `resolve` 1: the resolved sprite (1.10–3.10 px, tight profile), gain ≈ 2.081.
- `gain · r² · ∫shape` is held constant, so the field redistributes light instead of brightening as
  it resolves. A test pins the invariant and the endpoints.

**2. The bulge stops being the largest sprite in the field.** In-bulge stars were `0.85 + 0.65·base`
— the biggest impostors in the picture — which is backwards: at 2.6 R they summed to ~4.5× coverage
inside 0.14 R. They are now `0.55 + 0.35·base` with emission raised to hold flux
(`base · 1.55` vs `base · 0.72`). `GALAXY_VERSION` 10 → 11 (the output changed for a fixed seed, so
a shared link must re-pin); `APPEARANCE_VERSION` stays 9 because no draw changed, only the mapping
from a draw to a sprite.

## Evidence

**Approach sequence** — one camera, yaw 2.273 pitch −0.75, walked 12 R → 0.5 R of this galaxy's own
radius, 18 rungs, 1920×1080. `.scratch/sheets/approach-E.png` is a labelled 8-tile sheet
(12, 5, 3.4, 2.6, 1.8, 1.2, 0.8, 0.5 R), left to right, then the next row. Full frames in
`.scratch/ladder-E/` (`d-*.R.png`, `ladder.json`).

| rung | lit px | >0.1 | >0.5 | >0.5, iteration 5 |
| --- | --- | --- | --- | --- |
| 12 R | 807,712 | 30,840 | 13,049 | 12,219 |
| 5 R | 832,130 | 60,991 | 19,420 | 16,860 |
| 2.6 R | 834,268 | 97,659 | 24,642 | 20,368 |
| 1.8 R | 847,632 | 116,264 | 27,129 | 22,072 |
| 1.2 R | 869,523 | 111,338 | **20,798** | 4,513 |
| 0.8 R | 893,277 | 91,707 | **12,742** | 3,981 |
| 0.5 R | 848,460 | 47,489 | **7,811** | 4,103 |

The >0.5 column is the point: the deep leg of the approach is no longer dimmer than the middle.

**Stills at the seam's declared widths** (`npm run capture`, 20/20, 0 failures):
`.scratch/captures/layer3-galaxy-{1080p,1440p,2160p,2160p-scaled}.png`, the 1:1 crops
`layer3-arm-edge-2160p.png` and `layer3-home-star-1080p.png`, and the boot frame
`layer2-orrery*.png`.

**Matched 1:1 crops** (same rectangle and instrument for ours and the references):
`.scratch/ref-crops-E/ours-2.6R-arm.png`, `ours-1.2R-arm.png`, `ours-core-3x.png`,
`ref-core-3x.png`; the reviewer's frame crops are `.scratch/gate6/galaxy-core-1to1.png` and
`deep-1.2R-1to1-clean.png`.

**Star measurements** (`.scratch/star-profile-E.mjs`, 640×400 1:1 crops):

| metric | ref M51 | ref Milky Way | ours 2.6 R | ours 1.2 R |
| --- | --- | --- | --- | --- |
| visible maxima > 0.12 | 5,497 | 7,349 | 9,774 | 3,880 |
| median peak | 0.443 | 0.509 | 0.468 | 0.387 |
| median contrast | 0.352 | 0.385 | 0.249 | 0.311 |
| median star FWHM area | 2 px | 2 px | 4 px | 2 px |
| peaks with contrast > 0.3 | 60% | 64% | 39% | 52% |
| median peak chroma | 0.373 | 0.118 | 0.106 | 0.094 |

**Nucleus, before/after this cut** (`.scratch/core-profile.mjs`, same camera, 120×120 patch):
921 → 1,010 peaks (+9.7%), lit 67.5% → 65.9%, mean 0.328 → 0.324; the arm annulus is unchanged
(501 peaks, 38.0/1k, 19.3% lit). Refs for the same patch: core 89.4–95.8 peaks/1k, lit 91.7–94.3%.

**Boot frame.** With only the resolve change in the tree, `layer2-orrery` was **byte-identical** to
the baseline (`288b3693…`). The bulge emission change then re-coloured it slightly, which the owner
accepted: whole-frame mean 0.0318 → 0.0321, stdev 0.0548 → 0.0551, nucleus patch 13.3 → 13.5
peaks/1k. Successive captures of the same build differ by ~45 px of frame jitter, which is the
measurement noise floor.

**Floor (chair, this tree):** `npm run build` clean, **124.48 kB / 42.57 kB gzip** · `npm test`
**340 passed, 1 skipped** (the opt-in arm-measure harness) · `npm run capture` **20/20, 0 failures**.

**Not run:** `npm run probe:watchdog`, `npm run verify:dev`, the full probe set. The change is
render-only, but say so rather than implying a pass. `opencode.json` and `package-lock.json` are
dirty in the tree and are **not part of this change**; do not score or commit them.

## Blindspot pass (ran, but only on crops and downscales)

The reviewer is bound to `surplus/glm-5.3-flash`. It returns an **empty response** for any image
much above ~1 M px: a 1920×1080 frame and a 2-shot 1080p manifest both failed that way this run, so
whole frames could not be shown. It did answer 1,200×800 1:1 crops and a half-scale contact sheet,
in three calls (`.scratch/gate6/run-arm`, `run-b`, `run-c`; 15 findings). What they said, and the
adjudication:

| finding | what it claimed | verdict |
| --- | --- | --- |
| run-c GLM-01 **major** | the 0.5 R tile is ~90% black, no structure | **real, with an instrument caveat.** The tile the reviewer saw is a *half-scale* sheet (the full-size one exceeds its image limit), and halving a 1–2 px point field is exactly what erases it — so "no structure" is partly my downscale. The underlying limit is real and named: inside the disc the camera stands inside a sphere of stars, and 55k spread over that sphere is thin (0.5 R: mean 0.0286 over the scene area, 46% of pixels above 0.02 but only 2.6% above 0.1). Filling it needs a larger population, which the owner kept at 60k. Not fixed. |

**What the gate added, and one correction.** The gate found a 16 px cream annulus around the home
star at 0.5 R (`home-0.5R-now.png` here) and called it pre-existing because it is identical in
`.scratch/ladder-D/d-0.50R.png`. That ladder is *after* the resolve change, so the comparison does
not hold: `.scratch/ladder-C/d-0.50R.png` (before, `home-0.5R-preA.png`) is a solid cream disc. The
annulus **is introduced by this cut** — with 1.1–3.1 px sprites, the disc's 120 ly exclusion sphere
around home resolves into a visible ring, where the 9.7 px boot sprite used to smear over it; the
centre is empty because `writeGalaxyFrame` skips the home star on purpose (`if (star.home) return`)
and nothing else draws it at this camera. Candidate fix: draw the home star in this pass at deep
zoom, or feather the exclusion edge. Not fixed here — the gate scored the artifact as it stands, and
8 is ship.
| run-c GLM-02 | the nucleus drifts out of frame at 1.2 / 0.8 R | **real, framing.** The orbit target is the home star, which sits 0.55 R from the centre; approaching home necessarily carries the nucleus off-frame. The shipped wheel keeps the target centred, so this is the ladder's composition, not a render defect. |
| run-b GLM-03 **major** | vertical bar-code streaks at the bottom edge of the 1.2 R crop | **instrument bug, refuted.** The crop asked for rows past the frame's last row and `crop.mjs` clamped them, repeating one scanline. The last 8 rows of the frame measure as an ordinary star field (mean 0.033–0.039). `crop.mjs` now throws instead of clamping. |
| run-arm GLM-01, run-b GLM-02 | arm/outskirt stars are 6–14 px soft discs at 1:1 4K, repeated-stamp look | **real, and the deliberate size cue.** `size` maps to 1.10–3.10 px at 1080p, doubled at 4K; the largest are soft. This is the iteration-4 F1 spread. Judged as the cost of that cue. |
| run-b GLM-01 | the golden bar has a dark cleft at its exact centre | **real; the home-star gap plus the bar's dust lane.** The gap is intentional (D5 findability) and now follows `resolve` so it survives the deep field. |
| run-c GLM-03, run-arm GLM-03 | close cores read mustard/brown, blue-over-warm goes khaki | **palette.** Additive compositing plus a warm bulge; the known chroma gap (below). |
| run-c GLM-04, GLM-05, GLM-06 | purple haze upper-left; boot band uneven; outer planet flat | **out of scope** — sky backdrop and the Layer 2 planet shader. |

The pass did not independently find the resolve mechanism or the approach collapse; the gate should
not treat its silence on those as confirmation.

## What is knowingly not matched, and why

1. **Chroma.** Our peak chroma is 0.106 against 0.118–0.373. `starColor`'s packed chroma is p50
   0.069 and `starBrightness` is a flat 0.198 median; both are population draws, and changing them
   bumps `APPEARANCE_VERSION` and recolours every star in every galaxy. Out of scope for the
   resolve pass, per the owner's approved approach ("resolve the star field — shader + pack
   function only").
2. **Star width.** FWHM 4 px at 2.6 R against 2 px. The resolved profile still carries a small halo
   term to keep arms continuous at 1.10 px footprints; the 4K 1:1 crop is where this is visible.
3. **The 0.5 R rung** (see the table above): inside the disc at 60k stars.

## What to judge

1. **The approach sheet as a sequence.** Does each rung buy something the previous one did not —
   more stars, sharper points, visible lanes — and does the sequence hold *below 1.3 R*, where the
   last cut collapsed?
2. **The 2.6 R 1:1 crops** (whole frame and the 4K core crop) against the reference crops. Does the
   inner disc stipple now, or is it still a cream fill next to crisp arms?
3. **The 1.2 R and 0.8 R 1:1 crops.** Does this read as individual stars on black, or as noise?
4. **Boot frame.** `layer2-orrery` must still read as a smooth faint dust band behind the orrery,
   with no hard core or visible point field. Compare `.scratch/crops/boot-before.png` and
   `boot-after.png` (300×300 at 2×, same rectangle).
5. **Honesty of the remaining gaps.** If the palette or the 0.5 R rung holds the score below 8, say
   so plainly with the evidence, and say what would have to change (a population or budget
   decision), rather than folding it into the sprite work.

## What to decide

One score, 1–10, on `perception`, naming the flaws that hold it below the next level and the specific
evidence for each. Do not credit the HUD, sky density or composition: out of scope.