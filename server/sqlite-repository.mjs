import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { encodeCatalogStarsBinary } from './catalog-star-binary.mjs';

export const WORLD_SCHEMA_VERSION = 2;

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS regions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    anchor_cx INTEGER NOT NULL,
    anchor_cy INTEGER NOT NULL,
    anchor_cz INTEGER NOT NULL,
    entry_address TEXT NOT NULL,
    lore TEXT,
    tags_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL,
    galaxy_address TEXT,
    cell_key TEXT,
    region_id TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    subtitle TEXT,
    template_id TEXT,
    coord_json TEXT,
    offset_json TEXT,
    payload_json TEXT NOT NULL,
    meta_json TEXT NOT NULL,
    render_asset_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_entities_galaxy ON entities (galaxy_address)`,
  `CREATE INDEX IF NOT EXISTS idx_entities_cell ON entities (cell_key)`,
  `CREATE INDEX IF NOT EXISTS idx_entities_address ON entities (address)`,
  `CREATE INDEX IF NOT EXISTS idx_entities_pack ON entities (pack_id)`,
  `CREATE INDEX IF NOT EXISTS idx_entities_name ON entities (name COLLATE NOCASE)`,
  `CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities (kind)`,
  `CREATE TABLE IF NOT EXISTS civilizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    region_id TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    parent_faction_id TEXT,
    era TEXT,
    alignment TEXT,
    kardashev INTEGER NOT NULL,
    tech_style TEXT NOT NULL,
    home_address TEXT NOT NULL,
    territories_json TEXT NOT NULL,
    installations_json TEXT NOT NULL,
    lore TEXT,
    archetype_spec_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_civs_region ON civilizations (region_id)`,
  `CREATE INDEX IF NOT EXISTS idx_civs_pack ON civilizations (pack_id)`,
  `CREATE TABLE IF NOT EXISTS archetypes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    kind TEXT NOT NULL,
    weight REAL NOT NULL,
    spec_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    from_address TEXT NOT NULL,
    to_address TEXT NOT NULL,
    bidirectional INTEGER NOT NULL,
    travel_seconds REAL,
    required_drive TEXT,
    visual_style TEXT,
    lore TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_conn_from ON connections (from_address)`,
  `CREATE INDEX IF NOT EXISTS idx_conn_to ON connections (to_address)`,
  `CREATE TABLE IF NOT EXISTS networks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    region_id TEXT,
    lore TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS network_members (
    id TEXT PRIMARY KEY,
    network_id TEXT NOT NULL,
    address TEXT NOT NULL,
    code TEXT,
    label TEXT,
    tier INTEGER,
    metadata_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (network_id) REFERENCES networks(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_net_members_net ON network_members (network_id)`,
  `CREATE INDEX IF NOT EXISTS idx_net_members_addr ON network_members (address)`,
  `CREATE TABLE IF NOT EXISTS catalog_stars (
    address TEXT PRIMARY KEY,
    galaxy_address TEXT NOT NULL,
    region_id TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    sector INTEGER NOT NULL,
    node_index INTEGER NOT NULL,
    name TEXT,
    spectral_class TEXT NOT NULL,
    r DOUBLE PRECISION NOT NULL,
    g DOUBLE PRECISION NOT NULL,
    b DOUBLE PRECISION NOT NULL,
    brightness DOUBLE PRECISION NOT NULL,
    size DOUBLE PRECISION NOT NULL,
    abs_mag DOUBLE PRECISION,
    app_mag DOUBLE PRECISION,
    dist_ly DOUBLE PRECISION,
    ra_deg DOUBLE PRECISION,
    dec_deg DOUBLE PRECISION,
    l_deg DOUBLE PRECISION,
    b_deg DOUBLE PRECISION,
    temp_k DOUBLE PRECISION,
    x_m DOUBLE PRECISION NOT NULL,
    y_m DOUBLE PRECISION NOT NULL,
    z_m DOUBLE PRECISION NOT NULL,
    cell_x INTEGER NOT NULL,
    cell_y INTEGER NOT NULL,
    cell_z INTEGER NOT NULL,
    is_landmark INTEGER NOT NULL DEFAULT 0,
    meta_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cat_stars_galaxy_bright ON catalog_stars (galaxy_address, is_landmark DESC, brightness DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_cat_stars_galaxy_cell ON catalog_stars (galaxy_address, cell_x, cell_y, cell_z)`,
  `CREATE INDEX IF NOT EXISTS idx_cat_stars_pack ON catalog_stars (pack_id)`,
  `CREATE INDEX IF NOT EXISTS idx_cat_stars_source ON catalog_stars (source, source_id)`,
  `CREATE INDEX IF NOT EXISTS idx_cat_stars_name ON catalog_stars (name COLLATE NOCASE)`,
];

function escapeSqlLike(raw) {
  return String(raw ?? '').replace(/[!%_]/g, '!$&');
}

function buildAltCatalogLike(q) {
  const m = String(q ?? '').trim().match(/^([A-Za-z]+)\s*(\d+)$/);
  if (!m) return null;
  return `%${escapeSqlLike(m[1])}%${escapeSqlLike(m[2])}%`;
}

function formatEntityDistanceLabel(meta) {
  if (!meta || typeof meta !== 'object') return undefined;
  if (typeof meta.distanceMpc === 'number' && Number.isFinite(meta.distanceMpc) && meta.distanceMpc > 0) {
    return meta.distanceMpc >= 1
      ? `${meta.distanceMpc.toFixed(1)} Mpc`
      : `${meta.distanceMpc.toFixed(3)} Mpc`;
  }
  if (typeof meta.distanceLy === 'number' && Number.isFinite(meta.distanceLy) && meta.distanceLy > 0) {
    return `${Math.round(meta.distanceLy).toLocaleString('en-US')} ly`;
  }
  return undefined;
}

function scoreWorldMatch(name, qLower, { isCurated = false, isLandmark = false, baseBoost = 0 } = {}) {
  const n = String(name ?? '').trim().toLowerCase();
  let score = baseBoost;
  if (isCurated) score += 80;
  if (isLandmark) score += 40;
  if (!qLower) return score;
  if (n === qLower) score += 1000;
  else if (n.startsWith(qLower)) score += 500;
  else if (n.includes(` ${qLower}`) || n.includes(`(${qLower}`)) score += 260;
  else if (n.includes(qLower)) score += 120;
  else score += 30;
  return score;
}

function nowIso() {
  return new Date().toISOString();
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function rowToRegion(row) {
  return {
    id: row.id,
    name: row.name,
    packId: row.pack_id,
    anchorCell: { cx: row.anchor_cx, cy: row.anchor_cy, cz: row.anchor_cz },
    entryAddress: row.entry_address,
    ...(row.lore != null ? { lore: row.lore } : {}),
    tags: safeJsonParse(row.tags_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToEntity(row) {
  const entity = {
    id: row.id,
    address: row.address,
    scope: row.scope,
    galaxyAddress: row.galaxy_address ?? null,
    cellKey: row.cell_key ?? null,
    regionId: row.region_id,
    packId: row.pack_id,
    kind: row.kind,
    name: row.name,
    ...(row.subtitle != null ? { subtitle: row.subtitle } : {}),
    ...(row.template_id != null ? { templateId: row.template_id } : {}),
    ...(row.coord_json ? { coord: safeJsonParse(row.coord_json, undefined) } : {}),
    ...(row.offset_json ? { offsetM: safeJsonParse(row.offset_json, undefined) } : {}),
    payload: safeJsonParse(row.payload_json, {}),
    meta: safeJsonParse(row.meta_json, {}),
    ...(row.render_asset_json ? { renderAsset: safeJsonParse(row.render_asset_json, undefined) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return entity;
}

function rowToCivilization(row) {
  return {
    id: row.id,
    name: row.name,
    regionId: row.region_id,
    packId: row.pack_id,
    ...(row.parent_faction_id != null ? { parentFactionId: row.parent_faction_id } : {}),
    ...(row.era != null ? { era: row.era } : {}),
    ...(row.alignment != null ? { alignment: row.alignment } : {}),
    kardashev: row.kardashev,
    techStyle: row.tech_style,
    homeAddress: row.home_address,
    territories: safeJsonParse(row.territories_json, []),
    installations: safeJsonParse(row.installations_json, []),
    ...(row.lore != null ? { lore: row.lore } : {}),
    ...(row.archetype_spec_json
      ? { archetypeSpec: safeJsonParse(row.archetype_spec_json, undefined) }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToArchetype(row) {
  return {
    id: row.id,
    name: row.name,
    packId: row.pack_id,
    scope: row.scope,
    kind: row.kind,
    weight: row.weight,
    spec: safeJsonParse(row.spec_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToConnection(row) {
  return {
    id: row.id,
    name: row.name,
    packId: row.pack_id,
    kind: row.kind,
    fromAddress: row.from_address,
    toAddress: row.to_address,
    bidirectional: Boolean(row.bidirectional),
    ...(row.travel_seconds != null ? { travelSeconds: row.travel_seconds } : {}),
    ...(row.required_drive != null ? { requiredDrive: row.required_drive } : {}),
    ...(row.visual_style != null ? { visualStyle: row.visual_style } : {}),
    ...(row.lore != null ? { lore: row.lore } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToNetwork(row) {
  return {
    id: row.id,
    name: row.name,
    packId: row.pack_id,
    kind: row.kind,
    ...(row.region_id != null ? { regionId: row.region_id } : {}),
    ...(row.lore != null ? { lore: row.lore } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToNetworkMember(row) {
  return {
    id: row.id,
    networkId: row.network_id,
    address: row.address,
    ...(row.code != null ? { code: row.code } : {}),
    ...(row.label != null ? { label: row.label } : {}),
    ...(row.tier != null ? { tier: row.tier } : {}),
    metadata: safeJsonParse(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCatalogStar(row) {
  return {
    address: row.address,
    galaxyAddress: row.galaxy_address,
    regionId: row.region_id,
    packId: row.pack_id,
    source: row.source,
    sourceId: row.source_id,
    sector: row.sector,
    nodeIndex: row.node_index,
    ...(row.name != null ? { name: row.name } : {}),
    spectralClass: row.spectral_class,
    offsetM: { x: row.x_m, y: row.y_m, z: row.z_m },
    color: [row.r, row.g, row.b],
    brightness: row.brightness,
    size: row.size,
    ...(row.abs_mag != null ? { absMag: row.abs_mag } : {}),
    ...(row.app_mag != null ? { appMag: row.app_mag } : {}),
    ...(row.dist_ly != null ? { distLy: row.dist_ly } : {}),
    ...(row.ra_deg != null ? { raDeg: row.ra_deg } : {}),
    ...(row.dec_deg != null ? { decDeg: row.dec_deg } : {}),
    ...(row.l_deg != null ? { lDeg: row.l_deg } : {}),
    ...(row.b_deg != null ? { bDeg: row.b_deg } : {}),
    ...(row.temp_k != null ? { tempK: row.temp_k } : {}),
    cell: { x: row.cell_x, y: row.cell_y, z: row.cell_z },
    isLandmark: Boolean(row.is_landmark),
    meta: safeJsonParse(row.meta_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Portable async `WorldRepository` backed by Node 22's built-in `node:sqlite`.
 * Keeps every method async and every column PostgreSQL-portable so swapping to a
 * `PostgresWorldRepository` requires zero changes upstream.
 */
export class SqliteWorldRepository {
  constructor(options = {}) {
    const defaultPath = path.join(process.cwd(), 'data', 'cairn-world.sqlite');
    this.dbPath = options.dbPath ?? defaultPath;
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    for (const ddl of DDL_STATEMENTS) {
      this.db.exec(ddl);
    }

    const existingVer = this.db
      .prepare('SELECT version FROM schema_migrations WHERE version = ?')
      .get(WORLD_SCHEMA_VERSION);
    if (!existingVer) {
      this.db
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(WORLD_SCHEMA_VERSION, nowIso());
    }

    // Seed the origin Local Group region idempotently.
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO regions
          (id, name, pack_id, anchor_cx, anchor_cy, anchor_cz, entry_address, lore, tags_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'local-group',
        'Local Group (Real-World)',
        'cairn-real-world',
        0,
        0,
        0,
        'v2/0.0.0.0',
        'Origin cosmic neighborhood hosting the Milky Way, Sol, Andromeda (M31), Triangulum, and Local Group dwarfs.',
        JSON.stringify(['real-world', 'origin']),
        ts,
        ts,
      );
  }

  async getStatus(authRequired = false) {
    const countOf = (table) =>
      Number(this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get().cnt ?? 0);
    return {
      ok: true,
      backend: 'sqlite',
      schemaVersion: WORLD_SCHEMA_VERSION,
      writable: true,
      authRequired,
      counts: {
        regions: countOf('regions'),
        entities: countOf('entities'),
        civilizations: countOf('civilizations'),
        archetypes: countOf('archetypes'),
        connections: countOf('connections'),
        networks: countOf('networks'),
        catalogStars: countOf('catalog_stars'),
      },
    };
  }

  async listRegions() {
    const rows = this.db.prepare('SELECT * FROM regions ORDER BY id ASC').all();
    return rows.map(rowToRegion);
  }

  async upsertRegion(region) {
    const ts = nowIso();
    const createdAt = region.createdAt || ts;
    const updatedAt = region.updatedAt || ts;
    this.db
      .prepare(
        `INSERT INTO regions
          (id, name, pack_id, anchor_cx, anchor_cy, anchor_cz, entry_address, lore, tags_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          pack_id = excluded.pack_id,
          anchor_cx = excluded.anchor_cx,
          anchor_cy = excluded.anchor_cy,
          anchor_cz = excluded.anchor_cz,
          entry_address = excluded.entry_address,
          lore = excluded.lore,
          tags_json = excluded.tags_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        region.id,
        region.name,
        region.packId || 'default',
        region.anchorCell?.cx | 0,
        region.anchorCell?.cy | 0,
        region.anchorCell?.cz | 0,
        region.entryAddress,
        region.lore ?? null,
        JSON.stringify(region.tags ?? []),
        createdAt,
        updatedAt,
      );
    return rowToRegion(this.db.prepare('SELECT * FROM regions WHERE id = ?').get(region.id));
  }

  async deleteRegion(id) {
    const res = this.db.prepare('DELETE FROM regions WHERE id = ?').run(id);
    return res.changes > 0;
  }

  async queryByGalaxy(galaxyAddress) {
    const rows = this.db
      .prepare('SELECT * FROM entities WHERE galaxy_address = ? ORDER BY address ASC')
      .all(galaxyAddress);
    return rows.map(rowToEntity);
  }

  async queryByCells(cellKeys) {
    const keys = [...new Set(cellKeys.filter((k) => typeof k === 'string' && k.length > 0))];
    if (keys.length === 0) return [];
    const placeholders = keys.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM entities WHERE cell_key IN (${placeholders}) ORDER BY address ASC`)
      .all(...keys);
    return rows.map(rowToEntity);
  }

  async getEntityByAddress(address) {
    const row = this.db.prepare('SELECT * FROM entities WHERE address = ?').get(address);
    return row ? rowToEntity(row) : null;
  }

  async upsertEntity(entity) {
    const ts = nowIso();
    const createdAt = entity.createdAt || ts;
    const updatedAt = entity.updatedAt || ts;
    this.db
      .prepare(
        `INSERT INTO entities
          (id, address, scope, galaxy_address, cell_key, region_id, pack_id, kind, name, subtitle, template_id, coord_json, offset_json, payload_json, meta_json, render_asset_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          address = excluded.address,
          scope = excluded.scope,
          galaxy_address = excluded.galaxy_address,
          cell_key = excluded.cell_key,
          region_id = excluded.region_id,
          pack_id = excluded.pack_id,
          kind = excluded.kind,
          name = excluded.name,
          subtitle = excluded.subtitle,
          template_id = excluded.template_id,
          coord_json = excluded.coord_json,
          offset_json = excluded.offset_json,
          payload_json = excluded.payload_json,
          meta_json = excluded.meta_json,
          render_asset_json = excluded.render_asset_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        entity.id,
        entity.address,
        entity.scope,
        entity.galaxyAddress ?? null,
        entity.cellKey ?? null,
        entity.regionId || 'local-group',
        entity.packId || 'default',
        entity.kind,
        entity.name,
        entity.subtitle ?? null,
        entity.templateId ?? null,
        entity.coord ? JSON.stringify(entity.coord) : null,
        entity.offsetM ? JSON.stringify(entity.offsetM) : null,
        JSON.stringify(entity.payload ?? {}),
        JSON.stringify(entity.meta ?? {}),
        entity.renderAsset ? JSON.stringify(entity.renderAsset) : null,
        createdAt,
        updatedAt,
      );
    return rowToEntity(this.db.prepare('SELECT * FROM entities WHERE id = ?').get(entity.id));
  }

  async deleteEntity(id) {
    const res = this.db.prepare('DELETE FROM entities WHERE id = ? OR address = ?').run(id, id);
    return res.changes > 0;
  }

  async listCivilizations(filter = {}) {
    const clauses = [];
    const args = [];
    if (filter.regionId) {
      clauses.push('region_id = ?');
      args.push(filter.regionId);
    }
    if (filter.packId) {
      clauses.push('pack_id = ?');
      args.push(filter.packId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM civilizations ${where} ORDER BY name ASC`).all(...args);
    const list = rows.map(rowToCivilization);
    if (filter.galaxyAddress) {
      return list.filter(
        (c) =>
          c.homeAddress.startsWith(`${filter.galaxyAddress}.`) ||
          c.territories.some((t) => t.galaxyAddress === filter.galaxyAddress),
      );
    }
    return list;
  }

  async upsertCivilization(civ) {
    const ts = nowIso();
    const createdAt = civ.createdAt || ts;
    const updatedAt = civ.updatedAt || ts;
    this.db
      .prepare(
        `INSERT INTO civilizations
          (id, name, region_id, pack_id, parent_faction_id, era, alignment, kardashev, tech_style, home_address, territories_json, installations_json, lore, archetype_spec_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          region_id = excluded.region_id,
          pack_id = excluded.pack_id,
          parent_faction_id = excluded.parent_faction_id,
          era = excluded.era,
          alignment = excluded.alignment,
          kardashev = excluded.kardashev,
          tech_style = excluded.tech_style,
          home_address = excluded.home_address,
          territories_json = excluded.territories_json,
          installations_json = excluded.installations_json,
          lore = excluded.lore,
          archetype_spec_json = excluded.archetype_spec_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        civ.id,
        civ.name,
        civ.regionId || 'local-group',
        civ.packId || 'default',
        civ.parentFactionId ?? null,
        civ.era ?? null,
        civ.alignment ?? null,
        civ.kardashev,
        civ.techStyle,
        civ.homeAddress,
        JSON.stringify(civ.territories ?? []),
        JSON.stringify(civ.installations ?? []),
        civ.lore ?? null,
        civ.archetypeSpec ? JSON.stringify(civ.archetypeSpec) : null,
        createdAt,
        updatedAt,
      );
    return rowToCivilization(
      this.db.prepare('SELECT * FROM civilizations WHERE id = ?').get(civ.id),
    );
  }

  async deleteCivilization(id) {
    const res = this.db.prepare('DELETE FROM civilizations WHERE id = ?').run(id);
    return res.changes > 0;
  }

  async listArchetypes(filter = {}) {
    const clauses = [];
    const args = [];
    if (filter.packId) {
      clauses.push('pack_id = ?');
      args.push(filter.packId);
    }
    if (filter.scope) {
      clauses.push('scope = ?');
      args.push(filter.scope);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM archetypes ${where} ORDER BY name ASC`).all(...args);
    return rows.map(rowToArchetype);
  }

  async upsertArchetype(archetype) {
    const ts = nowIso();
    const createdAt = archetype.createdAt || ts;
    const updatedAt = archetype.updatedAt || ts;
    this.db
      .prepare(
        `INSERT INTO archetypes
          (id, name, pack_id, scope, kind, weight, spec_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          pack_id = excluded.pack_id,
          scope = excluded.scope,
          kind = excluded.kind,
          weight = excluded.weight,
          spec_json = excluded.spec_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        archetype.id,
        archetype.name,
        archetype.packId || 'default',
        archetype.scope || 'local',
        archetype.kind,
        archetype.weight ?? 1,
        JSON.stringify(archetype.spec ?? {}),
        createdAt,
        updatedAt,
      );
    return rowToArchetype(
      this.db.prepare('SELECT * FROM archetypes WHERE id = ?').get(archetype.id),
    );
  }

  async deleteArchetype(id) {
    const res = this.db.prepare('DELETE FROM archetypes WHERE id = ?').run(id);
    return res.changes > 0;
  }

  async listConnections(filter = {}) {
    const clauses = [];
    const args = [];
    if (filter.address) {
      clauses.push('(from_address = ? OR (to_address = ? AND bidirectional = 1))');
      args.push(filter.address, filter.address);
    }
    if (filter.packId) {
      clauses.push('pack_id = ?');
      args.push(filter.packId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM connections ${where} ORDER BY name ASC`).all(...args);
    return rows.map(rowToConnection);
  }

  async upsertConnection(conn) {
    const ts = nowIso();
    const createdAt = conn.createdAt || ts;
    const updatedAt = conn.updatedAt || ts;
    this.db
      .prepare(
        `INSERT INTO connections
          (id, name, pack_id, kind, from_address, to_address, bidirectional, travel_seconds, required_drive, visual_style, lore, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          pack_id = excluded.pack_id,
          kind = excluded.kind,
          from_address = excluded.from_address,
          to_address = excluded.to_address,
          bidirectional = excluded.bidirectional,
          travel_seconds = excluded.travel_seconds,
          required_drive = excluded.required_drive,
          visual_style = excluded.visual_style,
          lore = excluded.lore,
          updated_at = excluded.updated_at`,
      )
      .run(
        conn.id,
        conn.name,
        conn.packId || 'default',
        conn.kind,
        conn.fromAddress,
        conn.toAddress,
        conn.bidirectional ? 1 : 0,
        conn.travelSeconds ?? null,
        conn.requiredDrive ?? null,
        conn.visualStyle ?? null,
        conn.lore ?? null,
        createdAt,
        updatedAt,
      );
    return rowToConnection(
      this.db.prepare('SELECT * FROM connections WHERE id = ?').get(conn.id),
    );
  }

  async deleteConnection(id) {
    const res = this.db.prepare('DELETE FROM connections WHERE id = ?').run(id);
    return res.changes > 0;
  }

  async listNetworks() {
    const netRows = this.db.prepare('SELECT * FROM networks ORDER BY name ASC').all();
    const memberRows = this.db.prepare('SELECT * FROM network_members ORDER BY id ASC').all();
    const membersByNet = new Map();
    for (const m of memberRows.map(rowToNetworkMember)) {
      const list = membersByNet.get(m.networkId) ?? [];
      list.push(m);
      membersByNet.set(m.networkId, list);
    }
    return netRows.map((row) => {
      const network = rowToNetwork(row);
      return { network, members: membersByNet.get(network.id) ?? [] };
    });
  }

  async upsertNetwork(network, members) {
    const ts = nowIso();
    const createdAt = network.createdAt || ts;
    const updatedAt = network.updatedAt || ts;
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO networks (id, name, pack_id, kind, region_id, lore, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            pack_id = excluded.pack_id,
            kind = excluded.kind,
            region_id = excluded.region_id,
            lore = excluded.lore,
            updated_at = excluded.updated_at`,
        )
        .run(
          network.id,
          network.name,
          network.packId || 'default',
          network.kind,
          network.regionId ?? null,
          network.lore ?? null,
          createdAt,
          updatedAt,
        );

      if (Array.isArray(members)) {
        this.db.prepare('DELETE FROM network_members WHERE network_id = ?').run(network.id);
        const stmt = this.db.prepare(
          `INSERT INTO network_members
            (id, network_id, address, code, label, tier, metadata_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const m of members) {
          stmt.run(
            m.id,
            network.id,
            m.address,
            m.code ?? null,
            m.label ?? null,
            m.tier ?? null,
            JSON.stringify(m.metadata ?? {}),
            m.createdAt || ts,
            m.updatedAt || ts,
          );
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const netRow = this.db.prepare('SELECT * FROM networks WHERE id = ?').get(network.id);
    const mRows = this.db
      .prepare('SELECT * FROM network_members WHERE network_id = ? ORDER BY id ASC')
      .all(network.id);
    return {
      network: rowToNetwork(netRow),
      members: mRows.map(rowToNetworkMember),
    };
  }

  async deleteNetwork(id) {
    const res = this.db.prepare('DELETE FROM networks WHERE id = ?').run(id);
    return res.changes > 0;
  }

  async exportPack(packId) {
    const regions = this.db
      .prepare('SELECT * FROM regions WHERE pack_id = ? ORDER BY id ASC')
      .all(packId)
      .map(rowToRegion);
    const entities = this.db
      .prepare('SELECT * FROM entities WHERE pack_id = ? ORDER BY address ASC')
      .all(packId)
      .map(rowToEntity);
    const civilizations = this.db
      .prepare('SELECT * FROM civilizations WHERE pack_id = ? ORDER BY id ASC')
      .all(packId)
      .map(rowToCivilization);
    const archetypes = this.db
      .prepare('SELECT * FROM archetypes WHERE pack_id = ? ORDER BY id ASC')
      .all(packId)
      .map(rowToArchetype);
    const connections = this.db
      .prepare('SELECT * FROM connections WHERE pack_id = ? ORDER BY id ASC')
      .all(packId)
      .map(rowToConnection);
    const networks = this.db
      .prepare('SELECT * FROM networks WHERE pack_id = ? ORDER BY id ASC')
      .all(packId)
      .map(rowToNetwork);
    const netIds = networks.map((n) => n.id);
    let networkMembers = [];
    if (netIds.length > 0) {
      const ph = netIds.map(() => '?').join(',');
      networkMembers = this.db
        .prepare(`SELECT * FROM network_members WHERE network_id IN (${ph}) ORDER BY id ASC`)
        .all(...netIds)
        .map(rowToNetworkMember);
    }
    return {
      version: WORLD_SCHEMA_VERSION,
      packId,
      exportedAt: nowIso(),
      regions,
      entities,
      civilizations,
      archetypes,
      connections,
      networks,
      networkMembers,
    };
  }

  async importPack(pack) {
    let imported = 0;
    for (const r of pack.regions ?? []) {
      await this.upsertRegion(r);
      imported += 1;
    }
    for (const e of pack.entities ?? []) {
      await this.upsertEntity(e);
      imported += 1;
    }
    for (const c of pack.civilizations ?? []) {
      await this.upsertCivilization(c);
      imported += 1;
    }
    for (const a of pack.archetypes ?? []) {
      await this.upsertArchetype(a);
      imported += 1;
    }
    for (const conn of pack.connections ?? []) {
      await this.upsertConnection(conn);
      imported += 1;
    }
    const membersByNet = new Map();
    for (const m of pack.networkMembers ?? []) {
      const list = membersByNet.get(m.networkId) ?? [];
      list.push(m);
      membersByNet.set(m.networkId, list);
    }
    for (const n of pack.networks ?? []) {
      await this.upsertNetwork(n, membersByNet.get(n.id));
      imported += 1;
    }
    return { imported };
  }

  async exportSnapshotNdjson() {
    const lines = [
      JSON.stringify({
        type: 'meta',
        schemaVersion: WORLD_SCHEMA_VERSION,
        exportedAt: nowIso(),
      }),
    ];
    for (const r of await this.listRegions()) lines.push(JSON.stringify({ type: 'region', data: r }));
    for (const row of this.db.prepare('SELECT * FROM entities ORDER BY address ASC').all()) {
      lines.push(JSON.stringify({ type: 'entity', data: rowToEntity(row) }));
    }
    for (const c of await this.listCivilizations()) {
      lines.push(JSON.stringify({ type: 'civilization', data: c }));
    }
    for (const a of await this.listArchetypes()) {
      lines.push(JSON.stringify({ type: 'archetype', data: a }));
    }
    for (const conn of await this.listConnections()) {
      lines.push(JSON.stringify({ type: 'connection', data: conn }));
    }
    for (const { network, members } of await this.listNetworks()) {
      lines.push(JSON.stringify({ type: 'network', data: network }));
      for (const m of members) {
        lines.push(JSON.stringify({ type: 'networkMember', data: m }));
      }
    }
    return `${lines.join('\n')}\n`;
  }

  async importSnapshotNdjson(ndjson) {
    const rawLines = String(ndjson)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const networks = [];
    const membersByNet = new Map();
    let imported = 0;

    for (const line of rawLines) {
      const record = JSON.parse(line);
      if (!record || typeof record !== 'object') continue;
      if (record.type === 'region') {
        await this.upsertRegion(record.data);
        imported += 1;
      } else if (record.type === 'entity') {
        await this.upsertEntity(record.data);
        imported += 1;
      } else if (record.type === 'civilization') {
        await this.upsertCivilization(record.data);
        imported += 1;
      } else if (record.type === 'archetype') {
        await this.upsertArchetype(record.data);
        imported += 1;
      } else if (record.type === 'connection') {
        await this.upsertConnection(record.data);
        imported += 1;
      } else if (record.type === 'network') {
        networks.push(record.data);
      } else if (record.type === 'networkMember') {
        const list = membersByNet.get(record.data.networkId) ?? [];
        list.push(record.data);
        membersByNet.set(record.data.networkId, list);
      }
    }
    for (const net of networks) {
      await this.upsertNetwork(net, membersByNet.get(net.id) ?? []);
      imported += 1;
    }
    return { imported };
  }

  async deleteCatalogStarsByPack(packId) {
    const res = this.db.prepare('DELETE FROM catalog_stars WHERE pack_id = ?').run(packId);
    return { deleted: Number(res.changes ?? 0) };
  }

  async upsertCatalogStarsBatch(stars, options = {}) {
    const list = Array.isArray(stars) ? stars : [];
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO catalog_stars (
        address, galaxy_address, region_id, pack_id, source, source_id,
        sector, node_index, name, spectral_class,
        x_m, y_m, z_m, r, g, b, brightness, size,
        abs_mag, app_mag, dist_ly, ra_deg, dec_deg, l_deg, b_deg, temp_k,
        cell_x, cell_y, cell_z, is_landmark, meta_json, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(address) DO UPDATE SET
        galaxy_address = excluded.galaxy_address,
        region_id = excluded.region_id,
        pack_id = excluded.pack_id,
        source = excluded.source,
        source_id = excluded.source_id,
        sector = excluded.sector,
        node_index = excluded.node_index,
        name = excluded.name,
        spectral_class = excluded.spectral_class,
        x_m = excluded.x_m,
        y_m = excluded.y_m,
        z_m = excluded.z_m,
        r = excluded.r,
        g = excluded.g,
        b = excluded.b,
        brightness = excluded.brightness,
        size = excluded.size,
        abs_mag = excluded.abs_mag,
        app_mag = excluded.app_mag,
        dist_ly = excluded.dist_ly,
        ra_deg = excluded.ra_deg,
        dec_deg = excluded.dec_deg,
        l_deg = excluded.l_deg,
        b_deg = excluded.b_deg,
        temp_k = excluded.temp_k,
        cell_x = excluded.cell_x,
        cell_y = excluded.cell_y,
        cell_z = excluded.cell_z,
        is_landmark = excluded.is_landmark,
        meta_json = excluded.meta_json,
        updated_at = excluded.updated_at`,
    );

    let inTx = false;
    try {
      this.db.exec('BEGIN;');
      inTx = true;
      if (options.replacePackId) {
        this.db.prepare('DELETE FROM catalog_stars WHERE pack_id = ?').run(options.replacePackId);
      }
      for (const s of list) {
        const xm = s.offsetM?.x ?? s.xM ?? 0;
        const ym = s.offsetM?.y ?? s.yM ?? 0;
        const zm = s.offsetM?.z ?? s.zM ?? 0;
        const col = Array.isArray(s.color) ? s.color : [s.r ?? 1, s.g ?? 1, s.b ?? 1];
        const cellX = s.cell?.x ?? s.cellX ?? 0;
        const cellY = s.cell?.y ?? s.cellY ?? 0;
        const cellZ = s.cell?.z ?? s.cellZ ?? 0;
        stmt.run(
          s.address,
          s.galaxyAddress,
          s.regionId ?? 'local-group',
          s.packId ?? 'gaia-dr3',
          s.source ?? 'gaia-dr3',
          String(s.sourceId ?? s.id ?? s.address),
          s.sector | 0,
          s.nodeIndex | 0,
          s.name ?? null,
          s.spectralClass ?? 'G',
          xm,
          ym,
          zm,
          col[0] ?? 1,
          col[1] ?? 1,
          col[2] ?? 1,
          s.brightness ?? 0.5,
          s.size ?? 1.0,
          s.absMag ?? null,
          s.appMag ?? null,
          s.distLy ?? null,
          s.raDeg ?? null,
          s.decDeg ?? null,
          s.lDeg ?? null,
          s.bDeg ?? null,
          s.tempK ?? null,
          cellX | 0,
          cellY | 0,
          cellZ | 0,
          s.isLandmark ? 1 : 0,
          JSON.stringify(s.meta ?? {}),
          s.createdAt || ts,
          s.updatedAt || ts,
        );
      }
      this.db.exec('COMMIT;');
      inTx = false;
      return { upserted: list.length };
    } catch (err) {
      if (inTx) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore rollback secondary failure
        }
      }
      throw err;
    }
  }

  async queryCatalogStarsBinary(galaxyAddress, options = {}) {
    const rawLimit = Number(options.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500_000, Math.floor(rawLimit)) : 120_000;
    const minBrightness =
      typeof options.minBrightness === 'number' && Number.isFinite(options.minBrightness)
        ? options.minBrightness
        : null;
    const rows =
      minBrightness !== null
        ? this.db
            .prepare(
              `SELECT x_m, y_m, z_m, sector, node_index, brightness, size, r, g, b, is_landmark, spectral_class
               FROM catalog_stars
               WHERE galaxy_address = ? AND (is_landmark = 1 OR brightness >= ?)
               ORDER BY is_landmark DESC, brightness DESC
               LIMIT ?`,
            )
            .all(galaxyAddress, minBrightness, limit)
        : this.db
            .prepare(
              `SELECT x_m, y_m, z_m, sector, node_index, brightness, size, r, g, b, is_landmark, spectral_class
               FROM catalog_stars
               WHERE galaxy_address = ?
               ORDER BY is_landmark DESC, brightness DESC
               LIMIT ?`,
            )
            .all(galaxyAddress, limit);
    return encodeCatalogStarsBinary(rows);
  }

  async getCatalogStarByAddress(address) {
    const row = this.db.prepare('SELECT * FROM catalog_stars WHERE address = ?').get(address);
    return row ? rowToCatalogStar(row) : null;
  }

  async searchCatalogStars(query, options = {}) {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const like = `%${q}%`;
    const rawLimit = Number(options.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 25;
    const galaxy = options.galaxyAddress ? String(options.galaxyAddress) : null;
    const rows = galaxy
      ? this.db
          .prepare(
            `SELECT * FROM catalog_stars
             WHERE galaxy_address = ? AND (name LIKE ? OR source_id LIKE ? OR address LIKE ?)
             ORDER BY is_landmark DESC, brightness DESC
             LIMIT ?`,
          )
          .all(galaxy, like, like, like, limit)
      : this.db
          .prepare(
            `SELECT * FROM catalog_stars
             WHERE (name LIKE ? OR source_id LIKE ? OR address LIKE ?)
             ORDER BY is_landmark DESC, brightness DESC
             LIMIT ?`,
          )
          .all(like, like, like, limit);
    return rows.map(rowToCatalogStar);
  }

  async searchWorld(query, options = {}) {
    const q = String(query ?? '').trim();
    const qLower = q.toLowerCase();
    const rawLimit = Number(options.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 24;
    const regionId = options.regionId ? String(options.regionId).trim() : '';
    const kindFilter = options.kind ? String(options.kind).trim() : '';
    const like = q ? `%${escapeSqlLike(q)}%` : '';
    const altLike = q ? buildAltCatalogLike(q) : null;

    const regionsList = await this.listRegions();
    const regionNameById = new Map(regionsList.map((r) => [r.id, r.name]));

    const rawCandidates = [];

    // 1. CosmicRegions (real-world Local Group + future Star Trek / Stargate / custom regions)
    if (!kindFilter || kindFilter === 'all' || kindFilter === 'region') {
      for (const r of regionsList) {
        if (regionId && r.id !== regionId) continue;
        const hay = `${r.name} ${r.id} ${r.lore ?? ''} ${(r.tags ?? []).join(' ')} ${r.entryAddress}`.toLowerCase();
        if (qLower && !hay.includes(qLower)) continue;
        rawCandidates.push({
          score: scoreWorldMatch(r.name, qLower, { isCurated: true, baseBoost: 150 }),
          item: {
            id: r.id,
            address: r.entryAddress,
            name: r.name,
            subtitle: r.lore || 'Cosmic Region',
            category: 'region',
            kind: 'region',
            regionId: r.id,
            regionName: r.name,
            packId: r.packId,
            isLandmark: true,
          },
        });
      }
    }

    // 2. Entities (galaxies, nebulae, SNRs, black holes, clusters, multi-planet systems)
    const wantEntities =
      !kindFilter || (kindFilter !== 'region' && kindFilter !== 'civilization');
    if (wantEntities) {
      const clauses = [];
      const args = [];
      if (regionId) {
        clauses.push('region_id = ?');
        args.push(regionId);
      }
      if (kindFilter && kindFilter !== 'all') {
        if (kindFilter === 'exotic') {
          clauses.push("kind IN ('black-hole', 'supernova', 'megastructure')");
        } else if (kindFilter === 'nebula') {
          clauses.push("kind IN ('nebula', 'supernova')");
        } else {
          clauses.push('kind = ?');
          args.push(kindFilter);
        }
      }
      if (q) {
        if (altLike) {
          clauses.push(
            "(name LIKE ? ESCAPE '!' OR COALESCE(subtitle, '') LIKE ? ESCAPE '!' OR id LIKE ? ESCAPE '!' OR address LIKE ? ESCAPE '!' OR meta_json LIKE ? ESCAPE '!' OR name LIKE ? ESCAPE '!' OR meta_json LIKE ? ESCAPE '!')",
          );
          args.push(like, like, like, like, like, altLike, altLike);
        } else {
          clauses.push(
            "(name LIKE ? ESCAPE '!' OR COALESCE(subtitle, '') LIKE ? ESCAPE '!' OR id LIKE ? ESCAPE '!' OR address LIKE ? ESCAPE '!' OR meta_json LIKE ? ESCAPE '!')",
          );
          args.push(like, like, like, like, like);
        }
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const entityRows = this.db
        .prepare(
          `SELECT id, address, scope, galaxy_address, region_id, pack_id, kind, name, subtitle, meta_json
           FROM entities
           ${whereSql}
           ORDER BY CASE WHEN pack_id = 'cairn-real-world' THEN 0 ELSE 1 END, name ASC
           LIMIT ?`,
        )
        .all(...args, Math.max(limit * 3, 60));

      for (const row of entityRows) {
        const meta = safeJsonParse(row.meta_json, {});
        const distLabel = formatEntityDistanceLabel(meta);
        const rName = regionNameById.get(row.region_id) ?? row.region_id;
        rawCandidates.push({
          score: scoreWorldMatch(row.name, qLower, {
            isCurated: row.pack_id === 'cairn-real-world',
            baseBoost: row.kind === 'galaxy' || row.kind === 'nebula' ? 15 : 5,
          }),
          item: {
            id: row.id,
            address: row.address,
            name: row.name,
            subtitle: row.subtitle || `${row.kind}${distLabel ? ` · ${distLabel}` : ''}`,
            category: 'entity',
            kind: row.kind,
            regionId: row.region_id,
            regionName: rName,
            ...(row.galaxy_address ? { galaxyAddress: row.galaxy_address } : {}),
            packId: row.pack_id,
            ...(distLabel ? { distanceLabel: distLabel } : {}),
            isLandmark: row.pack_id === 'cairn-real-world',
          },
        });
      }
    }

    // 3. Catalog Stars (108k+ HYG, Gaia DR3, and seed stars)
    if (!kindFilter || kindFilter === 'all' || kindFilter === 'star-system') {
      const clauses = [];
      const args = [];
      if (regionId) {
        clauses.push('region_id = ?');
        args.push(regionId);
      }
      if (q) {
        const checkMeta = /^(hip|hd|hr|gj|gl|gaia|alp|bet|gam|del|eps)/i.test(q);
        if (checkMeta) {
          clauses.push(
            "(name LIKE ? ESCAPE '!' OR source_id LIKE ? ESCAPE '!' OR address LIKE ? ESCAPE '!' OR meta_json LIKE ? ESCAPE '!')",
          );
          args.push(like, like, like, like);
        } else {
          clauses.push("(name LIKE ? ESCAPE '!' OR source_id LIKE ? ESCAPE '!' OR address LIKE ? ESCAPE '!')");
          args.push(like, like, like);
        }
      } else {
        clauses.push('is_landmark = 1');
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const starRows = this.db
        .prepare(
          `SELECT address, galaxy_address, region_id, pack_id, source, source_id, name, spectral_class, dist_ly, is_landmark
           FROM catalog_stars
           ${whereSql}
           ORDER BY is_landmark DESC, brightness DESC
           LIMIT ?`,
        )
        .all(...args, Math.max(limit * 3, 60));

      for (const row of starRows) {
        const displayName = row.name || `${row.source.toUpperCase()} ${row.source_id}`;
        const distLabel =
          typeof row.dist_ly === 'number' && Number.isFinite(row.dist_ly)
            ? `${row.dist_ly >= 100 ? Math.round(row.dist_ly).toLocaleString('en-US') : row.dist_ly.toFixed(1)} ly`
            : undefined;
        const rName = regionNameById.get(row.region_id) ?? row.region_id;
        rawCandidates.push({
          score: scoreWorldMatch(displayName, qLower, {
            isCurated: row.pack_id === 'cairn-real-world',
            isLandmark: Boolean(row.is_landmark),
          }),
          item: {
            id: row.source_id,
            address: row.address,
            name: displayName,
            subtitle: `${row.spectral_class}-class star${distLabel ? ` · ${distLabel}` : ''} · ${row.pack_id}`,
            category: 'star',
            kind: 'star-system',
            regionId: row.region_id,
            regionName: rName,
            galaxyAddress: row.galaxy_address,
            packId: row.pack_id,
            ...(distLabel ? { distanceLabel: distLabel } : {}),
            isLandmark: Boolean(row.is_landmark),
          },
        });
      }
    }

    // 4. Civilizations (future multi-canon polities & homeworlds)
    if (!kindFilter || kindFilter === 'all' || kindFilter === 'civilization') {
      const clauses = [];
      const args = [];
      if (regionId) {
        clauses.push('region_id = ?');
        args.push(regionId);
      }
      if (q) {
        clauses.push("(name LIKE ? ESCAPE '!' OR COALESCE(lore, '') LIKE ? ESCAPE '!' OR home_address LIKE ? ESCAPE '!')");
        args.push(like, like, like);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const civRows = this.db
        .prepare(
          `SELECT id, name, region_id, pack_id, era, home_address, lore
           FROM civilizations
           ${whereSql}
           ORDER BY name ASC
           LIMIT ?`,
        )
        .all(...args, limit);
      for (const row of civRows) {
        const rName = regionNameById.get(row.region_id) ?? row.region_id;
        rawCandidates.push({
          score: scoreWorldMatch(row.name, qLower, { isCurated: true, baseBoost: 110 }),
          item: {
            id: row.id,
            address: row.home_address,
            name: row.name,
            subtitle: row.lore || (row.era ? `Civilization · ${row.era}` : 'Civilization'),
            category: 'civilization',
            kind: 'civilization',
            regionId: row.region_id,
            regionName: rName,
            packId: row.pack_id,
            isLandmark: true,
          },
        });
      }
    }

    rawCandidates.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
    const seenAddresses = new Set();
    const results = [];
    for (const entry of rawCandidates) {
      if (seenAddresses.has(entry.item.address)) continue;
      seenAddresses.add(entry.item.address);
      results.push(entry.item);
      if (results.length >= limit) break;
    }
    return results;
  }

  async upsertEntitiesBatch(entities, options = {}) {
    const list = Array.isArray(entities) ? entities : [];
    let inTx = false;
    try {
      this.db.exec('BEGIN;');
      inTx = true;
      if (options.replacePackId) {
        this.db.prepare('DELETE FROM entities WHERE pack_id = ?').run(options.replacePackId);
      }
      for (const e of list) {
        await this.upsertEntity(e);
      }
      this.db.exec('COMMIT;');
      inTx = false;
      return { upserted: list.length };
    } catch (err) {
      if (inTx) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore rollback secondary failure
        }
      }
      throw err;
    }
  }

  close() {
    this.db.close();
  }
}
