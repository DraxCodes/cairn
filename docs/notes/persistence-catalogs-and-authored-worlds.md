---
date: 2026-11-26
verified_against: agent/antigravity-v2-skeleton
files:
  - src/universe/authored/index.ts
  - src/universe/authored/sol.ts
  - src/universe/v2/spatial-grid.ts
  - src/universe/v2/galaxy-population.ts
  - src/diagnostics/store.ts
status: active
---

# Persistence Layer: Real-World Catalogs, Authored Worlds & Diagnostics History

## Goals

Cairn combines an infinite deterministic procedural universe (`v2`) with:
1. **Real-world astronomical data** for well-studied galaxies (Milky Way, Andromeda, etc.) — real nebulae, star clusters, black holes, and neighboring galaxies placed at accurate real-world galactic coordinates and scales mapped to Cairn's metre / light-year / Mpc coordinate frames.
2. **Persistent authored objects & alien civilizations** — hand-crafted systems, megastructures, nebulae, or civilizations placed in specific galaxies (including Milky Way) that persist across sessions, can eventually be shared/edited, and can also seed procedural variations across the wider universe.
3. **Persistent performance & bug-report history** — durable local + disk-backed diagnostics bundles so regressions and visual bugs from prior sessions never have to be re-explained.

## Three-Layer Hybrid Universe Data Architecture

To avoid hurting per-frame performance (currently `~0.08 ms` CPU idle/orbit, `~2.16 ms` in flight), keep runtime lookups **scoped to the active galaxy or spatial cell**:

1. **Layer 0 — Deterministic Procedural Base (Stateless)**
   - Infinite v2 spatial cell grid (`spatial-grid.ts`), deterministic recipes (`recipes.ts`), and 60k galaxy populations (`galaxy-population.ts`).
   - Can consume Layer 2 authored archetypes as variation seeds so hand-crafted designs appear as procedural variants elsewhere in the cosmos.

2. **Layer 1 — Real-World Astronomical Catalog Overlays (Read-Only Chunked Assets)**
   - Store curated catalog datasets (Milky Way, Andromeda, Local Group) as compact static JSON/binary chunks partitioned by galaxy/object address (e.g., `catalog/v2_0.0.0.0.json`), lazy-fetched **once** when entering or framing that galaxy.
   - Merge catalog entries into the galaxy's node list / `galaxyPhenomena` index at scene load time (`O(N_catalog)` once on navigation, `0` overhead per frame).
   - Map real-world `(RA, Dec, distance)` or galactocentric `(l, b, d)` into Cairn's rotated galaxy disc frame (`galaxyCentreOffsetV2` + `galaxyDiscBasis`) so real-world scales (`radiusM`, `LY_M`, `MPC_M`) remain physically honest.

3. **Layer 2 — Persistent Authored Worlds & Civilizations (IndexedDB + Sync Seam)**
   - Store user/collaborative overrides, custom objects, and alien civilization records in **IndexedDB** (`cairn-world-v1`) indexed by `(seed, galaxyAddress, cellKey)` for fast local persistence, behind an async repository interface (`WorldStore`) that can later plug into a remote API/CRDT backend without changing renderers.
   - **Performance rule:** Never scan all persistent entities per frame. On galaxy/cell entry, query only the active `galaxyAddress` + current `3×3×3` local cell keys (`O(k)`), materialize them into the active `Galaxy` / `V2SkySelection` arrays, and invalidate only when the local cell changes or an authored entity is edited.

## Diagnostics & Bug-Report Persistence

- **Browser IndexedDB (`src/diagnostics/store.ts`, `cairn-diagnostics-v1`)**: Stores full report bundles (timestamp, URL/address/camera/drive state, `PerfSnapshot`, user notes, PNG screenshot `Blob`, WebM recording `Blob`, and optional disk/conversation references) so history survives reloads even in static builds.
- **Dev Disk Archive (`.diagnostics/reports/` via `vite-plugin-diagnostics.ts`)**: In local `npm run dev` sessions, every saved or sent report is written as human- and agent-readable `report.md`, `report.json`, `screenshot.png`, and `recording.webm` so future Antigravity sessions can inspect past bugs directly from disk.
