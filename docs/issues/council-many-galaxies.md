# Council — many galaxies in the field

**Convened:** 2026-11-25, owner's instruction.
**Fixed point:** `c49c9bf` on `main`. The working tree has owner changes in `opencode.json` and
`package-lock.json` only; they are excluded from this decision and from every commit.
**Status:** round 1 open; no code written.
**Seats:** chair `task-orchestrator`, shape `plan-architect`, experience `quality-gatekeeper`,
risk `security-auditor`. All read-only, all text-only output.

**Owner's settled choices that scope this council:**

- The cut is **(b) then (a)**: neighbours in every existing scene first, the `v1/` root camera as a
  second slice over the same population. Not a separate field scene now.
- **`/council` runs first**, before the spec.
- The galaxy shape/size law is **frozen** (arms, sweep, pitch, bulge, bar, halo, dust, colour, and the
  0.5e20–9e20 m radius range are accepted).
- The 60,000-star population per galaxy is **frozen**; denser fields are not bought by raising it.
- Deferred, not in scope: the two-hue palette vs pink HII / blue OB; 4 px star FWHM at 2.6 R; the
  0.5 R rung; the 16 px home-star annulus.

## 1. Question, constraints, non-goals

> **What makes a field of galaxies read as enormous from inside a solar system, and what is the
> cheapest honest render set that puts real neighbouring galaxies in the open sky without generating
> a population for each one?**

Constraints that cannot move:

- **ADR-0022:** one object class, three appearances by distance (resolved / smudge / point). The point
  tier is *deliberately ambiguous* and is the largest tier. The diffuse backdrop may stay texture but
  may **not** draw discrete, clickable-looking points. Appearance depends on a second axis too:
  looking into the disc plane is occluded by the disc band; looking out of it, galaxies show through.
- **ADR-0011:** every drawn light is a rendered address. A galaxy impostor must carry its address.
- **ADR-0015:** the resolved tier respects `ceil_lum` 0.79. A neighbour is visible because it is big
  and faint, never because it is bright; the home star (0.887) stays brightest.
- **ADR-0020:** composition is the lever. Disc-band fraction vs populated open sky is a checkable
  scale figure.
- **`stage0.wgsl` is orientation-only** (a position term bands from float precision, ADR-0002).
  Distant galaxies cannot live there; they are addressed objects at real distances.
- **Shipped state is one galaxy per frame.** `writeGalaxy`/`galaxyParams` and the HDR pass assume a
  single galaxy; a second one is a real seam, not a loop.
- Fixed point `c49c9bf`; `GALAXY_STREAM_VERSION`, `GALAXY_SHAPE_VERSION`, `APPEARANCE_VERSION` re-roll
  content and may not move without asking. `GALAXY_VERSION` is the content key.
- Never touch `opencode.json`, `package-lock.json`, the `ugb-` seeds in `capture/shots.json`,
  `window.__ugb`.

Non-goals for this cut:

- The `v1/` root camera (slice 2 of the same population).
- Re-tuning the shape/size law or the 60k population.
- Travel rework, sectors as places, time acceleration.
- Mobile; new dependencies; any new asset pipeline.

## 2. The numbers that bound every option

From `docs/notes/galaxy-field-cost-and-apparent-size.md`, measured at `0ad6296`:

- `generateGalaxy(seed, addr, 'rich')` ≈ **97.8 ms** per galaxy (60k stars + local field).
  `galaxyShape` + `galaxyRadiusM` ≈ **0.014 ms** — a factor of ~7,000.
- `GALAXY_SPACING_M` = **2 Mpc**. Apparent diameter of the nearest neighbours: `v1/1` **1.637°**,
  `v1/2` 0.134°, `v1/3` 0.640°, `v1/4` 0.330°, `v1/5` 0.409°, `v1/6` 0.595°.
- At 1080p / ~50° vertical FOV (~21.6 px/deg) the largest nearest neighbour is **~35 px across**; a
  typical one is **3–14 px**. The field is the smudge/point tier by construction; Andromeda-tier
  structure needs a camera within a few hundred kpc (a deliberate approach).
- `layer3-sol-1080p` shows the disc band across roughly **a third of the frame**; the open sky is
  currently filled by `stage0`'s three unaddressed point layers.
- The galaxy wheel ceiling is 12 R. Reaching 2 Mpc would need **21 R** for the 95 kly galaxy and
  **375 R** for a 5 kly one — the wheel's unit is "multiples of this galaxy's radius", so widening it
  is a frame change, not a zoom-range change.

## 3. Options brief — the tier representation

This decision adds no stack, library or dependency: all options are in-repo TypeScript and the
existing WGSL, no new assets, no licence surface. The options are **shapes**, and the cost that
separates them is draw calls and particle counts, not packages.

| Option | Shape | What it buys | What it costs / risks |
| --- | --- | --- | --- |
| **A. Billboard per galaxy** | one instanced quad per visible galaxy, appearance (arms count, pitch, bar, dust, colour, tilt/roll) derived from `galaxyShape` in a shader or a small baked atlas | cheapest: tens of draws for a whole sky; a smudge is a sprite, which is what it looks like | an impostor of an impostor; must not read as a sticker — orientation and limb-darkening have to be right, and it cannot resolve |
| **B. Coarse point sample** | 200–800 impostors per visible galaxy sampled from the disc law, LOD by pixel size, reusing the existing impostor shader | honest continuum: the smudge *is* the disc law at low resolution and the same law when close; already-addressed points | N×800 particles; at 3 px a sparse sample sparkles instead of glowing; needs a density/flux floor and a sampling rule that tracks `galaxyResolve` |
| **C. Hybrid by tier** | A for the point tier, B for the smudge tier, full `generateGalaxy` only for the resolved handful | representation follows the tier, which is ADR-0022's actual claim | two/three code paths, and a tier-boundary seam that must not pop |
| **D. Minimal** | a handful (≈20–30) of billboards, nearest only, no continuum and no resolved integration | proves the composition and the capture for days of work | defers the continuum; leaves "many are galaxies" as a claim rather than a look |

## 4. Trade-off rows every seat must take a position on

- **T1 — Set composition.** How many galaxies are drawn, chosen by apparent brightness, by sky area,
  or by a fixed nearest-N? Does the count vary with FOV and resolution? (Ticket 06 leaves galaxy
  count and the selection rule open.)
- **T2 — The seam.** Extend the existing one-galaxy HDR pass to N draws, or add a separate additive
  galaxy pass beside it? Which keeps `ceil_lum` 0.79 enforceable and testable?
- **T3 — Occlusion honesty.** Analytic plane test (`dot(viewDir, planeNormal)`) vs true depth against
  the disc band vs none. The anisotropy is the ADR's whole claim, so "none" forfeits the test — but
  an analytic fade must not look like a fog slider.
- **T4 — Identity.** Hover name (ticket item 5) in this cut, or draw-only? Every smudge without an
  answer is a promise the world cannot keep (ADR-0022), but hover needs a hit target, which is a
  render-set question.
- **T5 — Popping.** Hysteresis vs a fixed threshold vs a fade band. What artifact is acceptable at the
  frame edge, and what must the capture never show?
- **T6 — The resolved promise.** Does this cut include a resolved neighbour (needs a second, closer
  camera or a deliberately close galaxy), or ship smudges only and accept that "resolved" is evidenced
  later?

## 5. Evidence that would settle the decision

- A **first-three-seconds capture**: a solar system, standing still, with neighbouring galaxies visible
  as smudges in the open sky and the disc band reading as nearer and richer. Scored on "can a viewer
  tell this is enormous before anything moves?" (ticket 06 item 7).
- A **multi-galaxy field capture**, and one of the same galaxy from orbit.
- The sky **under `ceil_lum` 0.79**.
- **Disc-band vs populated-open-sky fraction** of the frame, as a number.
- `npm run build`, `npm test`, `npm run capture` green.

## 6. Seat brief

Each seat returns **at most 400 words**: its proposal, why, cost, risk, and what would change its
mind. No code, no implementation plan, no prototype. The experience seat also drafts the experience
thesis (the three-second read, the first-run path, the copy voice, one moment that should feel good,
the friction to avoid) and does **not** score — no artifact exists. The risk seat names the top
failure mode and the red-team list. The chair triages, recommends, and records dissent.

---

## 7. Proposals (round 1, unedited)

### 7.1 Chair — `task-orchestrator`

Drafted blind, before any seat returned, and held outside this file until round 1 closed.

**One selection pass + one field draw, two tiers of representation, and "resolved" is not a third
tier — it is the existing galaxy scene.**

1. **Selection** (`src/universe/field.ts`, new, pure): enumerate galaxy addresses from the root
   layout, compute apparent size from `galaxyRadiusM` and `galaxyPosition`, keep the top N with a
   hysteresis band. No `generateGalaxy` on this path at all.
2. **Point tier** (below ~2 px): one instanced billboard per galaxy, tinted and flattened from
   `galaxyShape`.
3. **Smudge tier** (2–40 px): coarse point sample, ~300–800 impostors from the disc law,
   flux-preserving so total brightness is constant as the sample thins. Reuses the existing impostor
   shader.
4. **Resolved tier**: the existing galaxy scene, entered by approach. Do not build a resolved
   neighbour in the field view — at 2 Mpc it cannot exist.

Positions: **T1** select by apparent solid angle, N scales with FOV, cap ~64. **T2** a separate
additive field pass so `ceil_lum` is testable on the sum. **T3** analytic plane test whose attenuation
comes from the band's measured profile. **T4** hover in this cut — a smudge that cannot answer is the
defect ADR-0022 names. **T5** hysteresis plus a fade band. **T6** defer; the resolved tier is the
existing galaxy scene.

*Cost:* ~64 billboards + ~64×600 points ≈ 38k impostors. *Changes my mind:* sparkle at 3–14 px forces
a billboard for the smudge tier; or a separate pass duplicates too much compositor to keep in step.

### 7.2 Shape — `plan-architect`

**Seam.** Not in `renderer.ts` or `galaxy.wgsl`. The pass is already one instanced draw into one HDR
buffer behind one tone curve, and the instance record already carries a camera-relative centre, a
*world-space* quad radius (so screen size is per-instance) and rgb+alpha. What is single-galaxy is
`writeGalaxyFrame` (writes from index 0, takes one `Galaxy`) and the shared uniform's
`resolve`/`gain`/`exposure`. So the seam is pack-time: an offset parameter, per-galaxy amplitude
folded into the instance record, and `GALAXY_MAX_INSTANCES` becoming a budget rather than one tier's
size. One commit; the existing call passes offset 0 with K=1 and stays byte-identical.

**Prices.**

- **A billboard:** +WGSL module, +pipeline, +vertex format, +a second appearance law that can drift
  from `galaxyShape`. Deletable, but two ways to draw a galaxy is the real cost.
- **B point sample:** one pure selector, one sampler, one packer parameter, one constant. No shader,
  pipeline or buffer. Exact revert.
- **C:** A + B + `generateGalaxy`, plus two tier boundaries to hold non-popping. You cannot remove A
  later without changing the smudge look — worst reversibility.
- **D:** A with N fixed; the fixed list *is* T1, so D defers the ticket's question.

**Positions.**

- **T1:** nearest-N ranked by apparent diameter, not brightness — ADR-0015 makes visibility
  big-and-faint, so brightness ranking selects the wrong set and fights the ceiling. N fixed (~20);
  pixels scale with resolution, count does not. Candidates from address space via `galaxyPosition` +
  `galaxyShape` (0.014 ms), never `generateGalaxy`.
- **T2:** extend. Accumulate before the tone curve so N galaxies share one 0.79 shoulder; a separate
  additive pass tone-maps each galaxy and cannot enforce one ceiling.
- **T3:** analytic, per-instance, CPU-side transmission from the disc-plane normal — testable without
  a GPU, which is what the claim needs. Not depth: the pass has none by design and the band is
  additive.
- **T5:** hysteresis on rank, N → N+2. A fixed threshold pops whenever two galaxies trade places.
- **T6:** no. A resolved neighbour needs a few-hundred-kpc camera and a 21 R wheel — a frame change,
  not this cut.

**Build B, small:** selector → packer offset → buffer. It defers A and the resolved tier; D is B at
N=8, so D collapses into it. Change my mind: if the 35 px neighbour (`v1/1`) reads as grain rather
than a smudge in the three-second capture, that one object gets a billboard — C arriving by evidence.

### 7.3 Experience — `quality-gatekeeper`

**Three-second read (still, no input).** The frame has one axis, not two. A band occupies ~a third of
the frame and nothing behind it shows through. The rest is open and holds a *magnitude sequence*: one
elongated blob ~35 px across — bigger than any star, lower at its peak — about a dozen 3–14 px marks,
and stars. The conclusion the viewer forms is not "pretty" but "I am inside something flat, and it is
thin."

**First-run path.** Boot → orrery, band already up, smudges already placed. Nothing streams in, fades
up, or settles after the first frame. Look → notice → hover; no unlock, no reveal, no copy until
asked.

**Copy voice.** One name. Plain, pronounceable, no "Galaxy X — 2.1 Mpc", no adjective, no status line.
If this cut ships draw-only, that is the friction stated plainly: the frame's loudest question has no
answer, and the only other answer is a 2 Mpc trip the camera cannot yet make.

**Moment that should feel good.** The band's edge. The eye follows the dense band to where it stops,
and in the first centimetre of open sky outside it sits the 35 px smudge. The nearest galaxy in the
sky is hugging the thing that hides galaxies.

**Friction to avoid.** Wallpaper — see below.

**Sky criteria for an 8**

- Band ≈ ⅓ of frame, hard silhouette, feather ≤ ~4 px; **zero smudges inside it**.
- Exactly 1–2 at 25–35 px; ≥10 in 3–14 px. That spread *is* the sequence.
- The 35 px object elongated, soft-peaked (big and faint, not bright), orientation unrelated to the
  band's axis.
- Ambiguous points metrically indistinguishable from stars: same size, brightness and chroma
  distribution.
- Density must vary — sparse out of plane, thickening toward the band.
- Wallpaper tells: even dot density across the whole frame; smudges of one size or even spacing;
  round evenly-lit sprites; any smudge crossing the band. These read as paint, not depth.
- All under 0.79; nothing competes with the home star.

**Positions**

- **T3 — analytic, not smooth.** Threshold plus narrow feather keyed to the band's silhouette; a
  cosine over 30° is a fog slider and forfeits the read.
- **T4 — hover, smudges only.** The 35 px blob is the one object that asks. Answering a 3 px point
  costs nothing and collapses no ambiguity — the ambiguity is visual, not informational. Copy is the
  name alone.
- **T5 — hysteresis, dead zone ~2×.** No alpha visible in a still; never catch a smudge
  half-present. Tier boundary monotonic in size.
- **T6 — defer, and pay for it.** Field capture evidences 2 of 3 tiers; the continuum is then
  asserted, so it needs a second camera or an explicit note. Don't re-prove resolved here.

**Options**

**C**, narrowly: **A** for billboards, **B** only above a ~8 px floor, never `generateGalaxy` in the
field. **A alone** earns the 8 cheapest but leaves `stage0`'s points unaddressed — right look, a lie.
**D** is a rehearsal, not the cut. **B alone** risks 3 px sparkle.

### 7.4 Risk — `security-auditor`

**Stack (confirm/refute):** Confirmed — all four options are in-repo TypeScript plus the existing
WGSL; no new dependency, asset pipeline, stored data or secret surface. `galaxyPosition` is pure and
total; the only cache in these files is an in-memory `WeakMap` keyed on `Galaxy` objects, so nothing
persists and nothing is committed.

**Top failure mode: an impostor drawn without a resolvable address (ADR-0011 regression).** Every
option adds drawn lights; A/D billboards are exactly "a light with nothing behind it", and a hover
hit target resolved from a list other than the render set names the wrong galaxy. That is
correctness-as-security: the world's contract, not a visual bug.

**Red-team list**

- Selection by apparent brightness or sky area makes the count vary with FOV and resolution — a 4K or
  wide-FOV blowup. Nearest-N from address numerals is total and ~0.014 ms each; cap it by a constant,
  invariant to FOV.
- Hostile deep addresses: `galaxyPosition` is total with no loop; only an enumeration fed a
  caller-supplied range is unbounded. Never trust a range from outside the seed.
- `generateGalaxy` is 97.8 ms — any camera-motion path that re-runs selection or generation stalls
  for seconds. Selection recomputes on travel, not per frame; two resolved galaxies ≈ 200 ms without
  a bounded cache.
- Cached 60k-star populations keyed by address and retained forever grow without bound.
- Precision: at root distance 6.5e22 m, one f32 ULP ≈ 4e15 m — a whole galaxy inside one quantum.
  Root-frame metres must never be merged with star-local metres before the per-galaxy, camera-relative
  double subtraction (ADR-0008).
- The 40 ms/60-frame watchdog governs one galaxy; a multi-galaxy pass without its own ceiling spins
  past it at 4K.

**Positions.** **T1** fixed, capped, FOV-invariant nearest-N. **T2** separate additive pass — N-draw
HDR makes `ceil_lum` 0.79 untestable and stacks additively past the ceiling. **T3** analytic plane
test, geometry-keyed; never a fog-like slider. **T4** hover only if the hit target *is* the render
set; otherwise draw-only, and no discrete clickable-looking points (ADR-0022). **T5** hysteresis; a
pop inside the first-three-seconds capture is the one unacceptable artifact. **T6** smudges only.

**Supply chain:** A none (in-repo shader, atlas from own law); B none (reuses the impostor shader);
C none but three code paths triple the ADR-0011 audit surface; D none (subset of A).

**Would change my mind:** a provable FOV-invariant bound on drawn count, or an owner decision
accepting tiered billboards as backdrop rather than world.

## 8. Critiques — one contested round, settled by code

The seats diverged on **T2 only**; everything else was either unanimous or a wording correction. The
skill's round 2 is a red-team of other seats' proposals; here that would have re-read the same three
proposals to argue one row whose answer is in the source, so the chair settled it with evidence and
recorded the reasoning. That is a deliberate saving, not a skipped round: if the owner overturns the
T2 position, a real round 2 is the next step.

### 8.1 T2 — shape wins, and the minimal shape is neither proposal

Both seats are right about the constraint and each proposed more than the constraint needs.

- `renderer.ts:783` — `hdrPass.draw(6, lastGalaxy.count)` into **one** `galaxy hdr` texture.
- `galaxy.wgsl:106–126` — `fs_composite` samples that texture once and applies `ceil_lum = 0.79` to
  the **sum**. So the existing architecture already tone-maps the accumulation, not the draw.
- Risk's "N-draw HDR … stacks additively past the ceiling" is true only of *multiple composite
  passes*. It is not true of extending what the one HDR pass accumulates, which is shape's point.
- Shape's "pack offset in one buffer" is not needed either. The field's instance record has the same
  shape (camera-relative centre, world-space quad radius, rgb+alpha), so it can be a **second
  instance buffer, the same pipeline, the same shader, a second bind group** with field
  `gain`/`resolve`/`exposure`, drawn into the **same HDR target before the single composite**.

**Position: one HDR target, two draws, one composite, no new WGSL.** This is smaller than shape's
pack-offset (no shared-buffer stride/offset bookkeeping) and strictly safer than risk's separate pass
(one shoulder by construction). Reversibility: delete one buffer, one bind group, one draw; the
existing path is untouched.

**Residual cost, named:** the field draw must run in scenes where `lastGalaxy` is null, so the
`if (lastGalaxy && lastGalaxy.count > 0 && hdrView)` guard at `renderer.ts:768` becomes
`if (hdrView && (lastGalaxy?.count ?? 0) + fieldCount > 0)`. That is the real seam in `renderer.ts`,
and it is one condition.

### 8.2 A vs B — B alone first, A only on evidence

The experience seat asked for C narrowly (A for billboards, B above an ~8 px floor); the shape seat
asked for B alone first. These are the same build with different *order*, and the shape seat's own
falsifier names the join: *if `v1/1` at 35 px reads as grain, that one object gets a billboard.*

**Position: build B. Do not build A until a capture says B cannot hold the 35 px object.** B alone has
an exact revert and adds no shader; A adds a second appearance law that can drift from `galaxyShape`,
which is the one thing the frozen shape law cannot tolerate. The experience seat's 8/10 criteria are
the test that promotes A, not an argument to build it speculatively.

### 8.3 T1 — the ticket's word "brightness" is wrong under ADR-0015

Ticket 06 item 6 says "selected by apparent brightness". ADR-0015 makes a neighbour visible because
it is **big and faint**, and the ceiling caps brightness; a brightness ranking therefore selects the
objects the tone curve will suppress and omits the large dim ones that carry the read. Both shape and
risk rank by apparent **diameter**; the experience seat's criteria are written in pixels.

**Position: rank by apparent angular diameter (solid angle), fixed N, FOV-invariant, hysteresis
N → N+2.** The spec must record this as a correction to the ticket's wording, not a change to the
ticket.

### 8.4 The unmapped address (risk, upheld)

The instance record is `position(3), radius(1), rgb+alpha(4)` — **eight floats, no address**
(`galaxy-scene.ts:208`). Today one galaxy per draw makes identity implicit. With a field, the packed
order is the *only* mapping from a drawn light to an address. Therefore:

- the hover hit target must index **the same packed array that was uploaded**, never a re-derived
  selection (risk's top failure mode, exactly);
- a unit test must assert `hit(i).address === packed[i].address` for every i, and that
  `packed.length === fieldCount` — a mismatch is the ADR-0011 regression, not a visual bug;
- the selection's rank and the packer's order must be one function, not two that agree by luck.

### 8.5 Unanimous, no argument needed

T3 (analytic, geometry-keyed, threshold not slider — "zero smudges inside the band" makes it
testable), T4 (hover in this cut, smudges only, target from the render set), T5 (hysteresis, no pop in
the still), T6 (defer the resolved tier; the orbit capture already evidences it). No `generateGalaxy`
in the field path, from all four seats.

## 9. Experience thesis

Drafted by the experience seat; accepted with one chair edit — the word "unresolved" replaced by
"ambiguous", because it is the ADR's term and the ambiguity is the feature.

> From inside a solar system, standing still, the frame reads as **one place with a shape**: a hard
> band about a third of the frame, and beyond its edge an open sky holding a *sequence* — one soft
> elongated smudge at 25–35 px, a dozen 3–14 px marks, then points that are metrically
> indistinguishable from stars. The nearest galaxy sits in the first centimetre of open sky outside
> the band that hides it. Nothing streams in after the first frame; nothing pops at the edge; nothing
> in the open sky is evenly spaced, evenly sized, round or evenly lit. Hovering a smudge answers with
> a plain name and nothing else. The failure to avoid is wallpaper: a uniform sprinkle that reads as
> paint and proves the sky is finite after all.

Checkable against the still, in the order the gate will use them:

1. band fraction ≈ ⅓, silhouette hard, feather ≤ ~4 px, zero smudges inside;
2. 1–2 smudges at 25–35 px, ≥10 at 3–14 px;
3. the largest smudge elongated and soft-peaked, major axis unrelated to the band;
4. point tier metrically indistinguishable from stars (size/brightness/chroma distributions overlap);
5. density varies with direction (sparse out of plane, thicker toward the band);
6. no even spacing, no single smudge size, no round evenly-lit sprites;
7. everything at or below 0.79; the home star still the brightest thing in frame.

## 10. Value trade-off register

| # | Trade | What it buys | What it costs | Who feels it | Reversible? | Position | Strongest case against |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | **Rank by apparent diameter, fixed N ≈ 20** (not brightness, not FOV-scaled) | the set that carries the read, and a count that cannot blow up at 4K | the count is not a density lever; the field's richness comes from the layout, not from N | viewer (composition); risk (bound) | yes — one constant | fixed N, diameter rank, hysteresis N→N+2 | a fixed N underfills a very wide FOV; a 100° lens would want more |
| T2 | **One HDR target, two draws, one composite** | one 0.79 shoulder, enforceable on the sum; no new WGSL | the `renderer.ts` guard becomes non-null-safe; two bind groups to keep in step | shape (seam), risk (ceiling) | yes — delete buffer/bind group/draw | do it | a second draw doubles the packers' surface; a single shared buffer is one call |
| T3 | **Analytic plane transmission, threshold + ≤4 px feather** | anisotropy that is computable and testable on the CPU; the ADR's actual claim | the band's profile must be measured, and a wrong curve reads as fog | viewer; gate | yes | do it | true depth against the band would be more honest if the pass had depth; it does not |
| T4 | **Hover name in this cut, smudges only** | every smudge answers; no promise the world cannot keep | a hit target and a pick path; the name is presentation-only (ADR-0008) | viewer | yes — the popup can be removed | do it, target = packed render set | shipping draw-only is cheaper and defers the whole identity surface |
| T5 | **Hysteresis with a dead zone, no visible alpha in a still** | no pop at the frame edge; the capture cannot catch a half-present smudge | memory of the previous set; a "stuck" galaxy if the band is wrong | viewer; gate | yes | do it | a fade band hides the seam more smoothly than a hard hysteresis step |
| T6 | **Smudges and points only; resolved is the existing galaxy scene** | honest cut; no second camera, no 21 R frame change | the capture evidences 2 of 3 tiers; "resolved" is asserted from the orbit shot | owner (scope); viewer (later) | yes — slice 2 | defer | the ADR's three-tier claim is only fully evidenced by a resolved neighbour |

## 11. Options table

| Option | Shape | Cost | Risk | Reversibility | What it buys |
| --- | --- | --- | --- | --- | --- |
| **A. Billboard per galaxy** | instanced quad, appearance from `galaxyShape`, new WGSL module | +shader, +pipeline, +vertex format, +second appearance law | drifts from the frozen shape law; reads as a sticker if orientation is wrong | deletable, but the smudge look changes if removed after B ships | cheapest 8 for a still |
| **B. Coarse point sample** | 300–800 impostors per visible galaxy from the disc law, flux-preserving, size floor | one selector, one sampler, one constant, one extra draw | sparkle at 3–14 px if flux is not preserved | exact revert | the smudge *is* the disc law; reuses the shipped shader |
| **C. Hybrid by tier** | A for point, B for smudge, `generateGalaxy` for resolved | A + B + population plumbing, two tier boundaries | three code paths, triple the address audit surface | worst — A cannot be removed without changing the look | full three-tier continuum in one view |
| **D. Minimal** | A with N ≈ 8, nearest only | subset of A | defers the ticket's own question (the selection rule) | exact revert | composition proof in days |

## 12. Recommendation

**Build B, in the existing pass, with no billboard and no `generateGalaxy`: a pure selection by
apparent diameter, a flux-preserving coarse sampler of the disc law, an analytic plane transmission,
and a second draw into the same HDR target before the single `ceil_lum` composite.**

Why this and not the chair's own A+B: B is an exact revert, adds no shader, and keeps one appearance
law; A's only job is the 25–35 px object, and the experience seat's own criteria are the test that
promotes it. Why not C: its resolved branch is already built as the galaxy scene, so it would buy a
tier that cannot occur at 2 Mpc. Why not A alone: it leaves `stage0`'s points unaddressed and replaces
one lie with a nicer one. Why not D: it fixes N and so defers the only open question in the ticket.

**Dissent, recorded:**

- The **chair** proposed A+B and a separate additive pass; overruled by shape on T2 (the composite
  already tone-maps the sum) and by B's reversibility on representation.
- The **experience seat** proposed C narrowly and warns that B alone may fail the 35 px object. That
  warning is the promotion test for A; it is not rejected, it is scheduled as evidence.
- The **risk seat** proposed a separate additive pass for ceiling enforceability. The concern is
  upheld; the mechanism is not needed, because one composite over one target is a *stronger* version
  of the same guarantee. Risk's address-mapping finding is adopted as a hard requirement (8.4).

**Rejected options, named:** A (speculatively), C (duplicate resolved tier), D (defers T1).

**Cost, measured inputs:** selection ~20 × 0.014 ms ≈ 0.3 ms per change, cached and invalidated by
travel or FOV, never per frame. Instances ≈ 20 × 600 = 12k, plus the existing 60k population in a
galaxy scene; buffer grows from 60k to ~72k × 8 floats ≈ 2.3 MB. No `generateGalaxy` on any
camera-motion path.

**Owner questions this council cannot close:**

1. T4 — ship the hover name in this cut (council: yes), or draw-only with the debt recorded?
2. The ticket's "apparent brightness" wording — confirm the correction to apparent diameter in the
   spec (council: yes).

## 13. Thread-split proposal

Non-overlapping write scopes; a lane may start only when its dependency is green.

| Lane | Scope | Depends on | Delivers |
| --- | --- | --- | --- |
| L1 selection | `src/universe/field.ts` + `field.test.ts` (new) | — | address enumeration, diameter rank, fixed N, hysteresis, pure and total |
| L2 sampler | `src/universe/field-sample.ts` + test (new) | L1 | flux-preserving coarse sample of `galaxyShape`; total flux invariant as count drops; size floor |
| L3 occlusion | same `field.ts` (transmission fn) + test | L1 | plane-keyed transmission, threshold + ≤4 px feather, CPU-testable |
| L4 render seam | `src/render/galaxy-scene.ts` (packer), `src/gpu/renderer.ts` (guard + draw) | L2, L3 | second buffer/bind group/draw into the existing HDR target; `packed[i].address` invariant |
| L5 capture | `capture/shots.json` (new shot id only), capture script | L4 | first-three-seconds capture; band fraction and sky-fraction numbers |
| L6 identity | `src/main.ts`, `src/ui/hud.ts` (hover) | L4 | hit target from the packed array; name only |

L1–L3 are pure TS with unit tests and no GPU; they can land before any pixel changes. L5 and L6 are
the owner-visible ones and should not be merged before the capture exists.

## 14. Decision

**Decided by the owner, 2026-11-25.**

- **Representation: A + B, both now** — the billboard for the point tier and the flux-preserving
  coarse sample for the smudge tier. This **overturns the chair's B-only recommendation**: the owner
  chose to pay for the billboard up front rather than arrive at it by evidence. Consequence to carry
  into the spec: two appearance laws must be held in step with `galaxyShape`, and the billboard gains
  a WGSL module. The chair's reversibility objection stands as recorded dissent in §12; it is not
  re-argued.
- **T4: hover name ships in this cut.** Smudges only; the hit target is the packed render set; copy is
  the plain name alone. The `packed[i].address` invariant (§8.4) is a test, not a convention.
- **T1: N = 20**, fixed and FOV-invariant, ranked by apparent diameter, hysteresis N → N+2.
- **T2, T3, T5, T6 as recommended** — one HDR target/two draws/one composite; analytic plane
  transmission; hysteresis with no visible alpha in a still; resolved tier deferred to the existing
  galaxy scene.
- **Ticket wording:** the spec records "apparent brightness" → "apparent diameter", with ADR-0015 as
  the reason.

**Open at the time of writing:** whether the billboard WGSL is written here or handed to Neon
(`AGENTS.md`, *Antigravity / Neon handoffs*). The chair is required to ask before writing a
procedural WGSL shader; the answer goes in §15 when it comes.

## 15. Neon handoff — offered, withdrawn on evidence

The handoff was offered because A (billboard) was assumed to need a procedural sprite shader. Reading
`src/gpu/galaxy.wgsl` refuted that assumption before anything was written:

- `vs_star` builds a camera-facing quad from per-instance `centre`, `radius` and `rgba`; `fs_star`
  shades it from a uniform `resolve`/`gain`/`exposure`. A billboard is therefore **one ordinary
  instance with a large radius and a field gain** — no new module, pipeline or vertex format. A
  second bind group supplies the field's `resolve`/`gain`.
- At the point tier (< ~8 px) the sprite *must* be circular: ADR-0022 requires those dots to be
  metrically indistinguishable from stars. An oriented or spiral sprite at 6 px would promise
  resolution the field cannot deliver — the failure ADR-0022 exists to prevent.

**Decision (owner, 2026-11-25): cancel the handoff; there is nothing to write.** The whole cut is
TypeScript plus the shipped shader. Recorded so a later session does not re-open the question and
quietly write a second appearance law.

**Trigger to reopen:** the `perception` gate finds the 8 px boundary wrong — the smudge tier reads as
a smear with no orientation, or the point tier reads as a star when it should read as a small galaxy —
*and* an oriented sprite is the fix. Then the handoff is a new brief, branch
`agent/antigravity-galaxy-field-billboard` from the implementation commit, and the handover block from
`docs/notes/two-agent-workflow.md`. `perception` scoring never leaves this workflow.

## 16. Corrections found while implementing (2026-11-25)

The council is a record of the debate, so this section amends it rather than rewriting §8–§14.

1. **Membership is by distance, not apparent diameter.** §8.3 correctly rejected brightness, but its
   replacement — rank by diameter — was tested and failed: ranking by diameter selects the *largest*
   galaxies, all of which are 8–35 px smudges, so the render set contains **zero** point-tier
   galaxies. ADR-0022 requires the point tier to be the largest tier, so that ordering is
   self-defeating. The render set is now the **nearest N by distance**; apparent diameter then
   chooses the tier, and the resulting size spread is the magnitude sequence the experience thesis
   asks for. The anti-brightness argument in §8.3 stands; only the sort key changed.
   Evidence: `src/universe/field.test.ts` — *holds both tiers, so the point tier is populated*.
2. **Hysteresis guarantee narrowed.** With distance ranking an entrant is at the far end of the set,
   not necessarily the smallest, so "an entrant is sub-pixel" is no longer provable. The guarantee is
   "an entrant is farther than the retained near end"; a large-but-distant entrant popping at a visible
   size is a capture check, and the fix if seen is an entry fade, not a larger hysteresis.
3. **No shader, no handoff** — see §15. The cut is TypeScript plus the shipped `galaxy.wgsl`.