// Insights domain: sensor tiles with mini charts, and parent-defined alert rules evaluated here (not in HA).
// SECURITY: the browser only ever sees a tile's name, numeric value, unit and hourly points, and an
// alert's parent-written message + severity; never raw HA states or attributes of the watched entity.
// COMPLIANCE: alert messages are short parent-written texts; active alerts live in memory only.
import type { Db } from './db.ts';
import type { HaClient, HaState } from './ha/client.ts';
import { cleanText } from './family.ts';

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const nowIso = (): string => new Date().toISOString();

export const ENTITY_RE = /^[a-z_]+\.[a-z0-9_]+$/;
const ATTR_RE = /^[a-z0-9_]{1,40}$/;
export const MAX_RULES = 50;

// ---------------------------------------------------------------- stat tiles

export interface StatTile {
  id: number;
  entity_id: string;
  label: string | null;
  /** Show the chart's title on the wall (false = the chart alone; the name stays in its aria-label). */
  show_name: boolean;
  period?: string | null;
}

/** Sensor charts = chart items of the device widgets, in widget order then item order. The id is the
 *  binding id. (The `stat_tiles` table of migration 5 is no longer used; migration 12 copied it into widget 4.) */
export function listTiles(db: Db): StatTile[] {
  return (db.prepare(`SELECT b.id, b.entity_id, b.label, b.show_name, b.period FROM ha_bindings b
                      JOIN device_groups g ON b.page = 'g' || g.id
                      WHERE b.display = 'chart' AND b.hidden = 0 AND g.hidden = 0 ORDER BY g.id, b.sort_order, b.id`).all() as Array<Record<string, unknown>>)
    .map((r) => ({ ...(r as unknown as StatTile), show_name: r.show_name !== 0 }));
}

export interface TileView {
  id: number;
  entity_id: string;
  name: string;
  value: number | null;
  unit: string | null;
  show_name: boolean;
  points: Array<number | null>;
  /** Default period of the chart (null = 24 h) and alert thresholds (above / below rules) drawn on it. */
  period: string | null;
  lines: number[];
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

/** The only sensor shape the browser gets. */
export function tileValue(t: StatTile, s: HaState | undefined): Omit<TileView, 'points' | 'period' | 'lines'> {
  const a = s?.attributes ?? {};
  return {
    id: t.id,
    entity_id: t.entity_id,
    name: t.label ?? (typeof a.friendly_name === 'string' ? a.friendly_name.slice(0, 40) : t.entity_id),
    show_name: t.show_name,
    value: s ? num(s.state) : null,
    unit: typeof a.unit_of_measurement === 'string' ? a.unit_of_measurement.slice(0, 12) : null,
  };
}

export const STAT_HOURS = 24;

/** Hourly points for the last 24 h, from recorder statistics; cached so a wall reload costs nothing. */
export class StatsService {
  #ha: HaClient | null;
  #now: () => Date;
  #ttl: number;
  #cache: { at: number; key: string; data: Record<string, Array<number | null>> } | null = null;
  #inflight: Promise<Record<string, Array<number | null>>> | null = null;

  constructor(ha: HaClient | null, now: () => Date, ttlMs = 10 * 60_000) {
    this.#ha = ha;
    this.#now = now;
    this.#ttl = ttlMs;
  }

  invalidate(): void {
    this.#cache = null;
  }

  async points(ids: string[]): Promise<Record<string, Array<number | null>>> {
    const t = this.#now().getTime();
    // The hour is part of the key: a new full hour means a new point, whatever the TTL says.
    const key = `${Math.floor(t / 3_600_000)}|${[...ids].sort().join(',')}`;
    if (this.#cache && this.#cache.key === key && t - this.#cache.at < this.#ttl) return this.#cache.data;
    if (!this.#ha?.connected || ids.length === 0) return {};
    if (this.#inflight) return this.#inflight;
    this.#inflight = (async () => {
      const end = Math.floor(t / 3_600_000) * 3_600_000; // last full hour
      const start = end - STAT_HOURS * 3_600_000;
      const raw = await this.#ha!.statistics(ids, new Date(start).toISOString(), new Date(end).toISOString());
      const data: Record<string, Array<number | null>> = {};
      for (const id of ids) {
        const slots: Array<number | null> = new Array(STAT_HOURS).fill(null);
        for (const row of raw[id] ?? []) {
          const at = typeof row.start === 'number' ? row.start : Date.parse(String(row.start));
          const i = Math.floor((at - start) / 3_600_000);
          if (i >= 0 && i < STAT_HOURS) slots[i] = num(row.mean ?? row.change);
        }
        data[id] = slots;
      }
      this.#cache = { at: t, key, data };
      return data;
    })();
    try {
      return await this.#inflight;
    } catch {
      return {}; // the tile still shows its live value
    } finally {
      this.#inflight = null;
    }
  }
}

// ---------------------------------------------------------------- chart periods

/**
 * Chart periods: 15/30 min from the raw history (1 point per minute), 1-12 h from HA's 5-minute statistics, 24 h hourly,
 * 7 / 30 days daily (bars when the sensor counts up, e.g. kWh: `change`). HA keeps 5-minute statistics ~10 days, so
 * every period here is inside what HA has.
 */
export const PERIODS = {
  '15m': { ms: 15 * 60_000, step: 60_000, src: 'history' },
  '30m': { ms: 30 * 60_000, step: 60_000, src: 'history' },
  '1h': { ms: 3_600_000, step: 300_000, src: '5minute' },
  '8h': { ms: 8 * 3_600_000, step: 300_000, src: '5minute' },
  '12h': { ms: 12 * 3_600_000, step: 300_000, src: '5minute' },
  '24h': { ms: 24 * 3_600_000, step: 3_600_000, src: 'hour' },
  '7d': { ms: 7 * 86_400_000, step: 86_400_000, src: 'day' },
  '30d': { ms: 30 * 86_400_000, step: 86_400_000, src: 'day' },
} as const;
export type Period = keyof typeof PERIODS;
export const isPeriod = (v: unknown): v is Period => typeof v === 'string' && Object.hasOwn(PERIODS, v);

export interface Series {
  period: Period;
  step_s: number;
  /** 'change' = a counter (kWh...): show bars of what was added per step; 'mean' = a level: a line. */
  kind: 'mean' | 'change';
  /** Oldest first, one per step (null = no data). */
  points: Array<number | null>;
}

/** One chart's points for a period; cached per step so a wall full of charts costs little. */
export class SeriesService {
  #ha: HaClient | null;
  #now: () => Date;
  #cache = new Map<string, { at: number; data: Series }>();

  constructor(ha: HaClient | null, now: () => Date) {
    this.#ha = ha;
    this.#now = now;
  }

  /** `fromHistory`: read the raw history even for periods that normally use statistics (the long-press
   *  history sheet, for sensors without a state_class, which HA keeps no statistics for). */
  async series(entityId: string, period: Period, fromHistory = false): Promise<Series | null> {
    const p = PERIODS[period];
    const t = this.#now().getTime();
    const end = Math.floor(t / p.step) * p.step;
    const start = end - p.ms;
    const key = `${entityId}|${period}|${end}${fromHistory ? '|h' : ''}`;
    const hit = this.#cache.get(key);
    if (hit) return hit.data;
    if (!this.#ha?.connected) return null;
    const n = Math.round(p.ms / p.step);
    const slots: Array<number | null> = new Array(n).fill(null);
    let kind: Series['kind'] = 'mean';
    if (p.src === 'history' || fromHistory) {
      // Last known state carried forward minute by minute (the first row is the state at `start`).
      const rows = await this.#ha.history(entityId, new Date(start).toISOString(), new Date(end).toISOString());
      let cur: number | null = null;
      let r = 0;
      for (let i = 0; i < n; i++) {
        const slotEnd = start + (i + 1) * p.step;
        while (r < rows.length && rows[r]!.t < slotEnd) cur = num(rows[r++]!.s) ?? cur;
        slots[i] = cur;
      }
    } else {
      const raw = await this.#ha.statistics([entityId], new Date(start).toISOString(), new Date(end).toISOString(), p.src);
      for (const row of raw[entityId] ?? []) {
        const at = typeof row.start === 'number' ? row.start : Date.parse(String(row.start));
        const i = Math.floor((at - start) / p.step);
        if (row.mean === undefined && row.change !== undefined) kind = 'change';
        if (i >= 0 && i < n) slots[i] = num(row.mean ?? row.change);
      }
    }
    const data: Series = { period, step_s: p.step / 1000, kind, points: slots };
    for (const [k, v] of this.#cache) if (t - v.at > 15 * 60_000) this.#cache.delete(k); // keep it small
    this.#cache.set(key, { at: t, data });
    return data;
  }
}

// ---------------------------------------------------------------- alert rules

export type Condition = 'state' | 'above' | 'below' | 'attribute';
export type Severity = 'info' | 'warning' | 'critical';

export interface AlertRule {
  id: number;
  entity_id: string;
  condition: Condition;
  attribute: string | null;
  value: string;
  for_minutes: number;
  message: string;
  severity: Severity;
  auto_dismiss: boolean;
  show_on_frame: boolean;
  active: boolean;
}

export function listRules(db: Db): AlertRule[] {
  const rows = db.prepare('SELECT * FROM alert_rules ORDER BY sort_order, id').all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: r.id as number,
    entity_id: r.entity_id as string,
    condition: r.condition as Condition,
    attribute: (r.attribute as string | null) ?? null,
    value: r.value as string,
    for_minutes: r.for_minutes as number,
    message: r.message as string,
    severity: r.severity as Severity,
    auto_dismiss: r.auto_dismiss === 1,
    show_on_frame: r.show_on_frame === 1,
    active: r.active === 1,
  }));
}

const RULE_KEYS = ['entity_id', 'condition', 'attribute', 'value', 'for_minutes', 'message', 'severity', 'auto_dismiss', 'show_on_frame', 'active'];

export function validateRule(input: unknown, base?: AlertRule): Result<Omit<AlertRule, 'id'>> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('invalid_body');
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (!RULE_KEYS.includes(k)) return fail(`unknown_key_${k}`);
  const pick = (k: keyof AlertRule): unknown => (k in i ? i[k] : base?.[k]);
  const entity = pick('entity_id');
  if (typeof entity !== 'string' || !ENTITY_RE.test(entity) || entity.length > 100) return fail('invalid_entity');
  const condition = pick('condition');
  if (!['state', 'above', 'below', 'attribute'].includes(condition as string)) return fail('invalid_condition');
  let attribute = pick('attribute') ?? null;
  if (condition === 'attribute') {
    if (typeof attribute !== 'string' || !ATTR_RE.test(attribute)) return fail('invalid_attribute');
  } else attribute = null;
  const rawValue = pick('value');
  const value = typeof rawValue === 'number' ? String(rawValue) : cleanText(rawValue, 40);
  if (!value) return fail('invalid_value');
  if ((condition === 'above' || condition === 'below') && !Number.isFinite(Number(value))) return fail('invalid_value');
  const minutes = pick('for_minutes') ?? 0;
  if (!Number.isInteger(minutes) || (minutes as number) < 0 || (minutes as number) > 1440) return fail('invalid_for_minutes');
  const message = cleanText(pick('message'), 80);
  if (!message) return fail('invalid_message');
  const severity = pick('severity') ?? 'warning';
  if (!['info', 'warning', 'critical'].includes(severity as string)) return fail('invalid_severity');
  const bool = (k: keyof AlertRule, d: boolean): boolean | null => {
    const v = pick(k) ?? d;
    return typeof v === 'boolean' ? v : null;
  };
  const autoDismiss = bool('auto_dismiss', true);
  const frame = bool('show_on_frame', false);
  const active = bool('active', true);
  if (autoDismiss === null || frame === null || active === null) return fail('invalid_flag');
  return {
    ok: true,
    value: {
      entity_id: entity,
      condition: condition as Condition,
      attribute: attribute as string | null,
      value,
      for_minutes: minutes as number,
      message,
      severity: severity as Severity,
      auto_dismiss: autoDismiss,
      show_on_frame: frame,
      active,
    },
  };
}

export function createRule(db: Db, r: Omit<AlertRule, 'id'>): AlertRule {
  const n = (db.prepare('SELECT COUNT(*) AS c FROM alert_rules').get() as { c: number }).c;
  if (n >= MAX_RULES) throw new Error('too_many');
  const res = db
    .prepare(
      `INSERT INTO alert_rules (entity_id, condition, attribute, value, for_minutes, message, severity, auto_dismiss, show_on_frame, active, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(r.entity_id, r.condition, r.attribute, r.value, r.for_minutes, r.message, r.severity, r.auto_dismiss ? 1 : 0, r.show_on_frame ? 1 : 0, r.active ? 1 : 0, nowIso());
  return listRules(db).find((x) => x.id === Number(res.lastInsertRowid))!;
}

export function updateRule(db: Db, id: number, r: Omit<AlertRule, 'id'>): AlertRule | null {
  const res = db
    .prepare(
      `UPDATE alert_rules SET entity_id = ?, condition = ?, attribute = ?, value = ?, for_minutes = ?, message = ?, severity = ?,
       auto_dismiss = ?, show_on_frame = ?, active = ? WHERE id = ?`,
    )
    .run(r.entity_id, r.condition, r.attribute, r.value, r.for_minutes, r.message, r.severity, r.auto_dismiss ? 1 : 0, r.show_on_frame ? 1 : 0, r.active ? 1 : 0, id);
  return res.changes ? (listRules(db).find((x) => x.id === id) ?? null) : null;
}

export const deleteRule = (db: Db, id: number): boolean => db.prepare('DELETE FROM alert_rules WHERE id = ?').run(id).changes > 0;

/** Does the entity's current state satisfy the rule? Unknown/unavailable never matches a number. */
export function matches(rule: AlertRule, s: HaState | null | undefined): boolean {
  if (!s) return false;
  switch (rule.condition) {
    case 'state':
      return s.state === rule.value;
    case 'attribute': {
      const v = s.attributes[rule.attribute ?? ''];
      return v !== undefined && v !== null && String(v) === rule.value;
    }
    case 'above':
    case 'below': {
      const n = num(s.state);
      if (n === null) return false;
      return rule.condition === 'above' ? n > Number(rule.value) : n < Number(rule.value);
    }
  }
}

export interface ActiveAlert {
  id: number; // rule id
  message: string;
  severity: Severity;
  since: string;
  show_on_frame: boolean;
}

/** A closed alert: last 10, newest first, in memory only (a restart forgets them, like active alerts). */
export interface ClosedAlert extends ActiveAlert {
  ended: string;
  how: 'ok' | 'auto';
}
export const ALERT_HISTORY = 10;

interface RuleState {
  matchSince: number | null;
  active: ActiveAlert | null;
  dismissed: boolean;
}

/**
 * Evaluates rules on every state change of a watched entity and on a periodic tick (for "longer than
 * N minutes"). An alert raises once the condition has held for `for_minutes`; it clears by itself when
 * the condition ends (auto_dismiss) or stays until someone taps OK. A dismissed alert does not come
 * back until the condition has ended and started again.
 */
export class AlertEngine {
  #db: Db;
  #ha: HaClient | null;
  #now: () => Date;
  #onChange: (alerts: ActiveAlert[]) => void;
  #rules: AlertRule[] = [];
  #state = new Map<number, RuleState>();
  #watched = new Set<string>();
  #timer: ReturnType<typeof setInterval> | null = null;
  // COMPLIANCE: the configured message texts only (no personal data beyond what the parent typed in the rule), memory only.
  #closed: ClosedAlert[] = [];

  constructor(db: Db, ha: HaClient | null, now: () => Date, onChange: (alerts: ActiveAlert[]) => void) {
    this.#db = db;
    this.#ha = ha;
    this.#now = now;
    this.#onChange = onChange;
    this.reload();
    ha?.on('state', (id: string) => {
      if (this.#watched.has(id)) this.check();
    });
    ha?.on('status', (connected: boolean) => {
      if (connected) this.check();
    });
  }

  start(intervalMs = 15_000): void {
    this.#timer = setInterval(() => this.check(), intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Re-reads the rules; `changedId` (an edited rule) restarts only that rule's evaluation. */
  reload(changedId?: number): void {
    this.#rules = listRules(this.#db).filter((r) => r.active);
    const ids = new Set(this.#rules.map((r) => r.id));
    for (const id of [...this.#state.keys()]) if (!ids.has(id)) this.#state.delete(id);
    if (changedId !== undefined) this.#state.delete(changedId);
    this.#watched = new Set(this.#rules.map((r) => r.entity_id));
    this.check(true);
  }

  active(): ActiveAlert[] {
    return [...[...this.#state.values()].flatMap((s) => (s.active ? [s.active] : [])), ...this.#system.values()].sort((a, b) => sevRank(b.severity) - sevRank(a.severity) || a.since.localeCompare(b.since));
  }

  history(): ClosedAlert[] {
    return [...this.#closed];
  }

  #close(a: ActiveAlert, how: 'ok' | 'auto'): void {
    this.#closed.unshift({ ...a, ended: this.#now().toISOString(), how });
    this.#closed.length = Math.min(this.#closed.length, ALERT_HISTORY);
  }

  // System alerts: raised by Family Hub itself (robot vacuum error / low water), not by a
  // rule. Negative ids so they never clash with rules; "OK" at the wall dismisses them like any other alert.
  #system = new Map<string, ActiveAlert>();
  #systemIds = new Map<string, number>();
  raise(key: string, message: string, severity: Severity = 'info', showOnFrame = true): void {
    if (this.#system.has(key)) return;
    const id = this.#systemIds.get(key) ?? -(this.#systemIds.size + 1);
    this.#systemIds.set(key, id);
    this.#system.set(key, { id, message: message.slice(0, 120), severity, since: this.#now().toISOString(), show_on_frame: showOnFrame });
    this.#onChange(this.active());
  }
  clear(key: string): void {
    const a = this.#system.get(key);
    if (!a) return;
    this.#close(a, 'auto');
    this.#system.delete(key);
    this.#onChange(this.active());
  }

  dismiss(ruleId: number): boolean {
    if (ruleId < 0) {
      for (const [k, a] of this.#system) if (a.id === ruleId) {
        this.#close(a, 'ok');
        this.#system.delete(k);
        this.#onChange(this.active());
        return true;
      }
      return false;
    }
    const s = this.#state.get(ruleId);
    if (!s?.active) return false;
    this.#close(s.active, 'ok');
    s.active = null;
    s.dismissed = true;
    this.#onChange(this.active());
    return true;
  }

  check(force = false): void {
    // While HA is away the last known states are stale: keep alerts as they are.
    if (this.#ha && !this.#ha.connected && !force) return;
    const t = this.#now().getTime();
    let changed = force;
    for (const r of this.#rules) {
      const st = this.#state.get(r.id) ?? { matchSince: null, active: null, dismissed: false };
      this.#state.set(r.id, st);
      const ok = matches(r, this.#ha?.states.get(r.entity_id));
      if (!ok) {
        st.matchSince = null;
        st.dismissed = false;
        if (st.active && r.auto_dismiss) {
          this.#close(st.active, 'auto');
          st.active = null;
          changed = true;
        }
        continue;
      }
      st.matchSince ??= t;
      if (!st.active && !st.dismissed && t - st.matchSince >= r.for_minutes * 60_000) {
        st.active = { id: r.id, message: r.message, severity: r.severity, since: new Date(t).toISOString(), show_on_frame: r.show_on_frame };
        changed = true;
      }
    }
    if (changed) this.#onChange(this.active());
  }
}

const sevRank = (s: Severity): number => (s === 'critical' ? 2 : s === 'warning' ? 1 : 0);
