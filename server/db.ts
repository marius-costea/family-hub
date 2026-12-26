// Storage: node:sqlite (built into the supported Node.js 26 runtime; no native modules to compile on aarch64).
// COMPLIANCE (GDPR / data minimization): migration 1 stores only app settings and a PIN hash - no
// personal data. Tables that will hold personal data (members, notes, events) arrive in
// later migrations and must carry the same kind of comment.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { OLD_GRID_FACTOR, scaleLayout } from './layout.ts';

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

interface Migration {
  id: number;
  name: string;
  sql: string;
  /** A data step that SQL cannot express (runs after `sql`, in the same transaction). */
  run?: (db: Db) => void;
}

// Expand-only: never edit an applied migration, always append a new one.
/** Migration 12's data step: today's Home content into device widgets. Also run after restoring an older backup. */
export const GROUPS_FROM_LEGACY_SQL = `
          INSERT INTO device_groups (id, name, style, created_at)
            SELECT 1, NULL, CASE WHEN EXISTS (SELECT 1 FROM floorplans) THEN 'icons' ELSE 'tiles' END, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE EXISTS (SELECT 1 FROM ha_bindings WHERE page = 'main' AND (EXISTS (SELECT 1 FROM floorplans) OR (entity_id NOT LIKE 'scene.%' AND entity_id NOT LIKE 'climate.%')));
          UPDATE ha_bindings SET page = 'g1' WHERE page = 'main' AND (EXISTS (SELECT 1 FROM floorplans) OR (entity_id NOT LIKE 'scene.%' AND entity_id NOT LIKE 'climate.%'));
          INSERT INTO device_groups (id, name, style, created_at)
            SELECT 2, NULL, 'tiles', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE EXISTS (SELECT 1 FROM ha_bindings WHERE page = 'main' AND entity_id LIKE 'scene.%');
          UPDATE ha_bindings SET page = 'g2' WHERE page = 'main' AND entity_id LIKE 'scene.%';
          INSERT INTO device_groups (id, name, style, created_at)
            SELECT 3, NULL, 'tiles', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE EXISTS (SELECT 1 FROM ha_bindings WHERE page = 'main' AND entity_id LIKE 'climate.%');
          UPDATE ha_bindings SET page = 'g3' WHERE page = 'main' AND entity_id LIKE 'climate.%';
          INSERT INTO device_groups (id, name, style, created_at)
            SELECT 4, NULL, 'tiles', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE EXISTS (SELECT 1 FROM stat_tiles);
          INSERT INTO ha_bindings (page, entity_id, label, sort_order, created_at, show_name, display)
            SELECT 'g4', entity_id, label, sort_order, created_at, show_name, 'chart' FROM stat_tiles;`;

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'settings',
    sql: `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;`,
  },
  {
    // COMPLIANCE: stores only Home Assistant entity ids and an optional display label
    // (device/room names). No personal data - do not put people's names in labels.
    // "page" lets a later dashboard (e.g. home maintenance) reuse the same table.
    id: 2,
    name: 'ha_bindings',
    sql: `CREATE TABLE ha_bindings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            page TEXT NOT NULL DEFAULT 'main',
            entity_id TEXT NOT NULL,
            label TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            UNIQUE (page, entity_id)
          ) STRICT;`,
  },
  {
    // Family, chores, points, rewards.
    // COMPLIANCE (GDPR, data minimization): `members` is the only table with personal data:
    // a first name or nickname, an emoji avatar, a colour key and, for children, an age (3-18) used
    // only to pick a simpler UI. No surname, birth date, photo, e-mail, phone or address. Deleting a
    // member removes the row and their chore history (ON DELETE CASCADE); ledger rows keep only the
    // numeric id, which then points at nothing (audit trail without personal data).
    // The ledger is append-only (triggers): corrections are new 'adjust' rows, never edits.
    id: 3,
    name: 'family_chores_points',
    sql: `CREATE TABLE members (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('parent', 'child')),
            age INTEGER CHECK (age IS NULL OR age BETWEEN 3 AND 18),
            color TEXT NOT NULL,
            avatar TEXT NOT NULL,
            ui_mode TEXT NOT NULL DEFAULT 'auto' CHECK (ui_mode IN ('auto', 'simple', 'standard')),
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            CHECK ((role = 'child' AND age IS NOT NULL) OR (role = 'parent' AND age IS NULL))
          ) STRICT;
          CREATE TABLE chores (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            icon TEXT NOT NULL,
            points INTEGER NOT NULL CHECK (points IN (1, 2, 3, 5)),
            part_of_day TEXT NOT NULL CHECK (part_of_day IN ('morning', 'afternoon', 'evening', 'anytime')),
            weekdays INTEGER NOT NULL DEFAULT 127 CHECK (weekdays BETWEEN 1 AND 127),
            assign_mode TEXT NOT NULL CHECK (assign_mode IN ('single', 'any_of', 'each_of', 'rotation')),
            rotation_period TEXT CHECK (rotation_period IS NULL OR rotation_period IN ('daily', 'weekly')),
            requires_approval INTEGER NOT NULL DEFAULT 0 CHECK (requires_approval IN (0, 1)),
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
            sort_order INTEGER NOT NULL DEFAULT 0,
            start_day TEXT NOT NULL,
            created_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE chore_assignees (
            chore_id INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
            member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            PRIMARY KEY (chore_id, member_id)
          ) STRICT;
          CREATE TABLE chore_completions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chore_id INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
            member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
            day TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending_approval', 'approved')),
            points INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            approved_at TEXT,
            UNIQUE (chore_id, member_id, day)
          ) STRICT;
          CREATE INDEX chore_completions_day ON chore_completions (day);
          CREATE TABLE point_ledger (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            member_id INTEGER NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('earn', 'bonus', 'redeem', 'adjust')),
            amount INTEGER NOT NULL CHECK (amount <> 0),
            ref_type TEXT NOT NULL,
            ref_id TEXT NOT NULL,
            created_at TEXT NOT NULL
          ) STRICT;
          CREATE INDEX point_ledger_member ON point_ledger (member_id);
          CREATE INDEX point_ledger_ref ON point_ledger (ref_type, ref_id);
          CREATE TRIGGER point_ledger_no_update BEFORE UPDATE ON point_ledger
            BEGIN SELECT RAISE(ABORT, 'point_ledger is append-only'); END;
          CREATE TRIGGER point_ledger_no_delete BEFORE DELETE ON point_ledger
            BEGIN SELECT RAISE(ABORT, 'point_ledger is append-only'); END;
          CREATE TABLE rewards (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            icon TEXT NOT NULL,
            cost INTEGER NOT NULL CHECK (cost BETWEEN 1 AND 10000),
            recurring INTEGER NOT NULL DEFAULT 0 CHECK (recurring IN (0, 1)),
            action TEXT NOT NULL DEFAULT 'celebrate' CHECK (action IN ('celebrate', 'scene')),
            scene_entity TEXT,
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
            reached_at TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            CHECK ((action = 'scene') = (scene_entity IS NOT NULL))
          ) STRICT;`,
  },
  {
    // Notes / shopping list, countdowns, which HA calendars are shown and for whom.
    // COMPLIANCE: notes are free text written by the family. The UI asks not to store personal
    // data in them; ticked shopping items are purged after 7 days (data minimization). Countdown
    // titles are short labels. calendar_links stores only HA entity ids and an optional member id.
    // Calendar events themselves are NOT stored here: they stay in Home Assistant's Local Calendar.
    id: 4,
    name: 'notes_countdowns_calendars',
    sql: `CREATE TABLE notes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL CHECK (kind IN ('note', 'shopping')),
            text TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
            done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            done_at TEXT
          ) STRICT;
          CREATE TABLE countdowns (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            icon TEXT NOT NULL,
            date TEXT NOT NULL,
            member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE calendar_links (
            entity_id TEXT PRIMARY KEY,
            member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
            sort_order INTEGER NOT NULL DEFAULT 0
          ) STRICT;`,
  },
  {
    // stat_tiles: which sensors the wall shows with a mini chart (no personal data).
    // alert_rules: parent-written conditions + message. COMPLIANCE: the message is free text typed by
    // a parent (short, may mention a first name); nothing about who triggered an alert is stored.
    id: 5,
    name: 'stat_tiles_alert_rules',
    sql: `CREATE TABLE stat_tiles (
            id INTEGER PRIMARY KEY,
            entity_id TEXT NOT NULL UNIQUE,
            label TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE alert_rules (
            id INTEGER PRIMARY KEY,
            entity_id TEXT NOT NULL,
            condition TEXT NOT NULL CHECK (condition IN ('state', 'above', 'below', 'attribute')),
            attribute TEXT,
            value TEXT NOT NULL,
            for_minutes INTEGER NOT NULL DEFAULT 0 CHECK (for_minutes BETWEEN 0 AND 1440),
            message TEXT NOT NULL,
            severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
            auto_dismiss INTEGER NOT NULL DEFAULT 1,
            show_on_frame INTEGER NOT NULL DEFAULT 0,
            active INTEGER NOT NULL DEFAULT 1,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
          ) STRICT;`,
  },
  {
    // Countdowns to a time of day, shown in days or down to hours / minutes / seconds.
    // No personal data added: a wall time and a display unit.
    id: 6,
    name: 'countdown_time_unit',
    sql: `ALTER TABLE countdowns ADD COLUMN time TEXT;
          ALTER TABLE countdowns ADD COLUMN unit TEXT NOT NULL DEFAULT 'days' CHECK (unit IN ('days', 'hours', 'minutes', 'seconds'));`,
  },
  {
    // Floor plans on the Home page + an optional icon per device in the row.
    // COMPLIANCE: a floor plan shows the layout of the family's home (sensitive, not personal data as such):
    // the image file lives in DATA_DIR/plans (part of HA backups), only its file name is stored here, and
    // it is deleted with the plan. Items store entity ids and positions only.
    id: 7,
    name: 'floorplans',
    sql: `ALTER TABLE ha_bindings ADD COLUMN icon TEXT;
          CREATE TABLE floorplans (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            image TEXT NOT NULL,
            mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE floorplan_items (
            id INTEGER PRIMARY KEY,
            plan_id INTEGER NOT NULL REFERENCES floorplans(id) ON DELETE CASCADE,
            entity_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('icon', 'label')),
            icon TEXT,
            attribute TEXT,
            x REAL NOT NULL CHECK (x >= 0 AND x <= 100),
            y REAL NOT NULL CHECK (y >= 0 AND y <= 100),
            rotate INTEGER NOT NULL DEFAULT 0 CHECK (rotate IN (-90, 0, 90, 180)),
            tap TEXT NOT NULL CHECK (tap IN ('toggle', 'more', 'none')),
            style TEXT NOT NULL DEFAULT 'plain' CHECK (style IN ('plain', 'chip')),
            sort_order INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          CREATE INDEX floorplan_items_plan ON floorplan_items(plan_id);`,
  },
  {
    // Notes page backed by HA To-do lists: the texts live in HA.
    // COMPLIANCE: only which note (HA item uid) is pinned on the photo frame; no text. The old local
    // `notes` table stays (expand-only migrations) but is no longer read or written.
    id: 8,
    name: 'todo_pins',
    sql: `CREATE TABLE todo_pins (uid TEXT PRIMARY KEY, created_at TEXT NOT NULL) STRICT;`,
  },
  {
    // Post-it look: colour, fold and size per note, chosen in edit mode.
    // COMPLIANCE: only the HA item uid and display choices; no text. Pruned when the item leaves HA.
    // NULL colour / fold = automatic (derived from the uid in the browser); no row = all automatic, 1x1.
    id: 9,
    name: 'todo_looks',
    sql: `CREATE TABLE todo_looks (
            uid TEXT PRIMARY KEY,
            color INTEGER CHECK (color IS NULL OR color BETWEEN 1 AND 6),
            fold INTEGER CHECK (fold IS NULL OR fold IN (0, 1)),
            w INTEGER NOT NULL DEFAULT 1 CHECK (w BETWEEN 1 AND 3),
            h INTEGER NOT NULL DEFAULT 1 CHECK (h BETWEEN 1 AND 3)
          ) STRICT;`,
  },
  {
    // Post-its as small as their text allows: the size is counted in fine grid steps
    // (2-24 each way, NULL = the default size) instead of 1-3 big cells. Expand-only: `todo_looks` (9) stays unused;
    // its rows are copied over (one old cell = 6 steps).
    // COMPLIANCE: only the HA item uid and display choices; no text. Pruned when the item leaves HA.
    id: 10,
    name: 'todo_note_looks',
    sql: `CREATE TABLE todo_note_looks (
            uid TEXT PRIMARY KEY,
            color INTEGER CHECK (color IS NULL OR color BETWEEN 1 AND 6),
            fold INTEGER CHECK (fold IS NULL OR fold IN (0, 1)),
            w INTEGER CHECK (w IS NULL OR w BETWEEN 2 AND 24),
            h INTEGER CHECK (h IS NULL OR h BETWEEN 2 AND 24)
          ) STRICT;
          INSERT INTO todo_note_looks (uid, color, fold, w, h)
            SELECT uid, color, fold, CASE WHEN w = 1 AND h = 1 THEN NULL ELSE w * 6 END, CASE WHEN w = 1 AND h = 1 THEN NULL ELSE h * 6 END FROM todo_looks;`,
  },
  {
    // Per device / sensor chart: show its name on the wall or not. Display choice only; 1 = shown (the default).
    id: 11,
    name: 'show_name',
    sql: `ALTER TABLE ha_bindings ADD COLUMN show_name INTEGER NOT NULL DEFAULT 1 CHECK (show_name IN (0, 1));
          ALTER TABLE stat_tiles ADD COLUMN show_name INTEGER NOT NULL DEFAULT 1 CHECK (show_name IN (0, 1));`,
  },
  {
    // Device widgets: any number of mixed widgets (lights, switches, TV, scenes,
    // thermostats, sensors as a value or a chart). A widget = a `device_groups` row; its items are `ha_bindings` rows with
    // page = 'g<id>'. Today's Home blocks become widgets with the same content and fixed ids (the browser maps the old
    // layout ids home.devices / home.scenes / home.climates / home.stats to group:1..4): with floor plans everything was
    // one icon row (group 1, icons); without, devices (1), scenes (2), thermostats (3); sensor charts (stat_tiles, now
    // unused) become chart items of group 4.
    // COMPLIANCE: a widget name is a short title typed by the family (e.g. a room); no personal data expected.
    id: 12,
    name: 'device_groups',
    sql: `CREATE TABLE device_groups (
            id INTEGER PRIMARY KEY,
            name TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 40),
            style TEXT NOT NULL DEFAULT 'tiles' CHECK (style IN ('tiles', 'icons')),
            created_at TEXT NOT NULL
          ) STRICT;
          ALTER TABLE ha_bindings ADD COLUMN display TEXT CHECK (display IS NULL OR display = 'chart');
          ${GROUPS_FROM_LEGACY_SQL}`,
  },
  {
    // A chart's default period (15 min ... 30 days; NULL = 24 h); up to three thermostat
    // presets (JSON array of temperatures, NULL = none); rooms drawn on a floor plan (rectangle in % of the image, an
    // optional temperature and humidity sensor shown inside; "all off" works on the plan's lights inside the rectangle).
    // COMPLIANCE: a room name is a short label typed by the family (e.g. "Kitchen"); no personal data expected.
    id: 13,
    name: 'chart_period_presets_rooms',
    sql: `ALTER TABLE ha_bindings ADD COLUMN period TEXT CHECK (period IS NULL OR period IN ('15m', '30m', '1h', '8h', '12h', '24h', '7d', '30d'));
          ALTER TABLE ha_bindings ADD COLUMN presets TEXT;
          CREATE TABLE floorplan_rooms (
            id INTEGER PRIMARY KEY,
            plan_id INTEGER NOT NULL REFERENCES floorplans(id) ON DELETE CASCADE,
            name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 24),
            x REAL NOT NULL CHECK (x >= 0 AND x <= 100),
            y REAL NOT NULL CHECK (y >= 0 AND y <= 100),
            w REAL NOT NULL CHECK (w >= 2 AND w <= 100),
            h REAL NOT NULL CHECK (h >= 2 AND h <= 100),
            temp_entity TEXT,
            hum_entity TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          CREATE INDEX floorplan_rooms_plan ON floorplan_rooms(plan_id);`,
  },
  {
    // A camera item's companions on the same HA device (privacy switch, night-vision select) and the
    // binary sensor that brings it over the screen. JSON {privacy?, night?, trigger?} of entity ids only.
    id: 14,
    name: 'binding_links',
    sql: `ALTER TABLE ha_bindings ADD COLUMN links TEXT;`,
  },
  {
    // House mode and "who is home" were removed. COMPLIANCE: the stored person -> member links are
    // personal data with no use any more, so they are deleted rather than left behind.
    id: 15,
    name: 'drop_presence_settings',
    sql: `DELETE FROM settings WHERE key IN ('presence', 'house_mode');`,
  },
  {
    // Appliances and low batteries were removed: their settings and the "appliance finished today" flag.
    id: 16,
    name: 'drop_appliance_battery_settings',
    sql: `DELETE FROM settings WHERE key IN ('appliances', 'batteries', 'internal:appliance_fired');`,
  },
  {
    // Post-its placed freely in their block: top-left step, NULL = automatic (first free
    // spot). COMPLIANCE: display choice by uid only, no text.
    id: 17,
    name: 'todo_note_place',
    sql: `ALTER TABLE todo_note_looks ADD COLUMN x INTEGER CHECK (x IS NULL OR x BETWEEN 0 AND 99);
          ALTER TABLE todo_note_looks ADD COLUMN y INTEGER CHECK (y IS NULL OR y BETWEEN 0 AND 999);`,
  },
  {
    // Finer grid: 24 x 15 -> 48 x 30 cells; the stored layout keeps its look (every rect doubled).
    id: 18,
    name: 'layout_grid_48x30',
    sql: `SELECT 1;`,
    run: (db) => {
      const row = db.prepare(`SELECT value FROM settings WHERE key = 'layout'`).get() as { value: string } | undefined;
      if (!row) return;
      const v = JSON.parse(row.value) as unknown;
      if (v === null) return;
      db.prepare(`UPDATE settings SET value = ? WHERE key = 'layout'`).run(JSON.stringify(scaleLayout(v, OLD_GRID_FACTOR)));
    },
  },
  {
    // Advent calendar. COMPLIANCE: door texts are family-typed free text (may hold names),
    // kept locally and in backups; openings keep the numeric member id (0 = shared calendar) and the time only.
    id: 19,
    name: 'advent',
    sql: `CREATE TABLE advent_doors (
            day INTEGER PRIMARY KEY CHECK (day BETWEEN 1 AND 31),
            text TEXT CHECK (text IS NULL OR length(text) BETWEEN 1 AND 200),
            icon TEXT CHECK (icon IS NULL OR length(icon) BETWEEN 1 AND 16)
          ) STRICT;
          CREATE TABLE advent_opened (
            year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 9999),
            day INTEGER NOT NULL CHECK (day BETWEEN 1 AND 31),
            member_id INTEGER NOT NULL CHECK (member_id >= 0),
            opened_at TEXT NOT NULL,
            PRIMARY KEY (year, day, member_id)
          ) STRICT;`,
  },
  {
    // Device widgets fill their block: an item's size in the widget's grid (NULL = automatic).
    id: 20,
    name: 'binding_size',
    sql: `ALTER TABLE ha_bindings ADD COLUMN size TEXT CHECK (size IS NULL OR size IN ('s', 'w', 'l'));`,
  },
  {
    // Paired screens (screens.ts). COMPLIANCE: device label, LAN address and dates only; the token
    // itself is never stored, only its hash.
    id: 21,
    name: 'screens',
    sql: `CREATE TABLE screens (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      address TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    ) STRICT;`,
  },
  {
    // MCP credentials are independent of admin PINs, screen pairing and Home Assistant tokens.
    // COMPLIANCE: only a SHA-256 hash of a high-entropy bearer token is stored; never include this
    // table in backups. Restore explicitly revokes every credential.
    id: 22,
    name: 'mcp_credentials',
    sql: `CREATE TABLE mcp_credentials (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 48),
      token_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      last_used_at TEXT
    ) STRICT;
    CREATE INDEX mcp_credentials_active ON mcp_credentials (revoked_at, expires_at);`,
  },
  {
    // Minimal operational audit only: never store household content, entity IDs, or tool arguments.
    id: 23,
    name: 'mcp_audit',
    sql: `CREATE TABLE mcp_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      credential_id TEXT NOT NULL,
      tool_name TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 64),
      scope TEXT NOT NULL CHECK (scope IN ('agenda:read', 'agenda:write', 'lists:read', 'lists:write', 'dashboard:read', 'dashboard:write', 'home:read', 'devices:read', 'devices:control')),
      occurred_at TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('success', 'error'))
    ) STRICT;
    CREATE INDEX mcp_audit_occurred ON mcp_audit (occurred_at);`,
  },
  {
    // Per-binding MCP device control approvals. The family administrator must opt in per binding.
    id: 24,
    name: 'mcp_device_bindings',
    sql: `CREATE TABLE mcp_device_bindings (
      binding_id INTEGER PRIMARY KEY REFERENCES ha_bindings(id) ON DELETE CASCADE,
      approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)),
      climate_baseline REAL,
      max_offset REAL NOT NULL DEFAULT 3 CHECK (max_offset >= 0 AND max_offset <= 4),
      updated_at TEXT NOT NULL
    ) STRICT;`,
  },
  {
    // Dashboard proposals are opaque to MCP until approved in the Family Hub admin UI.
    id: 25,
    name: 'mcp_dashboard_proposals',
    sql: `CREATE TABLE mcp_dashboard_proposals (
      id TEXT PRIMARY KEY,
      credential_id TEXT NOT NULL,
      proposal_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'applied', 'expired')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      approved_at TEXT,
      applied_at TEXT
    ) STRICT;
    CREATE INDEX mcp_dashboard_proposals_status ON mcp_dashboard_proposals (status, expires_at);`,
  },
  {
    // Dashboard group ordering and visibility are presentation-only; entity membership is unchanged.
    id: 26,
    name: 'dashboard_group_layout',
    sql: `ALTER TABLE device_groups ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE device_groups ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1));`,
  },
  {
    // Existing widget visibility flag. Hidden bindings remain approved/bound but are not rendered on the wall.
    id: 27,
    name: 'dashboard_binding_visibility',
    sql: `ALTER TABLE ha_bindings ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1));`,
  },
  {
    // Explicit, per-binding MCP safety classification. Existing control grants are revoked:
    // every device must be classified and approved again after this security change.
    id: 28,
    name: 'mcp_device_safety_classification',
    sql: `ALTER TABLE mcp_device_bindings ADD COLUMN safety_class TEXT NOT NULL DEFAULT 'unclassified'
      CHECK (safety_class IN ('unclassified', 'lighting', 'verified_safe_switch', 'climate', 'vacuum', 'media_player', 'safety_critical'));
      UPDATE mcp_device_bindings SET approved = 0, safety_class = 'unclassified';`,
  },
];

/** `upTo` exists for tests of a data-copying migration (start from an older schema). */
export function migrate(db: Db, upTo = Number.MAX_SAFE_INTEGER): number {
  db.exec(
    `CREATE TABLE IF NOT EXISTS _migrations (
       id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
     ) STRICT;`,
  );
  const applied = new Set(
    (db.prepare('SELECT id FROM _migrations').all() as Array<{ id: number }>).map((r) => r.id),
  );
  let count = 0;
  for (const m of MIGRATIONS) {
    if (applied.has(m.id) || m.id > upTo) continue;
    db.exec('BEGIN');
    try {
      db.exec(m.sql);
      m.run?.(db);
      db.prepare('INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
        m.id,
        m.name,
        new Date().toISOString(),
      );
      db.exec('COMMIT');
      count++;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return count;
}
