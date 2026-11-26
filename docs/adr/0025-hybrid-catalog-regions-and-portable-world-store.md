# 0025 — Hybrid catalogs, unified cosmic regions, and portable world persistence

**Status:** accepted (2026-11-26)
**Context:** Cairn v2 (`ADR-0008`, `ADR-0022`, `ADR-0024`) provides an infinite deterministic 3D cell grid (`v2/cx.cy.cz.slot`) and intra-galactic nodes (`...sector.node`). Expanding Cairn over multiple years requires combining (1) accurate real-world astronomical data for the Milky Way, Andromeda, and the Local Group, (2) persistent hand-authored sci-fi canons (Star Trek, Stargate, Andromeda, original lore), alien civilizations with richer territories, and inter-node connections/networks inside **one seamless infinite universe**, and (3) self-hosted multi-user persistence that starts zero-setup today yet migrates cleanly to PostgreSQL if write concurrency or horizontal scaling outgrows SQLite — all without regressing per-frame GPU/CPU budgets or breaking `ADR-0009` address invariants.

## Decision

1. **Three-layer precedence (extending `ADR-0009`):** Every object, node, recipe, name, and system resolves through one strict order:
   `Layer 2 (Authored / Persistent WorldStore)` → `Layer 1 (Real-World Astronomical Catalog)` → `Layer 0 (Deterministic Procedural Base)`.
   Layer 2 may also **pin and override** any procedural or catalog address sparsely (e.g., claiming a discovered procedural star or attaching a gate/civilization) while preserving coordinates.

2. **Collision-free `v2` address bands:**

   | Scope | Procedural (Layer 0) | Real-World Catalog (Layer 1) | Authored / Persistent (Layer 2) | Special |
   | --- | --- | --- | --- | --- |
   | Intergalactic (`v2/cx.cy.cz.slot`) | `0 .. 999` (`0.0.0.0` = Milky Way) | `1_000 .. 99_999` | `100_000+` | — |
   | Intra-galactic (`...sector.node`) | `1 .. 99_999` (`0.0` = Sol) | `100_000 .. 499_999` | `500_000 .. 899_999` | `999_999` = SMBH |

3. **One unified infinite universe with first-class `CosmicRegion`s:**
   - The Real-World Local Group / Cosmos sits at origin cell `(0, 0, 0)`.
   - Additional canons and custom universes coexist simultaneously as physical `CosmicRegion` neighborhoods anchored at distinct cells (`|cx, cy, cz| ≤ 10_000`), keeping intergalactic `Float64` flight crisp while planetary precision remains identical anywhere via per-frame rebasing (`ADR-0008`).
   - Galaxies inside a region are placed via **anchor-relative Mpc offsets**, allowing an entire region to be relocated or imported by moving one anchor.
   - `packId` is an organizational / import-export / backup namespace (not a mutually exclusive canon toggle); all packs coexist live in the universe by default.

4. **Extensible multi-chunk Layer 1 astronomical catalogs (`public/catalog/`):**
   - `public/catalog/manifest.json` declares additive intergalactic chunks and per-galaxy chunk arrays (`v2/0.0.0.0` → Milky Way chunks, `v2/0.0.0.1001` → Andromeda chunks, etc.), enabling future ingestion of 10k+ HYG/Gaia stars or OpenNGC datasets without engine code changes.
   - Catalog entries store verifiable raw coordinates — Galactic `(lDeg, bDeg, distanceLy | distanceMpc)` or Equatorial J2000 `(raDeg, decDeg, distance)` — converted by one pure coordinate helper using the Milky Way's orientation basis so Sol's sky aligns IRL nebulae, clusters, LMC/SMC, and Andromeda in true relative directions and scales.
   - Dynamic star/instance buffer sizing removes fixed `512`-star headroom limits, and catalog/authored merges occur once on cell/galaxy entry (`O(1)` lookup, zero per-frame overhead).

5. **Zero-regret self-hostable Layer 2 persistence (`WorldStore` / `WorldRepository`):**
   - **Client (`WorldStore`):** Probes `/api/world/status` at boot. Uses `RemoteWorldStore` when served by Vite dev middleware (`vite-plugin-world.mjs`) or the standalone Node 22 server (`server/serve.mjs`); falls back seamlessly to `IndexedDbWorldStore` (`cairn-world-v1`) on static/offline deployments.
   - **Server (`server/world-api.mjs`):** Shared HTTP JSON handler with optional `CAIRN_WRITE_TOKEN` editorial auth (public read-only exploration vs. authorized editors) talking strictly to an async `WorldRepository` interface.
   - **Database & PostgreSQL portability:** Default backend is `SqliteWorldRepository` via Node 22 built-in `node:sqlite` (WAL mode, `data/cairn-world.sqlite`). DDL obeys strict PostgreSQL-portable rules from Day 1: string/UUID primary keys (no SQLite `ROWID`/`AUTOINCREMENT`), ISO-8601 UTC timestamps, standard `TEXT`/`INTEGER`/`REAL` + JSON payload columns, explicit `schema_migrations`, and streaming NDJSON/JSON snapshot export/import so migrating SQLite → PostgreSQL (`DATABASE_URL`) later requires only a drop-in adapter and one export/import pass.

6. **Core domain schema (5 primitives):**
   - `regions`: `id`, `name`, `packId`, `anchorCell`, `entryAddress`, `lore`, `tags`.
   - `entities`: `id`, `address`, `scope`, `galaxyAddress`, `cellKey`, `regionId`, `packId`, `kind`, `name`, `templateId?` (e.g. `sol` template so Star Trek Sol / Stargate Sol inherit and override without engine special-casing), astronomical/local coordinates, `payload`, `meta`, and optional `renderAsset?` (`{ kind: 'procedural' | 'gltf-mesh' | 'modular-kitbash' | 'sdf-megastructure' | 'planet-maps', uri?, instanceLayout? }`) so real planet maps, instanced `.glb` spacecraft/stations/Supergates, SDF megastructures, and spline corridors attach cleanly later with zero schema migration.
   - `civilizations`: `id`, `name`, `regionId`, `packId`, `parentFactionId?`, `era?`, `alignment?`, `kardashev`, `techStyle`, `homeAddress`, `territories` (discriminated union of `sphere` `{ centerM, radiusM, label? }` and `disc-wedge` `{ galaxyAddress, startAngleRad, endAngleRad, innerRadiusFraction, outerRadiusFraction, label? }` — supporting both sci-fi quadrants/sectors and sci-fi additions to empty regions of the real Milky Way), `installations[]`, `lore`, `archetypeSpec?`.
   - `archetypes`: reusable procedural variation seeds (`ArchetypeRegistry`) consumed by Layer 0 without breaking shared URL determinism (shipped archetypes versioned; user-authored archetypes scoped cleanly).
   - `connections` & `networks`:
     - Point-to-point `connections` (`wormhole`, `supergate`, `conduit`, `hyperlane`, `slipstream`) linking any two addresses intra-region (e.g. Bajoran Wormhole) or cross-region (e.g. Real Sol ↔ Star Trek Sol).
     - Linear-scaling `networks` + `network_members` (Stargate glyph/chevron networks + intergalactic bridges, Mass Relays, Slipstream hubs) avoiding `O(N²)` pairwise edges.

7. **Galactic spin & time-rate contract:** Real-world coordinates align 100% at `spinTime = 0`; differential galactic rotation runs gently by default (`1×`) with user-controllable time speed (`0×` pause, `1×`, `10×`, `100×`, `1000×`).

8. **Native WebGPU hybrid rendering strategy (Phase 3+):** Cairn stays native WebGPU (rather than adopting Three.js/Babylon) so reverse-Z double-precision rebasing and shared HDR passes remain intact, combining 5 complementary techniques keyed off `renderAsset?`: (1) instanced PBR `.glb` (glTF 2.0) + modular kitbashing for spacecraft, satellites, stations, Supergates, and Dyson swarms, (2) raymarched SDFs + domain repetition + reverse-Z `@builtin(frag_depth)` for Dyson spheres, Ringworlds, and Borg structures, (3) real planet PBR maps + startup compute-baked `1024×1024×6` procedural cubemaps + Rayleigh/Mie atmospheres + shadow-receiving rings, (4) spline-guided volumetric corridors & gate event horizons, and (5) GPU compute particle systems / optional 3D Gaussian Splatting.

## Options considered

| Option | Shape | Verdict |
| --- | --- | --- |
| A. Server-first `WorldRepository` (SQLite default, Postgres-portable) + IndexedDB fallback + Unified `CosmicRegion`s | Coexisting regions in one universe, linear networks, async portable SQL seam | Chosen |
| B. IndexedDB-only browser persistence | Client-local database without server API | Rejected — cannot persist or share authored worlds across devices when self-hosted |
| C. Mutually exclusive canon toggles overwriting `(0, 0, 0)` | One active pack swaps out the origin | Rejected — breaks the unified-universe vision and prevents cross-region conduits and travel |
| D. Hardcoded absolute `(cx, cy, cz)` per galaxy & pairwise `O(N²)` gate edges | Global cell coordinates baked per entry; all-to-all links | Rejected — makes region relocation brittle and causes quadratic row blowup for Stargate networks |

## Why

- Separating `WorldRepository` behind an async interface with PostgreSQL-portable DDL gives Cairn zero-dependency single-file self-hosting today (`node:sqlite` in Node 22) without locking multi-year worldbuilding into SQLite if write concurrency or horizontal scaling eventually demands PostgreSQL.
- Treating canons as anchor-relative `CosmicRegion`s inside one infinite grid preserves `ADR-0008` precision everywhere, lets real-world and sci-fi galaxies coexist, and supports both intra-canon wormholes/gate networks and cross-canon conduits naturally.
- Keeping `disc-wedge` and `sphere` territory primitives on `civilizations` supports both classic quadrant-style sci-fi maps and filling empty regions of the real Milky Way cleanly.

## Consequences

- Every engine resolver (`resolveSystem`, `resolveV2Phenomenon`, `v2NodeName`, `v2ObjectName`, `galaxyRecipe`, `classifyNode`, `spatial-grid`, `galaxy-population`) must route through the single `Layer 2 → Layer 1 → Layer 0` seam rather than special-casing `V2_SOL_ADDRESS_STR`.
- Adding large future astronomical catalogs (HYG/Gaia, OpenNGC) becomes data-only work in `public/catalog/manifest.json` + chunk JSON files.
- A future `PostgresWorldRepository` adapter (`DATABASE_URL`) and NDJSON snapshot migration CLI can be added without modifying client stores, HTTP routes, or world data schemas.
