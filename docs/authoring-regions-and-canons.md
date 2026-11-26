# Authoring Regions, Real-World Catalogs & Sci-Fi Canons

> **Normative spec:** [ADR-0025](adr/0025-hybrid-catalog-regions-and-portable-world-store.md) · **Engineering reference:** [notes/persistence-catalogs-and-authored-worlds.md](notes/persistence-catalogs-and-authored-worlds.md)

Cairn models **one seamless, infinite universe** across three strictly ordered layers:

```text
Layer 2: Persistent Authored Worlds & Civilizations (WorldStore / WorldRepository)
   ↓ falls back to
Layer 1: Real-World Astronomical Catalogs (public/catalog/ static chunks)
   ↓ falls back to
Layer 0: Deterministic Procedural Base (v2 spatial grid + 60k galaxy populations)
```

Real-World astronomy lives at origin cell `(0, 0, 0)` (`v2/0.0.0.0` = Milky Way, `v2/0.0.0.0.0.0` = Sol). Fictional canons (Star Trek, Stargate, Andromeda, original sci-fi) live **simultaneously** in other physical regions of the same 3D universe — or enrich empty stretches of the real Milky Way — without overwriting IRL landmarks or breaking shared links.

---

## Address Bands (Collision-Free by Construction)

| Scope | Procedural (Layer 0) | Real-World Catalog (Layer 1) | Authored / Persistent (Layer 2) | Special |
| --- | --- | --- | --- | --- |
| Intergalactic (`v2/cx.cy.cz.slot`) | `0 .. 999` (`0.0.0.0` = Milky Way) | `1_000 .. 99_999` | `100_000+` | — |
| Intra-galactic (`...sector.node`) | `1 .. 99_999` (`0.0` = Sol) | `100_000 .. 499_999` | `500_000 .. 899_999` | `999_999` = SMBH |

Layer 2 can also **pin and override** any existing Layer 0 or Layer 1 address sparsely (for instance, claiming a procedural star you discovered and attaching a civilization or wormhole to it).

---

## 1. Adding Real-World Astronomical Data (Layer 1)

Real-world datasets live as static, cacheable JSON chunks under `public/catalog/` indexed by `public/catalog/manifest.json`:

- **`intergalactic`**: array of additive chunk files (e.g. `intergalactic/local-group.json`, `intergalactic/messier-galaxies.json`, future `intergalactic/ngc-galaxies.json`).
- **`galaxies`**: map of galaxy address → **array of additive chunk files**, e.g.:
  - `"v2/0.0.0.0"`: `["milky-way/core-landmarks.json", "milky-way/nebulae.json", "milky-way/clusters-and-remnants.json", "milky-way/notable-stars.json"]`
  - `"v2/0.0.0.1001"`: `["andromeda/landmarks.json"]`

To pour in thousands more objects later (such as HYG/Gaia bright stars, OpenNGC DSOs, or exoplanet hosts), generate a new JSON chunk in `public/catalog/` and append its path to `manifest.json` — no engine code changes needed.

### Coordinate & Data Rules for Layer 1

1. **Always store raw astronomical coordinates**, never pre-rotated Cairn world vectors:
   - Galactic `(lDeg, bDeg, distanceLy | distanceMpc)`, **or**
   - Equatorial J2000 `(raDeg, decDeg, distanceLy | distanceMpc)`.
   Cairn's pure coordinate engine transforms both through the Milky Way's disc orientation basis (`galaxyCentreOffsetV2` + `galaxyDiscBasis`), so Sgr A*, Orion (M42), Eagle (M16), Carina, LMC/SMC, and Andromeda (M31) all align in true relative directions and scales from Sol.
2. **Use reserved catalog slots only**: `1_000..99_999` for intergalactic objects (`v2/0.0.0.1001` = M31, etc.), `100_000..499_999` for intra-galactic nodes.
3. **Include interior `pois[]` for rich landmarks**: star-forming nebulae and clusters can carry real depth-7 sub-targets (e.g. Trapezium Cluster inside Orion M42, Pillars I–III inside Eagle M16, Crab Pulsar inside M1).
4. **Preserve provenance metadata**: attach `catalogIds` (`['M42', 'NGC 1976']`), `constellation`, `spectralType`, `distanceLy`, `source`, and short descriptions in `meta`.

---

## 2. Authoring Sci-Fi Canons & Multi-Galaxy `CosmicRegion`s (Layer 2)

### The Anchor-Relative `CosmicRegion` Rule

Every non-origin canon gets its own **`CosmicRegion`** record (`regions` table):

- Pick a clean anchor cell `(cx, cy, cz)` within `|cx, cy, cz| ≤ 10_000` (keeping intergalactic `Float64` precision crisp while planetary precision stays identical everywhere per `ADR-0008`). Leave 50–100+ cells (~200–400 Mpc) of buffer between major regions so they feel genuinely distant in deep space while remaining reachable by wormholes, conduits, or high-tier drives.
- **Never hardcode global `(cx, cy, cz)` on every galaxy inside a canon.** Define each canon galaxy at an **anchor-relative Mpc offset** from its region's `anchorCell`. Moving a whole canon or importing a community region only updates one `anchorCell`.
- Assign a clear `packId` (e.g. `'star-trek'`, `'stargate'`, `'andromeda-tv'`, `'my-lore'`) for export, backup, and Git sharing. All packs coexist live in the universe by default.

### Worked Canon Blueprints

#### A. Star Trek Region (e.g. `regionId: 'star-trek'`, `packId: 'star-trek'`)
- **Galaxies:** Star Trek Milky Way at anchor offset `(0, 0, 0)` (authored slot `100_000+` in the region's anchor cell).
- **Sol & Systems:** Author Star Trek Sol using `templateId: 'sol'` (inheriting Sol's real 8 planets without duplicating data or special-casing the engine) and add orbital/local overrides (Earth Spacedock, Utopia Planitia, Mars terraforming), plus Vulcan, Qo'noS, Romulus, Cardassia, Bajor, Deep Space 9, and Wolf 359 in node slots `500_000..899_999`.
- **Quadrants & Empires (`territories`):**
  - Use `disc-wedge` territories (`galaxyAddress`, `startAngleRad`, `endAngleRad`, `innerRadiusFraction`, `outerRadiusFraction`) for the **Alpha, Beta, Gamma, and Delta Quadrants** and any sector grids.
  - Use `sphere` territories (`centerM`, `radiusM`) for **Federation, Klingon, Romulan, Cardassian, Dominion, and Borg** space (with `parentFactionId`, `era`, and `alignment`).
- **Wormholes & Conduits (`connections`):**
  - Point-to-point `connection` (`kind: 'wormhole'`, bidirectional) for the **Bajoran Wormhole** linking DS9/Bajor in the Alpha Quadrant to the Idran system in the Gamma Quadrant.
  - Optional cross-region `connection` (`kind: 'conduit'`) linking Real-World Sol (`v2/0.0.0.0.0.0`) to Star Trek Sol.

#### B. Stargate Region (e.g. `regionId: 'stargate'`, `packId: 'stargate'`)
- **Multi-Galaxy Layout (all anchor-relative Mpc offsets):**
  - Stargate Milky Way at `(0, 0, 0)`
  - **Pegasus Galaxy** at ~0.92 Mpc (~3 Mly) relative offset
  - **Ida Galaxy** (Asgard) at ~1.2 Mpc relative offset
  - **Ori Galaxy** at ~15+ Mpc relative offset
- **Gate Networks (`networks` + `network_members`):**
  - Never create `O(N²)` pairwise edges between every Stargate. Register linear-scaling networks (`'stargate-milky-way'`, `'stargate-pegasus'`, `'stargate-destiny'`) and add each gated world as a `network_member` carrying its 7-chevron glyph code / address metadata.
  - Add point-to-point `connections` (`kind: 'supergate'` or `'wormhole'`) for 8-chevron intergalactic bridges (Milky Way ↔ Atlantis/Pegasus) and the Ori Supergate.
- **Territories:** `sphere` / `disc-wedge` domains for Tau'ri, Goa'uld System Lords, Asgard, Tok'ra, Replicators, and Wraith.

#### C. Andromeda (TV) Region (e.g. `regionId: 'andromeda-tv'`, `packId: 'andromeda-tv'`)
- **Tri-Galaxy Commonwealth:** Place Andromeda-canon Milky Way, Andromeda, and Triangulum at anchor-relative Mpc offsets, linked by `slipstream` networks and point-to-point `conduit` corridors, with Systems Commonwealth / Nietzschean / Magog territories.

#### D. Sci-Fi Additions Inside the Real Milky Way
- Because `Civilization.territories` supports both `sphere` and `disc-wedge` regions on **any** galaxy, you (and authorized editors) can populate empty stretches of the real-world Milky Way (`v2/0.0.0.0`) with original alien civilizations, megastructures (node slots `500_000..899_999`), or sparse **pin-and-override** claims on procedural stars without altering IRL cataloged landmarks.

---

## 3. Reusable Templates & Procedural `Archetype` Seeds

- **System/Object Templates (`templateId`):** Authored entities can set `templateId: 'sol'` (or any custom template) and provide only sparse overrides (name, planet tweaks, megastructures, lore), keeping multi-canon Sol variants DRY and maintainable.
- **Procedural `Archetype` Seeds (`archetypes` table):** Any hand-crafted megastructure, alien civilization style, or star system can register an `Archetype` seed (`ArchetypeRegistry`) so Layer 0 spawns procedural variations across distant unexplored galaxies.
  - *Determinism rule:* Built-in shipped archetypes are versioned with the generator; user-created local/server archetypes are scoped cleanly so standard un-configured `v2/...` URLs remain reproducible.

---

## 4. Self-Hosting, Editorial Permissions & Scaling Beyond SQLite

- **Dev & Self-Hosted Runtime:** Both `npm run dev` (`vite-plugin-world.mjs`) and production `npm run start` (`server/serve.mjs`) expose `/api/world/...` backed by the async `WorldRepository` interface (`node:sqlite` WAL DB at `data/cairn-world.sqlite` by default). Static/offline builds automatically fall back to `IndexedDbWorldStore`.
- **Editorial Permissions:** Set `CAIRN_WRITE_TOKEN` on your self-hosted server so public visitors explore your universe read-only while you and trusted editors with the token can create/edit entities, territories, connections, and civilizations.
- **Portability & SQLite → PostgreSQL Migration:**
  - The database schema uses strict PostgreSQL-compatible types (string/UUID primary keys, ISO-8601 UTC timestamps, standard `TEXT`/`INTEGER`/`REAL` + JSON payloads, explicit `schema_migrations`).
  - Export/import packs (`packId`) as JSON bundles for sharing, or dump/restore the entire world via streaming NDJSON snapshots (`GET/POST /api/world/snapshot`) whenever you decide to swap `SqliteWorldRepository` for a `PostgresWorldRepository` (`DATABASE_URL`).

---

## 5. Authoring Pitfalls Checklist

- **Do not** hardcode global `(cx, cy, cz)` coordinates inside child galaxies of a `CosmicRegion` — always derive them from `region.anchorCell` + relative Mpc offset.
- **Do not** model Stargate, Mass Relay, or Slipstream grids as `N × (N − 1)` pairwise `connections` — use `networks` + `network_members` (`O(N)` rows) plus explicit `connections` only for point-to-point wormholes/supergates/bridges.
- **Do not** assign authored nodes into Layer 0 procedural slots (`0..999` intergalactic, `1..99_999` intra-galactic) unless you intentionally want a sparse Layer 2 pin-and-override on an existing procedural object.
- **Do not** pre-rotate real-world `(x, y, z)` coordinates manually for Layer 1 — always store `(lDeg, bDeg, d)` or `(raDeg, decDeg, d)` so `spinTime = 0` alignment stays exact across Milky Way orientation/scale updates.
