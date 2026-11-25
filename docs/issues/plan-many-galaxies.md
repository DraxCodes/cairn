# Plan — many galaxies in the field (ticket 06, items 5–7)

**Status:** approved by the owner 2026-11-25 (council decision recorded in
`council-many-galaxies.md` §14–15). Implementation not started.
**Fixed point:** `c49c9bf` on `main`.
**Owner's decisions:** neighbours first (option b), `v1/` camera deferred; A+B representation, both
now; hover name in this cut; N = 20; Neon handoff cancelled (no shader to write).
**Freezes:** the galaxy shape/size law; the 60k population; `opencode.json`, `package-lock.json`, the
`ugb-` seeds, `window.__ugb`; `GALAXY_STREAM_VERSION` / `GALAXY_SHAPE_VERSION` / `APPEARANCE_VERSION`.

## 1. Scope

Put **real neighbouring galaxies** in the open sky of every existing scene, using **one selection
rule**, **two render tiers** and **no new shader**:

| Tier | Condition | Representation |
| --- | --- | --- |
| Point | apparent diameter < 8 px at 1080p (≈ 0.37°) | **one** instance of the shipped impostor, star-like profile |
| Smudge | ≥ 8 px at 1080p | 200–1200 instances sampled from the **frozen disc law** |

Plus: a deterministic presentation-only name and a hover popup whose hit target is the packed render
set.

The resolved tier is **not built**. It already exists as the galaxy scene entered by approach; at
2 Mpc nothing is resolved.

Non-goals: the `v1/` root camera; re-tuning the shape/size law; raising 60k; travel rework; sectors as
places; time acceleration; mobile; any new dependency; any new WGSL.

## 2. Modules

### 2.1 `src/universe/field.ts` (new) — selection, occlusion, tiering. Pure, GPU-free.

```ts
export interface FieldGalaxy {
  readonly address: Address;        // the galaxy's own level; never a star
  readonly position: RootPosition;  // root frame, metres, from galaxyPosition
  readonly radiusM: number;         // galaxyRadiusM
  readonly shape: GalaxyShape;      // galaxyShape
  readonly apparentDiameterPx: number;
  readonly tier: 'point' | 'smudge';
  readonly sampleCount: number;     // 1 for point, 200..1200 for smudge
  readonly transmission: number;    // 0..1, disc-band extinction
}

export interface FieldSelection {
  readonly galaxies: readonly FieldGalaxy[];  // ordered by distance, nearest first
  readonly candidates: number;                // how many addresses were ranked
}

export function selectField(
  seed: string,
  origin: Address,          // the galaxy being drawn; excluded from its own field
  camera: Camera,
  viewportHeightPx: number,
  previous: ReadonlySet<string>,   // formatted addresses kept from the last selection
): FieldSelection;
```

- **Enumeration is bounded by a constant**: `FIELD_CANDIDATE_ORDINAL = 128` → `v1/±1..±128`
  (256 ranked addresses, radius ≤ ~10 Mpc; the home galaxy is excluded by key, so 255 remain when
  the origin is one). `galaxyPosition` and `galaxyShape` only; **never
  `generateGalaxy`**. Cost 256 × 0.014 ms ≈ 3.6 ms, on position/viewport change only.
- **Rank by distance, nearest N** (`FIELD_RENDER_CAP`), then let apparent diameter choose the tier.
  Not by brightness (ADR-0015; council §8.3), and **not by diameter either** — that was the first cut
  and a test killed it: ranking by diameter selects the largest galaxies, all of which are 8–35 px
  smudges, so the point tier is empty. ADR-0022 needs the point tier to be the largest tier. The
  nearest N holds both, and the size spread *is* the magnitude sequence.
- **N = 20**, fixed, FOV- and resolution-invariant (`FIELD_RENDER_CAP = 20`).
- **Hysteresis** (`FIELD_HYSTERESIS = 2`): an address already in `previous` stays while its rank is
  ≤ 22; a new address enters only at rank ≤ 20. Guaranteed: an entrant is at the far end of the set.
  Residual risk: a large but distant galaxy can enter at a visible size; if the capture shows a pop,
  the fix is an entry fade, not a bigger hysteresis.
- **Tier** by apparent diameter measured at the reference 1080p focal length:
  `FIELD_SMUDGE_MIN_PX = 8`.
- **Sample count** `clamp(round(FIELD_SAMPLES_PER_PX2 · π (d/2)²), 200, 1200)` with
  `FIELD_SAMPLES_PER_PX2 = 0.6`. ∝ apparent area, so surface brightness is constant as the galaxy
  grows; the floor keeps an 8 px smudge smooth and the cap bounds a 4K giant.
- **Transmission** (occlusion): ray from the camera to the galaxy centre against the **home disc as a
  finite cylinder** of radius `homeRadiusM` and half-height `3·DISC_THICKNESS_FRACTION·homeRadiusM`,
  axis `GALACTIC_PLANE_NORMAL` through the home centre. If the clip leaves a non-empty chord,
  `transmission = exp(−FIELD_TAU · chord / homeRadiusM)`, clamped to `[0, 1]`; else 1. Normalising by
  the disc **radius** (not the height) is what makes the anisotropy: an in-plane chord is ≈ 2 R →
  `e^−12` = opaque, a grazing chord is a few hundredths of R → ≈ 0.95, and a ray out of the plane
  leaves through the thin side almost immediately. Geometry-keyed, CPU-testable, no slider.

### 2.2 `src/universe/field-sample.ts` (new) — the coarse sampler. Pure.

```ts
export interface FieldInstance {
  readonly x: number; readonly y: number; readonly z: number;  // root frame, metres (home-relative)
  readonly footprintPx: number;  // the screen footprint the packer turns into a world radius
  readonly rgb: readonly [number, number, number];
  readonly amplitude: number;    // folded into rgb by the packer
  readonly alpha: number;        // the home disc's transmission
  readonly address: Address;     // the ADR-0011 invariant, per instance
}

export function sampleFieldGalaxy(
  seed: string,
  galaxy: FieldGalaxy,   // carries tier, sampleCount and the transmission
): readonly FieldInstance[];
```

The sampler does **not** need the camera or the display scale: the footprint is a pixel count, and the
packer owns the pixel → metres conversion. That keeps the sampler free of the frame and makes it
directly testable.

- Draws from its **own stream**: `seed|addr|field|v1` (a new stream; no existing stream re-rolls).
  Note: this string is a *field sample* stream, not a versioned content key — it changes only if the
  sampler changes, and does not touch `GALAXY_*_VERSION`.
- Calls `sampleDiscStar(rng, galaxyFrame(seed, addr))` — the frozen law — then `starColor(...)` for
  the tint. `starColor` becomes `export`ed from `galaxy.ts` (one-word change, no draw order change)
  so there is **one** appearance law, not two.
- Root position = `galaxyPosition(addr) + discSample` (the disc sample is already home-relative and
  inclined).
- **Amplitude**: `FIELD_SURFACE_AMPLITUDE` per sample, **constant** — since sample count ∝ area, a
  constant per-sample amplitude gives constant surface brightness and total flux ∝ apparent area
  ("big and faint"). The field uniform's `gain` and `exposure` are **1**: the amplitude is the light,
  so it is folded into the instance colour by the packer, not multiplied in twice by the uniform.
  Measured at 0.30: an 11.9 px smudge peaks 0.19 at p99 and 0.76 at max (below the 0.79 ceiling), and a
  25.3 px one 0.25 at p99. The home population's own `galaxyGain` (≈ 4.9 at resolve 1) is *not* applied
  — a field sample is not the orrery's dust band, and reusing that gain blew every smudge past the
  ceiling.
- **Point tier** (`sampleCount === 1`): one instance at the galaxy centre, footprint = the ordinary
  star's footprint at `POINT_TIER_BRIGHTNESS` (the resolved star law, `[GALAXY_STAR_MIN_PX,
  GALAXY_STAR_MAX_PX]`, scaled by `viewportHeight / 1080` like the home packer),
  `amplitude = FIELD_POINT_AMPLITUDE` (constant, star-like — *not* constant surface brightness, or a
  1 px galaxy would be invisible). Profile `resolve = 1`. Using the galaxy's own apparent diameter
  here would double-count the 4K scale and let a point grow past a star; it does not.
- An instance never carries a `detail` flag that changes the shader; the tier is entirely in the data.

### 2.3 `src/render/galaxy-scene.ts` — one added packer

```ts
export function writeFieldFrame(
  out: Float32Array,          // second buffer, same stride (GALAXY_INSTANCE_FLOATS)
  instances: readonly FieldInstance[],
  camera: Camera,
  scaleM: number,
  viewportWidthPx: number,
  viewportHeightPx: number,
): FieldFrame;                // { instances, count, hits, viewProjection, cameraRight, cameraUp }
```

Same arithmetic as `pack`: `(x − camera)/scaleM`, world-space radius from the pixel footprint, colour
× amplitude, `alpha = transmission`. **No new fields in the record.** The eight floats stay
`position(3), radius(1), rgba(4)` — so the shader and pipeline are untouched.

It also returns the **hover targets**, derived from the instances it just packed: one box per galaxy,
the bounds of its samples on screen with a 6 px floor. Because they come from the same array that is
uploaded, the popup cannot name a galaxy whose light is not at that pixel. Only a **smudge** is
interactive (`samples > 1`); a point is deliberately a star and stays unnamed.

### 2.4 `src/gpu/renderer.ts` — the seam

- Allocate `fieldInstanceData` (`Float32Array`) + buffer + `fieldBindGroup` (`resolve = 1`, `gain = 1`,
  `exposure = 1`) + `lastField` / `lastFieldKey`.
- `writeField()` mirrors `writeGalaxy()`: same cache key plus `previous`/viewport, invalidated on
  camera or viewport change. It repacks **field instances only**; selection runs inside it and keeps
  its `previous` set.
- `encodePass`: the existing `if (lastGalaxy && lastGalaxy.count > 0 && hdrView)` becomes
  `if (hdrView && homeCount + fieldCount > 0)`; one pass, clear, draw home if any, draw field if any,
  end. Same pipeline, same bind-group shape, same shader.
- The composite is unchanged and still runs once, so `ceil_lum 0.79` applies to the **sum**.

### 2.5 `src/universe/galaxy-name.ts` (new) + `src/ui/hud.ts` — identity

- `galaxyName(address: Address): string` — deterministic from `fnv1a32(formatAddress(address))`, a
  two-syllable lexicon, plain and pronounceable, **no uniqueness claim** (the address is identity,
  ADR-0008). Presentation-only; never in a link.
- Hover: hit-test the renderer's packed hit boxes in **device pixels** (converted from the pointer's
  CSS pixels with the renderer's own DPR clamp), nearest-centre wins; the box carries the address read
  off an instance that was actually uploaded, never a re-derived selection. Popup: the name and the
  address. Draw-only galaxies never show a label. The canvas keeps its default cursor.

## 3. Order and commits

| # | Commit | Contents | Proof |
| --- | --- | --- | --- |
| 1 | field law | `field.ts`, `field-sample.ts`, `export starColor`/`starBrightness`, `export DISC_THICKNESS_FRACTION` + tests | unit: distance rank, home-galaxy exclusion, cap, hysteresis, tier, transmission, flux ∝ area, sample floor, determinism, address per instance |
| 2 | field draw | `writeFieldFrame` + `FieldHit`/`FieldReport`, renderer seam, `main.ts` wiring, `env.d.ts`, capture shot + harness assert | build; `npm run capture` 21/21; measured series below |
| 3 | identity | `galaxy-name.ts`, `setFieldLabel` in `hud.ts`, `index.html`/`styles.css`, pointer hit test in `main.ts` + test | name determinism; the hover names the address the renderer packed |

Each commit builds and passes the suite on its own. Commit 2 changes `npm run capture` from 20 to 21
shots — that is the ticket's evidence requirement, not a regression.

**Measured on `layer3-field-1080p` (seed `ugb-0001`, star inside `v1/4`), 2026-11-25:**

| Quantity | Value |
| --- | --- |
| selected galaxies / candidates ranked | 20 / 255 (256 walked, the home galaxy excluded by key) |
| tier split | 16 smudge, 4 point |
| instances uploaded | 2,002 of 3,406 samples (the rest behind the camera) |
| apparent diameters in the set | 2.3 – 25.3 px |
| transmission in the set | 0.00 – 0.65 |
| on-screen hover targets | 9 |
| smudge peak (p99 / max), amplitude 0.30 | 0.19–0.25 / ≤ 0.77 at 11.9 px; 0.25 / 0.74 at 25.3 px |
| ceiling | `ceil_lum` 0.79, untouched — the sum composites once |

## 4. Invariants the tests must hold

1. **Address honesty (ADR-0011):** for every drawn instance, `packed[i].address` is the galaxy whose
   light it is; the hover lookup and the packer read the same array. A field galaxy is never a star.
2. **No `generateGalaxy` in the field path:** a test spies on the generator or asserts the field module
   does not import it.
3. **No unaddressed discrete points (ADR-0022):** `stage0` is untouched; every field light has an
   address.
4. **Ceiling (ADR-0015):** the field is additive into the same HDR target and the same composite; a
   capture asserts its presence, count and tier split. **Deviation, 2026-11-25:** the capture does not
   assert the smudge peak, because `ceil_lum` applies in HDR space and the harness reads a screenshot
   (post-tone-map) with no HDR readback. The peak was measured from an HDR probe — 0.19–0.25 at p99,
   ≤ 0.77 at max against the 0.79 ceiling — and recorded in §3. An HDR region readback is a follow-on,
   not a silent pass.
5. **FOV/resolution invariance of the count:** doubling the viewport does not change
   `galaxies.length` (≤ 20); only sample count and footprint scale. The FOV half is not testable here
   because `FOV_Y_RAD` is a constant — widening the FOV is a camera change, not a field parameter.
6. **Hysteresis cannot pop by rank:** an entrant is inside the first `FIELD_RENDER_CAP` ranks, so a
   retained galaxy at rank 21–22 never displaces a nearer one to make room for someone farther.
7. **`galaxyPosition` stays total:** no loop, no throw, for ±128 ordinals and for the root.

## 5. Evidence and acceptance

- **First-three-seconds capture:** a solar system, standing still, band + open sky + smudges. The
  seven experience checks in `council-many-galaxies.md` §9 in order.
- **Multi-galaxy field capture** and one **same-galaxy-from-orbit** capture (the resolved promise is
  already evidenced by `layer3-galaxy-*`).
- **Numbers, measured not asserted:** disc-band fraction of frame, populated-open-sky fraction,
  nearest-smudge diameter in px, smudge count by size band, peak luminance vs 0.79 and vs the home
  star, field instances drawn, selection cost.
- `npm run build`, `npm test`, `npm run capture` green; report real output.
- Then offer `/hillclimb` with `perception` and write the gate brief from
  `gates/gate-layer-3-iteration-6-brief.md`.

## 6. Deliberately not done

- **No `v1/` scene** (slice 2 over the same population; the selection rule is reusable as-is).
- **No resolved neighbour** — needs a few-hundred-kpc camera and a 21 R wheel, a frame change.
- **No billboard WGSL** — the point tier is a circular impostor on purpose (ADR-0022 ambiguity).
  Reopen only if the gate finds the 8 px boundary wrong (§15 trigger).
- **No palette work** — `starColor` is reused verbatim; the deferred pink-HII/blue-OB item stays
  deferred.
- **No population change** — 60k per galaxy is untouched; the field never generates a population.

## 7. Calibration constants (defaults here, values set by capture)

| Constant | Start | Meaning |
| --- | --- | --- |
| `FIELD_RENDER_CAP` | 20 | galaxies drawn |
| `FIELD_HYSTERESIS` | 2 | extra slots retained |
| `FIELD_SMUDGE_MIN_PX` | 8 | point ↔ smudge boundary at 1080p |
| `FIELD_SAMPLES_PER_PX2` | 0.6 | sample density on the smudge |
| `FIELD_SURFACE_AMPLITUDE` | 0.30 | per-sample flux (smudge) |
| `FIELD_POINT_AMPLITUDE` | 0.60 | single-sprite flux (point tier) |
| `FIELD_TAU` | 6 | disc optical depth at full chord (`e^-12` across a diameter) |
| `FIELD_HOVER_MIN_PX` | 6 | smallest hit target |
| `FIELD_CANDIDATE_ORDINAL` | 128 | enumeration bound (±) |

These are feel/budget constants, not measurements. Changing them does not re-roll any content stream
and needs no version bump.

## 8. Risks carried from the council

- **Precision:** root-frame metres (~10²²) are subtracted from the camera in **doubles** before the
  f32 pack; f32 ULP at 6.5e22 m is ~4.5e15 m (0.5 ly), three orders below a pixel at 2 Mpc. Never
  merge root metres with star-local metres before the subtraction (ADR-0008).
- **Cost ceiling:** the field is ≤ 20 galaxies; the bound is a constant, not the FOV, so a 4K window or
  a wide lens cannot blow it up. The watchdog keeps its existing meaning.
- **Cache growth:** the field holds at most 20 galaxies' metadata (no star populations); nothing keyed
  by address is retained across selections except the hysteresis `Set<string>`.
- **Existing captures will change:** the field is additive in every scene, so `layer3-*` gains faint
  sky dots. That is the feature; the gate re-scores with it present, and the diff is inspected before
  commit 4.