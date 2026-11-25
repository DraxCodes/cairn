---
date: 2026-11-25
verified_against: 0904d19 + the resolve pass (GALAXY_VERSION 11, GALAXY_SHAPE_VERSION 1)
files:
  - src/render/galaxy-scene.ts
  - src/gpu/galaxy.wgsl
  - src/gpu/renderer.ts
  - src/universe/galaxy.ts
status: resolved
---

# The galaxy never gained detail as you approached it

**Symptom.** Owner, on the `perception` 8/10 that shipped in gate iteration 4: "the galaxy has no
detail to resolve at any zoom". Correct — the score was for the still at 2.6 R only, and the still
itself was already wrong, not just the approach.

**Cause (unchanged by the fix, kept because it is the whole story).** The impostor quad's world
radius is derived *from the distance*:

```ts
const footprintPx = (GALAXY_STAR_MIN_PX + (MAX - MIN) * adjustedSize) * (viewportHeightPx / 1080);
const radius = Math.max((footprintPx * distance) / focalPx, 1e-12);
```

`radius ∝ distance` exactly cancels the 1/distance projection, so every impostor was **9.3–10.1 px
across at 1080p at every camera distance**, and the disc's 55,000 stars were fixed. What the eye got
was one soft 9.7 px sprite tiled 6.5× over the disc at 2.6 R: a continuous cream carpet with a median
"blob" 400 px across and 6% of peaks carrying real contrast.

## What the first reading got wrong

The note originally concluded "to keep overdraw 1 at 1 R you need 1.34e6 stars, 22× the budget",
and pushed the real fix to "a second representation — emissive fBm or a baked structure texture".
That was wrong in one assumption: **overdraw must not stay at 1**. The owner's reference images sit
*well below* 1× coverage — 90% of the disc is black and a star is a 2 px point. Sparseness is the
look. A 1.2 px mean radius gives 0.40× at 2.6 R (resolves) and 0.06× at 1 R (individual points) with
the 55k budget already paid for, so no new subsystem is needed.

Measured on the three owner references (`.scratch/ref-compare.mjs`, `.scratch/star-profile.mjs`,
matched 640×400 1:1 crops) versus the gated still:

| metric | ref M51 | ref Milky Way | ours 2.6 R (before) |
| --- | --- | --- | --- |
| visible maxima > 0.12 | 5,497 | 7,349 | 2,035 |
| median star FWHM area | 2 px | 2 px | **400 px** |
| peaks with contrast > 0.3 | 60% | 64% | **6%** |
| median peak chroma | 0.373 | 0.118 | 0.035 |
| dark (<2% of p99) over disc | 93% | 91% | **2.7%** |

## The fix

Two footprints and two profiles, chosen by a new proximity scalar `resolve`, with the gain derived
so the flux never moves:

- `GALAXY_BOOT_STAR_*` (4.65–5.05 px) + the wide profile (`0.72·core + 0.28·w`, ∫ 0.690718) at
  `resolve` 0. This is the pre-fix sprite, which ADR-0015 pins: at the orrery the disc is an
  unresolved dust band behind the system and the wide sprite is what keeps it smooth.
- `GALAXY_STAR_*` (1.10–3.10 px) + the tight profile (`0.93·core + 0.07·w²`, ∫ 0.343501) at
  `resolve` 1.
- `galaxyGain(resolve)` holds `gain · r² · ∫shape` constant, so the field redistributes the same
  light instead of brightening or dimming as it resolves. `galaxy-scene.test.ts` pins the invariant.

### Why not `lod`

The first cut keyed all three off `lod`. It resolved the field at 2.6 R but **reverted it below
~1.3 R**: `lod = clamp01(fit · resolved · inclination)`, and `fit` is the "not overfilled" term,
which collapses to 0 once the disc overfills the frame. So the last leg of the approach put every
star back on the 9.7 px boot sprite and the deep frames were grain again — the iteration-5 gate's
binding flaw.

`lod` is the right signal for arm contrast, exposure and the HUD (it means "is the galaxy legible as
a spiral object") and the wrong signal for the sprite. The question the sprite depends on is "has
the camera left the system?". `galaxyResolve(radius, cameraToHomeM)` answers that with a seven-decade
total margin: the orrery orbits home at ~7e12 m ≈ 1.4e-8 R, while the nearest galaxy view is ~0.5 R.
The ramp is 1e-4 R → 1e-3 R — ~7,000× (four decades) above the orrery and ~500× (under three
decades) below the nearest resolved view — so no legitimate framing sits inside it, and it is
monotonic along both zoom paths (out of the system, and in through the disc). There is exactly one
crossing and no reversal to pop.

`cameraToHomeM`, not the distance to the galactic centre: home sits at 0.55 R from the centre and is
the orbit target, so the orrery and a deep zoom are the *same* point in the disc's frame and differ
only in how far the eye has travelled.

At `resolve` 0 the boot frame keeps the old sprite, footprint, gain and reveal window: with only the
resolve change in the tree the orrery capture was **byte-identical** to the baseline
(`288b3693…` on both). The bulge emission change below then re-coloured it slightly, which the owner
accepted: whole-frame mean 0.0318 → 0.0321, stdev 0.0548 → 0.0551, and the nucleus patch is unchanged
to one decimal (13.3 → 13.5 peaks per 1k px).

### The bulge

The gate's second flaw: the inner disc read as a smooth cream fill while the arms read as points.
The bulge's stars were the *largest* in the field (`size = 0.85 + 0.65·base`), which is backwards —
coverage falls with sprite area, so a dense region needs the smallest sprites. They are now the
smallest (`0.55 + 0.35·base`) with emission raised to hold the flux (`base · 1.55` vs `base · 0.72`).

Measured in isolation on the same camera (`.scratch/core-profile.mjs`, 120×120 nucleus patch): 921 →
1,010 peaks (+9.7%), lit 67.5% → 65.9%, mean 0.328 → 0.324; the arm annulus is byte-identical. The
gain is modest because in-bulge stars are only ~6% of the population inside 0.14 R — the rest are
inner-disc stars, whose sprite size this pass did not touch. `GALAXY_VERSION` 10 → 11 (the output
changed for a fixed seed, so a shared link must re-pin); `APPEARANCE_VERSION` stays 9 because no
draw changed, only the mapping from a draw to a sprite.

Result at 2.6 R (matched 640×400 1:1 crop, `.scratch/star-profile-E.mjs`):

| metric | ref M51 | ref Milky Way | ours 2.6 R | ours 1.2 R |
| --- | --- | --- | --- | --- |
| visible maxima > 0.12 | 5,497 | 7,349 | 9,774 | 3,880 |
| median peak | 0.443 | 0.509 | 0.468 | 0.387 |
| median contrast | 0.352 | 0.385 | 0.249 | 0.311 |
| median star FWHM area | 2 px | 2 px | 4 px | 2 px |
| peaks with contrast > 0.3 | 60% | 64% | 39% | 52% |
| median peak chroma | 0.373 | 0.118 | 0.106 | 0.094 |

The approach sheet is `.scratch/sheets/approach-E.png`: at 1.2 R the bright-peak count is 20,798
(4,513 before the fix), at 0.8 R 12,742 (3,981), at 0.5 R 7,811 (4,103).

## What is still not matched, and where it lives

The reference field is still brighter per unit area than ours (mean 0.040 vs 0.017–0.023 over the
disc) and its stars carry much more chroma (peak median 0.094–0.106 vs 0.118 Milky Way / 0.373 M51
with pink HII and blue OB associations). Both are properties of the **generated population**, not the
shader: `starBrightness` gives the median disc star amplitude 0.198 (a fairly flat field), and
`starColor`'s packed chroma is p50 0.069. Changing either bumps `APPEARANCE_VERSION` and re-colours
every star in every galaxy, so it was deliberately out of scope for the resolve pass.

**The home star is an annulus at 0.5 R.** With 1.1–3.1 px sprites the disc's 120 ly exclusion sphere
around home resolves into a visible cream ring ~16 px across, and its middle is empty because
`writeGalaxyFrame` deliberately skips the home star (`if (star.home) return`) and nothing else draws
it at that camera. The 9.7 px boot sprite used to smear over the hole, so this is *newly visible*,
not new. Compare `.scratch/ladder-C/d-0.50R.png` (before: solid disc) with `ladder-E` (after: ring).
Candidate fix: draw the home star in this pass once `resolve` is 1, or feather the exclusion edge.
Not fixed — the iteration-6 gate scored the artifact as it stands and 8 is ship.

## Evidence

- `.scratch/zoom-ladder.mjs` — 18 frames, 12 R → 0.5 R at the manifest composition (`--addr v1/4`
  for a rung with no system). Final frames in `.scratch/ladder-E/` (pre-bulge: `.scratch/ladder-D/`).
- `.scratch/contact-sheet.mjs` — the labelled 8-tile approach sheet the gate reads
  (`.scratch/sheets/approach-E.png`).
- `.scratch/impostor-sim.mjs` — offline rasteriser that replays the **real** `writeGalaxyFrame`
  instance buffer through a JS port of `galaxy.wgsl`, so parameter sweeps cost seconds. Validated
  against a capture before use. `.scratch/sim/resolve-{0.5,0.8,1.2}R.png` are the frames that chose
  the approach before it was implemented.
- `.scratch/ref-compare.mjs` / `.scratch/star-profile.mjs` / `.scratch/core-profile.mjs` — the
  measurement instruments; all take a file argument so any frame can be measured with the same
  definitions. `core-profile` reports peaks/1k px in a nucleus patch and an arm annulus.