# Gate brief — Layer 3, iteration 5, `perception` (the resolve pass)

**Fixed point:** the working tree of `main` at `0904d19` plus the uncommitted resolve change
(`src/render/galaxy-scene.ts`, `src/gpu/galaxy.wgsl`, `src/gpu/renderer.ts`,
`src/render/galaxy-scene.test.ts`). Scored by the `quality-gatekeeper` seat, read-only.
**Rubric:** `perception`, target 8. **Baseline:** the iteration-4 score of 8
(`.scratch/runs/layer3-iteration4-gate.json`) is **withdrawn, not a baseline.** It was scored from
one still at 2.6 R, so it never saw the approach; the owner rejected it by hand. This run has no
valid prior score — treat the honest baseline as *unscored*.

## The task

Ticket 06 item 4, correction. The owner, looking at the shipped galaxy: *"the galaxy has no detail
to resolve at any zoom. The reference shots are far more like what I would expect an 8 to be."* The
confirmed mechanism (`docs/notes/galaxy-never-resolves-on-approach.md`): the impostor quad's world
radius was derived from the distance, so `radius ∝ distance` **exactly cancels the projection**. Every
star was a 9.7 px soft sprite at every camera distance, the 55k disc stars were fixed, and the field
was one continuous cream carpet — no structure existed at any scale to resolve into.

That was not only an approach defect: the gated 2.6 R still was already wrong on its own terms.
Measured against the owner's three reference images (matched 640×400 1:1 crops,
`.scratch/star-profile.mjs`):

| metric | ref M51 | ref Milky Way | ours 2.6 R, before |
| --- | --- | --- | --- |
| visible maxima > 0.12 | 5,497 | 7,349 | 2,035 |
| median star FWHM area | 2 px | 2 px | **400 px** |
| peaks with contrast > 0.3 | 60% | 64% | **6%** |
| median peak chroma | 0.373 | 0.118 | 0.035 |
| dark (<2% of p99) over disc | 93% | 91% | **2.7%** |

## What changed

Two footprints and two fragment profiles, selected by the **existing `lod`** — no new subsystem, no
new population, no new pass:

- `lod` 0 (orrery / boot): the old 4.65–5.05 px sprite and the old wide profile
  (`0.72·core + 0.28·w`, ∫ 0.6907). ADR-0015 pins that frame as a smooth dust band, and it is
  **unchanged**: the pre/post captures agree to four decimals (mean 0.0297, stdev 0.0464).
  Verified by stashing the two source files and re-capturing `layer2-orrery`
  (`.scratch/captures/B-layer2-orrery.png` vs `A2-layer2-orrery.png`).
- `lod` 1 (the galaxy is legible): a 1.10–3.10 px footprint with a tight core
  (`0.93·core + 0.07·w²`, ∫ 0.3791). The scale spread is real per-star, which closes the
  iteration-4 nit F1 (uniform pebbles with no size cue).
- `galaxyGain(lod)` holds `gain · r² · ∫shape` constant, so the field redistributes the same light
  rather than brightening or dimming as it resolves. A test pins the invariant across the crossfade.

`lod` is already 1 by 20 R, so the entire approach (12 R → 0.5 R) is in the resolved regime and no
rung of the ladder straddles the crossfade: there is no transition to pop.

## Thesis the artifact is scored against

Spec §7 row 3 and the owner's words: a galaxy should be something you **approach and resolve** — a
point cloud at distance that becomes individual stars in dark lanes as you close, the way the
reference images read. Shape and size laws are accepted and frozen; the owner explicitly did not
ask for new colour or star count ("colours/star count of references not exact").

## Evidence

**Stills — the seam's declared widths** (`npm run build && npm run capture`, 20/20):
`.scratch/captures/layer3-galaxy-1080p.png`, `layer3-galaxy-1440p.png`, `layer3-galaxy-2160p.png`,
`layer3-galaxy-2160p-scaled.png`; 1:1 crops `layer3-arm-edge-2160p.png`, `layer3-home-star-1080p.png`;
boot frame `layer2-orrery.png`, `layer2-orrery-1440p.png`, `layer2-orrery-2160p.png`.

**The approach pass (the thing the last gate could not see).** One camera, yaw 2.273 pitch −0.75,
walked from 12 R to 0.5 R of this galaxy's own radius, 18 rungs, 1920×1080:
`.scratch/sheets/approach-B.png` is a labelled 8-tile sheet (12, 5, 3.4, 2.6, 1.8, 1.2, 0.8, 0.5 R) —
read it as a sequence, left to right then next row. Full frames in `.scratch/ladder-B/`
(`d-*.R.png`, `ladder.json`). Per-rung measurements:

| rung | lit px | >0.1 | >0.5 |
| --- | --- | --- | --- |
| 12 R | 807,345 | 30,135 | 12,219 |
| 5 R | 830,353 | 57,442 | 16,860 |
| 2.6 R | 830,978 | 90,133 | 20,368 |
| 1.8 R | 842,628 | 106,613 | 22,072 |
| 1.2 R | 945,246 | 125,028 | 4,513 |
| 0.8 R | 991,276 | 60,821 | 3,981 |
| 0.5 R | 955,561 | 24,752 | 4,103 |

The >0.5 collapse below 1.2 R is stars leaving the frame as the camera enters the disc (the framing
puts the nucleus off-centre), not dimming: per-star peak luminance is unchanged.

**Matched 1:1 crops** (same rectangle, same instrument):
- `.scratch/ref-crops-B/A-2.6R-arm.png` (ours at 2.6 R) vs `.scratch/ref-crops-B/ref-m51-arm.png`
  and `ref-mw-arm.png`.
- `.scratch/ref-crops-B/A-1.2R-arm.png` (ours at 1.2 R).
- Before: `.scratch/ref-crops/ours-2.6R-arm.png` — the same crop from the withdrawn 8/10 frame.

**Population/star measurements** (`.scratch/star-profile.mjs`, `.scratch/ref-compare.mjs`), after:

| metric | ref M51 | ref Milky Way | ours 2.6 R | ours 1.2 R |
| --- | --- | --- | --- | --- |
| visible maxima > 0.12 | 5,497 | 7,349 | 9,564 | 3,577 |
| median peak | 0.443 | 0.509 | 0.436 | 0.357 |
| median contrast | 0.352 | 0.385 | 0.242 | 0.291 |
| median star FWHM area | 2 px | 2 px | 4 px | 2 px |
| peaks contrast > 0.3 | 60% | 64% | 37% | 48% |
| median peak chroma | 0.373 | 0.118 | 0.094 | 0.071 |

**Floor (chair, this tree):** `npm run build` clean, **123.96 kB / 42.36 kB gzip** · `npm test`
**338 passed, 1 skipped** (the opt-in arm-measure harness) · `npm run capture` **20/20, all galaxy
shots `expectGalaxyLod 1`**.

**Not run:** `npm run probe:watchdog`, `npm run verify:dev`, the full probe set
(`probe:state`/`travel`/`compass`/`pan`/`masks`/`ladder`/`live`) — the change is render-only, but say
so rather than implying a pass. `opencode.json` and `package-lock.json` are dirty in the tree and are
**not part of this change**; do not score or commit them.

**Blindspot pass: attempted, could not run.** The reviewer is bound to `surplus/glm-5.3-flash`, and
it answered the text-only control (0 findings) but returned an **empty response** for every
image-bearing manifest: 7 shots, 4 shots and a single 1920×1080 shot all failed the same way
(`.scratch/gate5/probe1/findings.glm.untrusted.json` records `"error": "empty response"`). No image
could reach it, so the pass is recorded as **skipped (reviewer image-blind this run)** and was not
replaced by another seat's model.

## What is knowingly not matched, and why

The references are still brighter per unit disc area (mean 0.040 vs 0.017–0.023) and much more
chromatic (peak chroma 0.094 vs 0.118–0.373; their field has pink HII knots and blue OB
associations). Both are properties of the **generated population** — `starBrightness` gives the
median disc star amplitude 0.198 (a nearly flat field) and `starColor`'s packed chroma is p50 0.069 —
not of the impostor pass. Changing either bumps `GALAXY_VERSION`, re-colours the boot band, and was
outside the approach the owner approved ("resolve the star field — shader + pack function only").
Judge the resolve, not the palette; but if the palette alone holds the score below 8, say so plainly
with the crop that shows it.

## What to judge

1. **The approach sheet as a sequence.** Does each rung buy something the previous one did not —
   more stars, sharper points, visible lanes — or does the field only get bigger?
2. **The 2.6 R 1:1 crop** against the two reference crops. Is it a star field, or still a cloud with
   points on it?
3. **The 1.2 R crop and the 0.8/0.5 R tiles.** At close range, does it read as individual stars on
   black, or as noise?
4. **The bulge.** The inner disc still reads as a smooth cream region (the bulge is 5.6% of the
   population inside 0.14 R — genuinely unresolved, as a real core is). Is that acceptable drawing,
   or does it read as a defect next to the resolved arms?
5. **Boot frame regression.** `layer2-orrery` must still read as a smooth faint dust band behind the
   orrery, unchanged from `B-layer2-orrery.png`.

## What to decide

One score, 1–10, on `perception`, naming the flaws that hold it below the next level and the specific
evidence for each. Do not credit the HUD, sky density or composition: out of scope.