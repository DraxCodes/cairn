# What a field of galaxies costs, and how big a neighbour looks

Written 2026-11-25 against `main` at `0ad6296` (the resolve pass), base 0.7.1. Read this before
planning the multi-galaxy render set (ticket 06 items 6–7, ADR-0022).

## 1. A full galaxy population is ~100 ms; its shape is ~0.01 ms

Measured on this machine, 24 addresses `v1/1`..`v1/24`, warm JIT:

| call | per galaxy |
| --- | --- |
| `generateGalaxy(seed, addr, 'rich')` (60,000 stars + local field) | **97.8 ms** |
| `galaxyShape(seed, addr)` + `galaxyRadiusM(seed, addr)` | **0.014 ms** |

That is a factor of ~7,000, and it is the whole reason a field cannot be "generate every galaxy you
can see". One hundred visible galaxies at `rich` is ~10 s of main-thread work before the first frame.

**What to do instead:** treat the shape/radius draw as the cheap tier and the population as the
expensive one. A selection rule by apparent brightness (ticket 06 item 6) should only be allowed to
call `generateGalaxy` for the handful of galaxies big enough to resolve; smudges and points need a
coarser representation, not a full walk. `galaxyShape` is ~10 RNG draws and gives arms, pitch, bar,
bulge, dust and colour — enough to tint and flatten a smudge — with no star array at all.

Do not confuse this with the claim in `docs/notes/galaxy-never-resolves-on-approach.md`: the 60k
budget is the population *inside one galaxy*, which the owner kept. This note is about how many
populations you may generate, not how big one is.

## 2. At the shipped spacing, the nearest neighbour is a smudge, not a spiral

`GALAXY_SPACING_M` is 2 Mpc (mean separation, `src/universe/layout.ts`). Apparent angular
**diameter** at the layout's own distance, `2·atan(radius / |position|)`:

| address | radius | distance | angular diameter |
| --- | --- | --- | --- |
| `v1/1` | 91.8 kly | 1.97 Mpc | **1.637°** |
| `v1/2` | 10.9 kly | 2.85 Mpc | 0.134° |
| `v1/3` | 43.5 kly | 2.39 Mpc | 0.640° |
| `v1/4` | 25.2 kly | 2.69 Mpc | 0.330° |
| `v1/5` | 46.7 kly | 4.01 Mpc | 0.409° |
| `v1/6` | 50.6 kly | 2.99 Mpc | 0.595° |

At 1080p with the app's roughly 50° vertical FOV that is ~21.6 px/degree, so the largest nearest
neighbour (the 18× best case, `v1/1`) is **~35 px across**; a typical one is 3–14 px. That is the
ADR-0022 **smudge/point** tier, which is the right look for a field. The **resolved** tier is not
reachable from home at this spacing — it needs the camera within a few hundred kpc of the target,
i.e. a deliberate approach, which is exactly what the galaxy rung already does.

Consequence for the plan: a field view and a resolved view are different cameras, not different
shaders. Do not expect the field to show arms; judge it on density, anisotropy (disc band vs out of
plane, ADR-0022) and the smudge→point continuum. Any "resolved neighbour" evidence has to be a
second, closer camera.

## 3. Reproduce

`.scratch/` is git-ignored except `runs/`, so the harness that produced these numbers is local
only. The measurement is three lines: parse 24 addresses, time `galaxyShape` + `galaxyRadiusM` over
all of them, then time `generateGalaxy(seed, addr, 'rich')` over all of them, then divide. Pair it
with a throwaway vitest config whose `include` points at the scratch file, because the project's
include is `src/**/*.test.ts`:

```
npx vitest run --config <scratch-config>
```

Timings are single-run and machine-specific; the ratio is the durable part, not the 97.8. The
angular numbers are pure arithmetic on `galaxyRadiusM` and `galaxyPosition`, so they are stable
unless `GALAXY_SPACING_M` moves.