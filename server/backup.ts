// Backup / restore of everything Family Hub keeps itself, as one JSON file.
//
// SECURITY: admin only (routes in http.ts). A backup never contains secrets (`secret:*`, i.e. the PIN hash) or
// internal flags (`internal:*`); a restore keeps the current PIN. A restore file is untrusted input: only known
// tables and their current columns, plain values (null / finite number / string), settings through the normal
// settings validator, plan images by magic bytes (PNG/JPEG/WebP only, never SVG) under random file names; SQLite
// CHECK and FOREIGN KEY constraints do the rest inside ONE transaction, so a bad file changes nothing.
// The point ledger is append-only (triggers); the restore lifts the triggers inside that transaction only and puts
// them back before commit: the restored ledger replaces the current one (that is what a restore means).
//
// COMPLIANCE: a backup holds personal data (family first names / nicknames, avatars, chores, points history, plan
// images of the home, post-it pins by HA uid). It is created only on request and sent to the admin's browser; the
// only copy kept on the server is the automatic "before restore" safety copy in DATA_DIR/backups (0600, at most
// 3, part of the HA backups like the database). Data that lives in Home Assistant (notes / shopping texts, calendar
// events, thought of the day) is not included: Home Assistant's own backup covers it.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.ts';
import { GROUPS_FROM_LEGACY_SQL, MIGRATIONS } from './db.ts';
import { OLD_GRID_FACTOR, scaleLayout } from './layout.ts';
import { MAX_IMAGE_BYTES, sniffImage } from './plans.ts';
import { EXT, FILE_RE } from './plans-routes.ts';
import { DEFAULT_SETTINGS, readSettings, validateSettingsPatch, writeSettings } from './settings.ts';

export const BACKUP_FORMAT = 'family-hub-backup';
export const BACKUP_VERSION = 1;
/** Parents before children (insert order); deleted in reverse. Unused old tables (notes, todo_looks) are left out. */
export const BACKUP_TABLES = [
  'ha_bindings', 'members', 'chores', 'chore_assignees', 'chore_completions', 'point_ledger', 'rewards',
  'countdowns', 'calendar_links', 'stat_tiles', 'alert_rules', 'floorplans', 'floorplan_items', 'todo_pins',
  'todo_note_looks', 'device_groups', 'floorplan_rooms', 'advent_doors', 'advent_opened',
] as const;
const MAX_ROWS = 50_000;
const KEEP_SAFETY = 3;
/** Request cap for a restore: 6 plans x 10 MB as base64 plus the tables. */
export const MAX_RESTORE_BYTES = 96 * 1024 * 1024;

type Value = string | number | null;
type Row = Record<string, Value>;
export interface Backup {
  format: typeof BACKUP_FORMAT;
  version: number;
  /** Highest migration id of the database that made it. */
  schema: number;
  created_at: string;
  settings: Record<string, unknown>;
  tables: Record<string, Row[]>;
  /** Plan images by stored file name, base64. */
  images: Record<string, string>;
}

export class BackupError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

const schemaId = (): number => Math.max(...MIGRATIONS.map((m) => m.id));
const columns = (db: Db, table: string): Set<string> =>
  new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));

export function createBackup(db: Db, dataDir: string, now = new Date()): Backup {
  const tables: Record<string, Row[]> = {};
  for (const t of BACKUP_TABLES) tables[t] = (db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as Row[]).map((r) => ({ ...r }));
  const images: Record<string, string> = {};
  for (const p of tables.floorplans ?? []) {
    const file = String(p.image);
    if (!FILE_RE.test(file)) continue;
    try {
      images[file] = readFileSync(join(dataDir, 'plans', file)).toString('base64');
    } catch {
      /* a missing image file: the plan is restored without it (shown as broken, can be deleted) */
    }
  }
  return { format: BACKUP_FORMAT, version: BACKUP_VERSION, schema: schemaId(), created_at: now.toISOString(), settings: { ...readSettings(db) }, tables, images };
}

export function backupFileName(now = new Date()): string {
  return `family-hub-backup-${now.toISOString().slice(0, 10)}.json`;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Checks a restore file completely (nothing is written). */
function check(db: Db, input: unknown): { settings: Record<string, unknown>; tables: Record<string, Row[]>; images: Map<string, Buffer> } {
  const bad = (code = 'invalid_backup'): never => {
    throw new BackupError(400, code);
  };
  if (!isObj(input) || input.format !== BACKUP_FORMAT) bad('not_a_backup');
  const b = input as Record<string, unknown>;
  if (b.version !== BACKUP_VERSION) bad('unsupported_version');
  if (!Number.isInteger(b.schema)) bad();
  if ((b.schema as number) > schemaId()) throw new BackupError(409, 'backup_too_new');
  if (!isObj(b.settings) || !isObj(b.tables) || !isObj(b.images)) bad();

  // Settings: only public settings (secrets / internal flags are not settings and are refused as unknown keys).
  // Keys of removed features (house mode, who is home, appliances, low batteries) are dropped, not refused.
  const REMOVED = ['presence', 'house_mode', 'appliances', 'batteries'];
  const known = Object.fromEntries(Object.entries(b.settings as Record<string, unknown>).filter(([k]) => !REMOVED.includes(k)));
  // A layout from before the finer grid (schema < 18: 24 x 15 cells) is doubled, like migration 18 did.
  if ((b.schema as number) < 18 && known.layout) known.layout = scaleLayout(known.layout, OLD_GRID_FACTOR);
  const settings = validateSettingsPatch(known);
  if (!settings.ok) bad('invalid_settings');

  const tables: Record<string, Row[]> = {};
  for (const name of Object.keys(b.tables as object)) if (!(BACKUP_TABLES as readonly string[]).includes(name)) bad('unknown_table');
  for (const name of BACKUP_TABLES) {
    const rows = (b.tables as Record<string, unknown>)[name] ?? []; // tables newer than the backup start empty
    if (!Array.isArray(rows) || rows.length > MAX_ROWS) bad();
    const cols = columns(db, name);
    tables[name] = (rows as unknown[]).map((r) => {
      if (!isObj(r)) bad();
      for (const [k, v] of Object.entries(r as object)) {
        if (!cols.has(k)) bad('unknown_column');
        if (!(v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) bad();
      }
      return r as Row;
    });
  }

  // Plan images: our random names only, each present, sniffed, matching its extension and size cap.
  const images = new Map<string, Buffer>();
  for (const p of tables.floorplans!) {
    const file = p.image;
    if (typeof file !== 'string' || !FILE_RE.test(file)) bad('invalid_image_name');
    const raw = (b.images as Record<string, unknown>)[file as string];
    if (typeof raw !== 'string' || raw.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) bad('missing_image');
    const bytes = Buffer.from(raw as string, 'base64');
    const mime = sniffImage(bytes);
    if (!mime || !(file as string).endsWith(`.${EXT[mime]}`)) throw new BackupError(415, 'unsupported_image');
    p.mime = mime;
    images.set(file as string, bytes);
  }
  return { settings: settings.ok ? settings.patch : {}, tables, images };
}

/** Saves the current state as DATA_DIR/backups/before-restore-<time>.json (0600) and keeps the newest few. */
function saveSafetyCopy(db: Db, dataDir: string, now: Date): void {
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `before-restore-${now.toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(join(dir, name), JSON.stringify(createBackup(db, dataDir, now)), { mode: 0o600 });
  const old = readdirSync(dir).filter((f) => /^before-restore-[0-9TZ-]+\.json$/.test(f)).sort().reverse().slice(KEEP_SAFETY);
  for (const f of old) rmSync(join(dir, f), { force: true });
}

/** Replaces all Family Hub data with the backup. Throws BackupError (nothing changed) on a bad file. */
export function restoreBackup(db: Db, dataDir: string, input: unknown, now = new Date()): { counts: Record<string, number> } {
  const v = check(db, input);
  saveSafetyCopy(db, dataDir, now);

  const plansDir = join(dataDir, 'plans');
  mkdirSync(plansDir, { recursive: true });
  const before = new Set(readdirSync(plansDir));
  for (const [file, bytes] of v.images) writeFileSync(join(plansDir, file), bytes, { mode: 0o600 });

  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'point_ledger'").all() as Array<{ name: string; sql: string }>;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const t of triggers) db.exec(`DROP TRIGGER ${t.name}`);
    // MCP control approvals are deliberately not restored, because binding IDs can be reused for
    // different HA entities. Pending dashboard approvals are also one-time and must never survive restore.
    db.prepare('DELETE FROM mcp_device_bindings').run();
    db.prepare('DELETE FROM mcp_dashboard_proposals').run();
    for (const name of [...BACKUP_TABLES].reverse()) db.exec(`DELETE FROM ${name}`);
    const keys = Object.keys(DEFAULT_SETTINGS);
    db.prepare(`DELETE FROM settings WHERE key IN (${keys.map(() => '?').join(', ')})`).run(...keys);
    writeSettings(db, v.settings);
    for (const name of BACKUP_TABLES) {
      for (const row of v.tables[name]!) {
        const cols = Object.keys(row);
        if (!cols.length) throw new BackupError(400, 'invalid_backup');
        // Column names were checked against PRAGMA table_info above; values are bound parameters.
        db.prepare(`INSERT INTO ${name} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]!));
      }
    }
    // A backup from before the device widgets (schema < 12): its Home content becomes widgets, as the migration did.
    if (((input as { schema: number }).schema) < 12) db.exec(GROUPS_FROM_LEGACY_SQL);
    for (const t of triggers) db.exec(t.sql);
    if ((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length) throw new BackupError(400, 'invalid_reference');
    // MCP credentials are intentionally excluded from backups. A restore is a security boundary:
    // revoke all existing AI clients so restored data cannot inherit old integrations.
    db.prepare('UPDATE mcp_credentials SET revoked_at = COALESCE(revoked_at, ?) WHERE revoked_at IS NULL').run(now.toISOString());
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    for (const file of v.images.keys()) if (!before.has(file)) rmSync(join(plansDir, file), { force: true });
    if (e instanceof BackupError) throw e;
    throw new BackupError(400, 'invalid_backup'); // a CHECK / FOREIGN KEY / UNIQUE constraint refused a row
  }
  // Image files no plan uses any more.
  const used = new Set(v.tables.floorplans!.map((p) => String(p.image)));
  for (const f of readdirSync(plansDir)) if (FILE_RE.test(f) && !used.has(f)) rmSync(join(plansDir, f), { force: true });
  return { counts: Object.fromEntries(BACKUP_TABLES.map((t) => [t, v.tables[t]!.length])) };
}
