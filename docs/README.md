# Cairn Documentation Map

This directory is the durable engineering and worldbuilding record for **Cairn** (`agent/antigravity-v2-skeleton`).

## Active Architecture & Guides

- **[adr/README.md](adr/README.md)** — Architecture Decision Records (`0001`–`0025`). Normative design choices including [ADR-0025](adr/0025-hybrid-catalog-regions-and-portable-world-store.md) (hybrid catalogs, unified cosmic regions, territories, networks, and portable `WorldRepository` persistence).
- **[authoring-regions-and-canons.md](authoring-regions-and-canons.md)** — Step-by-step guide for adding real-world astronomical catalog chunks and authoring multi-galaxy sci-fi regions (Star Trek, Stargate, Andromeda, original lore), territories, wormholes, and gate networks.
- **[notes/persistence-catalogs-and-authored-worlds.md](notes/persistence-catalogs-and-authored-worlds.md)** — Working engineering reference for the 3-layer universe data model, self-hosted SQLite → PostgreSQL persistence, and Phase 1 / Phase 2 implementation roadmap.
- **[notes/perf-roadmap-compute-and-workers.md](notes/perf-roadmap-compute-and-workers.md)** — Measured Phase 1 performance baseline and WebGPU compute / Web Worker roadmap.
- **[notes/two-agent-workflow.md](notes/two-agent-workflow.md)** — Branch/handoff coordination rules between Antigravity (Neon) and OpenCode seats.

## Environment & Tooling Notes

- **[notes/README.md](notes/README.md)** — Purpose and rules for `docs/notes/`. Specific quirk notes live alongside it (`vite-multiple-tabs.md`, `webgpu-canvas-snapshot.md`, `powershell-writes-cp1252.md`, etc.).

## Historical Spec, Councils, Audits & References

- **[issues/](issues/)** — Original Layer 0–4 specification (`spec.md`), council records (`council-layer-3.md`, `council-layer-4.md`, `council-many-galaxies.md`), layer tickets (`tickets/`), gate scorecards (`gates/`), and rolling engineering log (`status.md`).
- **[security/](security/)** — Historical security audit records.
- **[reference/](reference/)** — Curated reference image notes (plus owner's 2K `celestial-lab` references preserved in `.scratch/user-references/`).
- **Live Owner Dashboard:** `public/status.html` (served at `/status.html` and linked from the HUD).
