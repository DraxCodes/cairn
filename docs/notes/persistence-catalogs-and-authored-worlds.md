---
date: 2026-11-27
verified_against: agent/antigravity-v2-skeleton
files:
  - docs/adr/0025-hybrid-catalog-regions-and-portable-world-store.md
  - server/sqlite-repository.mjs
  - server/world-api.mjs
  - server/catalog-star-binary.mjs
  - server/catalog-ingest-helpers.mjs
  - tools/ingest-real-catalog.mjs
  - src/universe/persistence/catalog-star-binary.ts
  - src/universe/authored/index.ts
  - src/universe/authored/sol.ts
  - src/universe/v2/spatial-grid.ts
  - src/universe/v2/galaxy-population.ts
  - src/diagnostics/store.ts
status: active
---

# Persistence Layer: Real-World Catalogs, Unified Cosmic Regions & Diagnostics History

> **Normative Decision Record:** See [ADR-0025](../adr/0025-hybrid-catalog-regions-and-portable-world-store.md) for the accepted architecture decisions, address bands, territory/network primitives, and PostgreSQL-portability rules.

## Goals

Cairn combines an infinite deterministic procedural universe (`v2`) with:
1. **Real-world astronomical data** (`Layer 1`) for the Milky Way, Andromeda, and the Local Group — real nebulae, star clusters, black holes, and neighboring galaxies placed at accurate `(l, b, d)` / `(RA, Dec, d)` coordinates and scales mapped to Cairn's metre / light-year / Mpc coordinate frames.
2. **One unified universe of `CosmicRegion`s, authored objects, alien civilizations & connections** (`Layer 2`) — real-world Local Group at `(0, 0, 0)` coexisting with hand-authored sci-fi regions (Star Trek, Stargate, Andromeda, original lore) anchored at distinct cells, plus custom systems, megastructures, `sphere` / `disc-wedge` faction territories (both in sci-fi regions and in empty stretches of the real Milky Way), wormholes/conduits, linear-scaling Stargate/relay networks, and procedural `Archetype` seeds.
3. **Self-hostable, zero-regret persistence** — server-first storage (`node:sqlite` today, Postgres-portable DDL + NDJSON snapshots for effortless future migration) with an offline/static IndexedDB fallback.
4. **Persistent performance & bug-report history** — durable local + disk-backed diagnostics bundles so regressions and visual bugs from prior sessions never have to be re-explained.

## Three-Layer Hybrid Universe Data Architecture

Precedence everywhere (`resolveSystem`, `resolveV2Phenomenon`, `v2NodeName`, `v2ObjectName`, `galaxyRecipe`, `classifyNode`, `spatial-grid`, `galaxy-population`) flows through one seam:
**Layer 2 (`WorldStore`) → Layer 1 (`public/catalog/`) → Layer 0 (Procedural Base)**.

### Collision-Free `v2` Address Bands

| Scope | Procedural (Layer 0) | Real-World Catalog (Layer 1) | Authored / Persistent (Layer 2) | Special |
| --- | --- | --- | --- | --- |
| Intergalactic (`v2/cx.cy.cz.slot`) | `0 .. 999` (`0.0.0.0` = Milky Way) | `1_000 .. 99_999` (`1_000..19_999` seed; `20_000..99_999` OpenNGC) | `100_000+` | — |
| Intra-galactic (`...sector.node`) | `1 .. 99_999` (`0.0` = Sol) | `100_000 .. 499_999` (`100k` seed; `110k` HYG; `240k` Gaia DR3; `400k` OpenNGC) | `500_000 .. 899_999` | `999_999` = SMBH |

Layer 2 may also **pin and override** any existing Layer 0 or Layer 1 address sparsely (e.g., claiming a discovered procedural star or attaching a gate/civilization) without rewriting coordinates.

### Layer 0 — Deterministic Procedural Base (Stateless)

- Infinite v2 spatial cell grid (`spatial-grid.ts`), deterministic recipes (`recipes.ts`), and 60k galaxy populations (`galaxy-population.ts`).
- Consumes shipped or scoped Layer 2 `Archetype` seeds via `ArchetypeRegistry` so hand-crafted designs appear as procedural variations elsewhere in the cosmos without breaking standard shared-URL determinism.

### Layer 1/2 Unified Real-World Persistence (`catalog_stars`, Binary `CSTR` & Ingester)

- **Seed chunks (`public/catalog/`)**: Offline/static baseline (`manifest.json`, Local Group galaxies, curated Milky Way nebulae, SNRs, black holes, globulars, notable stars, and Andromeda landmarks). Also ingested into SQLite under `pack_id = 'cairn-real-world'`.
- **SQLite `v2` (`WORLD_SCHEMA_VERSION = 2`) `catalog_stars` table**: Stores large real-world star catalogs directly in `data/cairn-world.sqlite` (PostgreSQL-portable `DOUBLE PRECISION` coords/photometry, 4 indexes on `(galaxy_address, is_landmark DESC, brightness DESC)`, spatial cell `(galaxy_address, cell_x, cell_y, cell_z)`, `pack_id`, and `(source, source_id)`).
- **`'CSTR'` v1 binary stream (`GET /api/world/galaxy-stars.bin`)**: `16`-byte header + `48`-byte `Float64`-aligned records (`xM, yM, zM, sector, nodeIndex, brightness, size, r, g, b, flags`). Cached in IndexedDB (`cairn-world-v1`) and merged via `ensureGalaxyBufferCapacity` without the old `4096`-star cap; click/focus fetches rich photometry on demand via `GET /api/world/catalog-star` + `/catalog-stars/search`.
- **One-time / repeatable combo ingester (`tools/ingest-real-catalog.mjs --source combo`)**:
  - Downloads and caches raw sources into gitignored `.scratch/catalog-cache/` and persists deduplicated real-world astronomical data only:
    1. `local-seed` (`cairn-real-world`)
    2. `hyg-v3` (`110_000..239_999`): HYG (`codeberg.org/astronexus/hyg` / `HYG-Database`), converting `ra` hours→degrees, filtering `dist < 50_000 pc` (`100000` is unknown sentinel), `V <= 8.4` + named + `<= 50 pc` stars, filling Gaia's `G < 3.5` saturation gap.
    3. `gaia-dr3` (`240_000..399_999`): Tier 2 stars (`parallax_over_error > 5`, `G <= 11.5`) spatially and catalog-ID deduplicated against seed + HYG.
    4. `openngc` (`400_000+` Milky Way / `20_000+` galaxies): Official `mattiaverga/OpenNGC` `NGC.csv` + `addendum.csv` cross-matched against SIMBAD `mesDistance` + OpenNGC `Pax`, strictly skipping distance-less rows (zero artificial distance shells) and deduplicating against `local-seed`.
  - **TAP endpoint operational note (2026-11-27):** `gea.esac.esa.int/tap-server/tap/sync` returned a DR1 HTML SPA on ADQL requests and `simbad.cds.unistra.fr/simbad/sim-tap/sync` returned HTTP 404; `tools/ingest-real-catalog.mjs` defaults to official TAP mirrors (`gaia.ari.uni-heidelberg.de/tap/sync` and `simbad.cfa.harvard.edu/simbad/sim-tap/sync`) via POST and rejects HTML responses before caching.
- **Coordinate transform (`src/universe/catalog/coords.ts` & `server/catalog-ingest-helpers.mjs`)**: Pure Galactic `(lDeg, bDeg, d)` / Equatorial J2000 `(raDeg, decDeg, d)` transforms into Cairn's rotated disc frame so Sol's sky aligns IRL stars, nebulae, Sgr A*, LMC/SMC, and Virgo Cluster galaxies in true 3D relative directions and scales.

### Layer 2 — Self-Hostable Persistent World Store (`WorldStore` & `WorldRepository`)

- **Client seam (`WorldStore`)**: Probes `/api/world/status` at boot. Uses `RemoteWorldStore` when backed by a server; falls back seamlessly to `IndexedDbWorldStore` (`cairn-world-v1`) on static/offline hosts.
- **Server topology**:
  - `server/world-api.mjs`: Shared HTTP JSON + binary handler (`/api/world/status`, `/galaxy-stars.bin`, `/catalog-star`, `/catalog-stars/search`, `/catalog-stars/batch`, `/galaxy/:addr`, `/cells`, `/regions`, `/civilizations`, `/archetypes`, `/connections`, `/networks`, `/entities/:id`, `/pack`, `/snapshot`), with optional `CAIRN_WRITE_TOKEN` editorial write guard (public read-only visitors vs. authorized editors).
  - `vite-plugin-world.mjs`: Mounts `/api/world/...` inside Vite `npm run dev` (loopback-checked like `vite-plugin-diagnostics.mjs`).
  - `server/serve.mjs`: Standalone zero-dependency Node 22 production server (`npm run start`) serving `dist/` + `/api/world/...`.
- **Database & PostgreSQL portability**:
  - Server routes talk strictly to an async `WorldRepository` interface.
  - Default implementation: `SqliteWorldRepository` using Node 22 built-in `node:sqlite` (WAL mode, `data/cairn-world.sqlite`).
  - **PostgreSQL-ready DDL rules**: string/UUID primary keys (no SQLite `ROWID`/`AUTOINCREMENT`), ISO-8601 UTC timestamps, standard `TEXT`/`INTEGER`/`REAL` + JSON payload columns, explicit `schema_migrations`, and streaming NDJSON/JSON snapshot export/import so migrating SQLite → PostgreSQL (`DATABASE_URL`) later only requires a drop-in `PostgresWorldRepository` adapter and one snapshot import.
- **Five core domain primitives**:
  1. `regions`: `CosmicRegion` (`id`, `name`, `packId`, `anchorCell` with `|cx,cy,cz| ≤ 10_000`, `entryAddress`, `lore`, `tags`). Galaxies in a region use anchor-relative Mpc offsets so whole regions relocate cleanly; `packId` is an import/export/backup namespace, with all packs coexisting live in one universe by default.
  2. `entities`: Authored or overridden nodes/objects (`address`, `scope`, `galaxyAddress`, `cellKey`, `regionId`, `packId`, `kind`, `name`, `templateId?` e.g. `sol` so Star Trek Sol / Stargate Sol inherit and override without engine special-casing, coordinates, `payload`, `meta`, and optional `renderAsset?` `{ kind: 'procedural' | 'gltf-mesh' | 'modular-kitbash' | 'sdf-megastructure' | 'planet-maps', uri?, instanceLayout? }`).
  3. `civilizations`: Polities (`regionId`, `packId`, `parentFactionId?`, `era?`, `alignment?`, `kardashev`, `techStyle`, `homeAddress`, `territories` as discriminated union of `sphere` and `disc-wedge` for quadrants/sectors, `installations[]`, `lore`, `archetypeSpec?`).
  4. `archetypes`: Reusable procedural variation seeds (`ArchetypeRegistry`).
  5. `connections` & `networks`: Point-to-point links (`wormhole`, `supergate`, `conduit`, `hyperlane`, `slipstream`) plus linear-scaling `networks` + `network_members` (e.g. Stargate glyph/chevron networks + intergalactic bridges, Mass Relays, Slipstream hubs) avoiding `O(N²)` pairwise edges.

### Galactic Spin & Time-Rate Contract

- Real-world astronomical coordinates align 100% with IRL positions at `spinTime = 0`.
- Gentle differential galactic rotation (`1×`) runs by default, with a HUD **Time Speed** control (`0×` pause, `1×`, `10×`, `100×`, `1000×`) to freeze sky alignments or accelerate orbital/galactic motion.

## Implementation Roadmap (Framework-First)

### Phase 1 — Foundation (Catalog + Persistence + Regions/Civs/Networks + Time Speed)
1. Pure astronomical coordinate transform (`(l, b, d)` & `(RA, Dec, d)`) + multi-chunk `public/catalog/` manifest & curated Local Group, Milky Way, and Andromeda datasets.
2. Server-first `WorldRepository` (`node:sqlite` default, Postgres-portable DDL, NDJSON snapshot export/import, `CAIRN_WRITE_TOKEN`), `vite-plugin-world.mjs`, standalone `server/serve.mjs`, and client `RemoteWorldStore` + `IndexedDbWorldStore` fallback.
3. Domain models & resolution seam (`CosmicRegion`, `Entity` with `templateId`, `Civilization` with `sphere`/`disc-wedge` territories, `ArchetypeRegistry`, `Connection` & `Network`), removing `V2_SOL_ADDRESS_STR` special-casing and bumping dynamic star buffer headroom.
4. HUD Time Speed control (`0×`..`1000×`) + Compass/picking surfacing of catalog & authored landmarks + live WebGPU browser verification on `http://127.0.0.1:5173/`.

### Phase 2 — Visual Passes (Live Browser Verification)
- **Pass 2A — Milky Way & Galaxy Photorealism**: Upgrade `galaxy-body.wgsl` instance 0 to a short 3D volumetric ray-slab with Beer–Lambert dark dust absorption (Great Rift when inside the disc, crisp dust lanes from above/edge-on), authentic Milky Way SBbc anatomy (27° central bar, 2 primary + 2 minor arms, Orion Spur), spiral-sheared flocculent filaments, blackbody O–M star spectral palette in `galaxy-population.ts`, and lightweight separable HDR bloom in `galaxy.wgsl`.
- **Pass 2B — Compute 3D Noise LUT, 12 Sculpted Nebulae & Lensed Black Holes**: Startup compute-baked `64³`/`128³` tileable 3D noise LUT (per `perf-roadmap-compute-and-workers.md`), wire all 12 currently-ignored `subkind` nebula morphologies in `phenomenon.wgsl` with directional photo-ionization rim lighting, and upgrade `render_black_hole` with deflected-ray gravitational lensing + Doppler beaming.
- **Note on Hillclimb Rubric**: `.opencode/skills/hillclimb/references/rubrics/perception.md` evaluates generic web-UI usability rather than 3D astrophysics/shader fidelity and `.opencode/workflow.json` has no `docs.rubricAddendum`. Phase 2 visual passes will be verified live in the browser directly with the owner; an optional `docs/art-direction-rubric.md` addendum can later tighten OpenCode's automated `perception` gate.

### Phase 3 — Photorealistic Hybrid WebGPU Rendering Tech
- Stay **native WebGPU** (avoiding Three.js/Babylon so reverse-Z double-precision rebasing and shared HDR bloom stay unified), dispatching off each entity's `renderAsset?`:
  1. **Instanced PBR `.glb` (glTF 2.0) + Modular Kitbashing**: Crisp hard-surface spacecraft, satellites, stations, Stargates, Supergates (~90 instanced segments in 1 draw), and Dyson swarms (50k collectors in 1 instanced indirect draw).
  2. **Raymarched SDFs + Domain Repetition + Reverse-Z `@builtin(frag_depth)`**: Infinite-detail Dyson spheres, Ringworlds, and Borg/Forerunner megastructures with exact depth occlusion against `.glb` ships.
  3. **Real Planet Maps + Compute-Baked `1024×1024×6` Cubemaps**: Lazy-streamed NASA Blue Marble / night-city / elevation maps for real worlds, 1 ms compute-baked tectonic/biome/city-light cubemaps for procedural worlds, plus Rayleigh/Mie scattering atmospheres and shadow-receiving planetary rings.
  4. **Spline-Guided Volumetric Corridors & Event Horizons**: Scrolling 3D-noise plasma tunnels for Bajoran Wormhole / Transwarp / Slipstream corridors (visible externally and flyable internally) plus caustic Stargate puddles.
  5. **GPU Compute Particles & Optional 3D Gaussian Splatting**: Asteroid belts, thruster plumes, orbital traffic, and scanned/reconstructed 3D nebula splats.

## Diagnostics & Bug-Report Persistence

- **Browser IndexedDB (`src/diagnostics/store.ts`, `cairn-diagnostics-v1`)**: Stores full report bundles (timestamp, URL/address/camera/drive state, `PerfSnapshot`, user notes, PNG screenshot `Blob`, WebM recording `Blob`, and optional disk/conversation references) so history survives reloads even in static builds.
- **Dev Disk Archive (`.diagnostics/reports/` via `vite-plugin-diagnostics.mjs`)**: In local `npm run dev` sessions, every saved or sent report is written as human- and agent-readable `report.md`, `report.json`, `screenshot.png`, and `recording.webm` so future Antigravity sessions can inspect past bugs directly from disk.
