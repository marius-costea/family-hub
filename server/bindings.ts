import type { Db } from './db.ts';

export interface Binding {
  id: number;
  page: string;
  entity_id: string;
  label: string | null;
  /** Optional mdi icon name (`mdi:lamp`) for the icon row above the floor plans. */
  icon: string | null;
  /** Show the name on the wall (false = icon / value only; the name stays in the aria-label). */
  show_name: boolean;
  /** Sensors only: 'chart' = 24 h chart (statistics are read for these), null = the current value. */
  display: 'chart' | null;
  /** Charts: default period (null = 24 h). */
  period: string | null;
  /** Thermostats: up to three preset temperatures (null = none). */
  presets: number[] | null;
  /** Cameras: companions on the same device + the trigger sensor. */
  links: BindingLinks | null;
  /** Size in its device widget's grid: null = automatic, s = one cell, w = wide, l = large. */
  size: BindingSize | null;
  sort_order: number;
  hidden: boolean;
}
export const BINDING_SIZES = ['s', 'w', 'l'] as const;
export type BindingSize = (typeof BINDING_SIZES)[number];
const COLS = 'id, page, entity_id, label, icon, show_name, display, period, presets, links, size, sort_order, hidden';
const parsePresets = (v: unknown): number[] | null => {
  if (typeof v !== 'string') return null;
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) && a.every((n) => typeof n === 'number') ? a : null;
  } catch {
    return null;
  }
};
export interface BindingLinks { privacy?: string; night?: string; trigger?: string }
const parseLinks = (v: unknown): BindingLinks | null => {
  if (typeof v !== 'string') return null;
  try {
    const o = JSON.parse(v) as Record<string, unknown>;
    const out: BindingLinks = {};
    for (const k of ['privacy', 'night', 'trigger'] as const) if (typeof o[k] === 'string') out[k] = o[k] as string;
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
};
const row = (r: Record<string, unknown>): Binding => ({ ...(r as unknown as Binding), show_name: r.show_name !== 0, hidden: r.hidden === 1, presets: parsePresets(r.presets), links: parseLinks(r.links) });
/** Thermostat presets: 1-3 temperatures 5-35 in 0.5 steps (the same range the allowlist accepts), or null. */
export function cleanPresets(input: unknown): number[] | null | undefined {
  if (input === null) return null;
  if (!Array.isArray(input) || input.length < 1 || input.length > 3) return undefined;
  return input.every((n) => typeof n === 'number' && n >= 5 && n <= 35 && Number.isInteger(n * 2)) ? (input as number[]) : undefined;
}
export const ICON_RE = /^mdi:[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Icon names are drawn from a fixed client-side map; anything else is refused (null clears it). */
export function cleanIcon(input: unknown): string | null | undefined {
  if (input === null) return null;
  return typeof input === 'string' && input.length <= 64 && ICON_RE.test(input) ? input : undefined;
}

export const MAX_BINDINGS = 150;
/** Sensor charts over all widgets (each one costs a statistics read). */
export const MAX_CHARTS = 24;

export function listBindings(db: Db, page?: string): Binding[] {
  const sql = `SELECT ${COLS} FROM ha_bindings
               ${page ? 'WHERE page = ?' : ''} ORDER BY page, sort_order, id`;
  const stmt = db.prepare(sql);
  return (page ? stmt.all(page) : stmt.all()).map((r) => row(r as Record<string, unknown>));
}

export function countBindings(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM ha_bindings').get() as { c: number }).c;
}

export function countCharts(db: Db): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM ha_bindings WHERE display = 'chart'").get() as { c: number }).c;
}

export function getBinding(db: Db, id: number): Binding | undefined {
  const r = db.prepare(`SELECT ${COLS} FROM ha_bindings WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  return r ? row(r) : undefined;
}

export function addBinding(db: Db, page: string, entityId: string, display: 'chart' | null = null): Binding {
  const next =
    (db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM ha_bindings WHERE page = ?').get(page) as { n: number }).n;
  try {
    const r = db
      .prepare('INSERT INTO ha_bindings (page, entity_id, sort_order, created_at, display) VALUES (?, ?, ?, ?, ?)')
      .run(page, entityId, next, new Date().toISOString(), display);
    return { id: Number(r.lastInsertRowid), page, entity_id: entityId, label: null, icon: null, show_name: true, display, period: null, presets: null, links: null, size: null, sort_order: next, hidden: false };
  } catch (e) {
    if (String((e as Error).message).includes('UNIQUE')) throw new Error('duplicate');
    throw e;
  }
}

/** Labels are rendered as text only; control characters are stripped and the length capped. */
export function cleanLabel(input: unknown): string | null | undefined {
  if (input === null) return null;
  if (typeof input !== 'string') return undefined;
  const t = input.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (t.length === 0) return null;
  return t.length <= 40 ? t : undefined;
}

export interface BindingPatch { label?: string | null; icon?: string | null; show_name?: boolean; display?: 'chart' | null; period?: string | null; presets?: number[] | null; links?: BindingLinks | null; size?: BindingSize | null; hidden?: boolean; sort_order?: number }
export function updateBinding(db: Db, id: number, patch: BindingPatch): Binding | null {
  const cur = getBinding(db, id);
  if (!cur) return null;
  const next = { ...cur, ...patch };
  db.prepare('UPDATE ha_bindings SET label = ?, icon = ?, show_name = ?, display = ?, period = ?, presets = ?, links = ?, size = ?, hidden = ?, sort_order = ? WHERE id = ?')
    .run(next.label, next.icon, next.show_name ? 1 : 0, next.display, next.period, next.presets ? JSON.stringify(next.presets) : null, next.links ? JSON.stringify(next.links) : null, next.size, next.hidden ? 1 : 0, next.sort_order, id);
  return next;
}

export function removeBinding(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM ha_bindings WHERE id = ?').run(id).changes > 0;
}

export function reorder(db: Db, page: string, ids: number[]): boolean {
  const all = listBindings(db, page);
  // The wall only knows what it shows: hidden items may be left out, and then keep their place.
  const expected = ids.length === all.length ? all : all.filter((b) => !b.hidden);
  const existing = new Set(expected.map((b) => b.id));
  if (ids.length !== existing.size || !ids.every((i) => existing.has(i)) || new Set(ids).size !== ids.length) return false;
  let next = 0;
  const order = expected === all ? ids : all.map((b) => (b.hidden ? b.id : ids[next++]!));
  db.exec('BEGIN');
  try {
    const stmt = db.prepare('UPDATE ha_bindings SET sort_order = ? WHERE id = ?');
    order.forEach((id, i) => stmt.run(i, id));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return true;
}

export function boundEntityIds(db: Db): Set<string> {
  return new Set(listBindings(db).map((b) => b.entity_id));
}
