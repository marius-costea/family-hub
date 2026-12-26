// Device widgets: a widget holds any mix of devices and sensors; its items are ha_bindings rows with
// page = 'g<id>' (see db.ts migration 12). The widget itself only has an optional name and a style.
// SECURITY: names are text only (control characters stripped, capped); the style is an enum. Admin only (http.ts).
// COMPLIANCE: a widget name is a short title typed by the family (e.g. "Kitchen").
import type { Db } from './db.ts';
import { cleanLabel, listBindings, type Binding } from './bindings.ts';

export interface DeviceGroup {
  id: number;
  name: string | null;
  style: 'tiles' | 'icons';
  sort_order: number;
  hidden: boolean;
}
export const MAX_GROUPS = 12;
export const STYLES = ['tiles', 'icons'] as const;
export const groupPage = (id: number): string => `g${id}`;

export function listGroups(db: Db): DeviceGroup[] {
  return db.prepare('SELECT id, name, style, sort_order, hidden FROM device_groups ORDER BY sort_order, id').all().map((r) => { const row = r as Record<string, unknown>; return { ...row, hidden: row.hidden === 1 } as unknown as DeviceGroup; });
}

export const getGroup = (db: Db, id: number): DeviceGroup | undefined => listGroups(db).find((g) => g.id === id);

/** A clean patch, or an error code. Unknown keys are refused. */
export function validateGroup(input: unknown): { ok: true; value: { name?: string | null; style?: DeviceGroup['style'] } } | { ok: false; error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, error: 'invalid_body' };
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (k !== 'name' && k !== 'style') return { ok: false, error: `unknown_key_${k}` };
  const value: { name?: string | null; style?: DeviceGroup['style'] } = {};
  if ('name' in i) {
    const n = cleanLabel(i.name);
    if (n === undefined) return { ok: false, error: 'invalid_name' };
    value.name = n;
  }
  if ('style' in i) {
    if (!(STYLES as readonly unknown[]).includes(i.style)) return { ok: false, error: 'invalid_style' };
    value.style = i.style as DeviceGroup['style'];
  }
  return { ok: true, value };
}

export function createGroup(db: Db, v: { name?: string | null; style?: DeviceGroup['style'] }): DeviceGroup {
  const order = (db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM device_groups').get() as { n: number }).n;
  const r = db.prepare('INSERT INTO device_groups (name, style, created_at, sort_order, hidden) VALUES (?, ?, ?, ?, 0)').run(v.name ?? null, v.style ?? 'tiles', new Date().toISOString(), order);
  return getGroup(db, Number(r.lastInsertRowid))!;
}

export function updateGroup(db: Db, id: number, v: { name?: string | null; style?: DeviceGroup['style'] }): DeviceGroup | null {
  const cur = getGroup(db, id);
  if (!cur) return null;
  const next = { ...cur, ...v };
  db.prepare('UPDATE device_groups SET name = ?, style = ? WHERE id = ?').run(next.name, next.style, id);
  return next;
}

/** Removes the widget and its items (one transaction). */
export function deleteGroup(db: Db, id: number): boolean {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM ha_bindings WHERE page = ?').run(groupPage(id));
    const n = db.prepare('DELETE FROM device_groups WHERE id = ?').run(id).changes;
    db.exec('COMMIT');
    return n > 0;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** The widget new items go to when none is named: the first one, created if there is none yet. */
export function defaultGroup(db: Db): DeviceGroup {
  const groups = listGroups(db);
  return groups.find((g) => !g.hidden) ?? groups[0] ?? createGroup(db, {});
}

/** What the wall actually shows: neither the item nor its widget is hidden. */
export function wallBindings(db: Db): Binding[] {
  const pages = new Set(listGroups(db).filter((g) => !g.hidden).map((g) => groupPage(g.id)));
  return listBindings(db).filter((b) => !b.hidden && (b.page === 'main' || pages.has(b.page)));
}
