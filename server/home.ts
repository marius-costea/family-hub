// Home features that run in the backend: automatic chore ticks (e.g. the toothbrush),
// physical buttons, robot vacuum problems, camera triggers, approval notifications and timed valves. Everything reacts to
// HA state changes; nothing is stored.
import type { Db } from './db.ts';
import { FamilyError, completeChore, localDay } from './family.ts';
import type { HaClient, HaState } from './ha/client.ts';
import type { HaMeta } from './ha/meta.ts';
import type { Logger } from './logger.ts';
import { wallBindings } from './groups.ts';
import { readSettings, type PublicSettings } from './settings.ts';
import { condHolds, inWindow, type ButtonAction, type Trigger } from './home-config.ts';

export interface HomeDeps {
  db: Db;
  ha: HaClient | null;
  meta: HaMeta | null;
  log: Logger;
  now: () => Date;
  broadcast: (event: string, data: unknown) => void;
  alerts: { raise: (key: string, message: string, severity?: 'info' | 'warning' | 'critical', frame?: boolean) => void; clear: (key: string) => void } | null;
  familyChanged: () => void;
}

const OFFLINE = ['unavailable', 'unknown'];
const num = (s: HaState | undefined): number | null => {
  if (!s || OFFLINE.includes(s.state)) return null;
  const v = Number(s.state);
  return Number.isFinite(v) && s.state.trim() !== '' ? v : null;
};
const words = {
  ro: {
    pending: 'Family Hub: o sarcină așteaptă aprobarea ta',
    lockout: (address: string, minutes: number) => `Prea multe PIN-uri greșite de la ${address}. Blocat ${minutes} min. Dacă nu ai fost tu, verifică cine e în rețea.`,
  },
  en: {
    pending: 'Family Hub: a chore is waiting for your approval',
    lockout: (address: string, minutes: number) => `Too many wrong PINs from ${address}. Locked for ${minutes} min. If this was not you, check who is on your network.`,
  },
};

export class HomeService {
  #d: HomeDeps;
  #s: PublicSettings;
  #watch = new Set<string>();
  #last = new Map<string, HaState>();
  #valves = new Map<string, ReturnType<typeof setTimeout>>();
  #cameraTriggers = new Map<string, string>();

  constructor(d: HomeDeps) {
    this.#d = d;
    this.#s = readSettings(d.db);
    this.reload();
    d.ha?.on('state', (id: string, st: HaState | null) => {
      if (st && this.#watch.has(id)) this.#onState(id, st);
    });
  }

  /** Settings or widget items changed: recompute what is watched. */
  reload(): void {
    this.#s = readSettings(this.#d.db);
    const s = this.#s;
    this.#cameraTriggers = new Map();
    for (const b of wallBindings(this.#d.db)) if (b.entity_id.startsWith('camera.') && b.links?.trigger) this.#cameraTriggers.set(b.links.trigger, b.entity_id);
    const vacuums = wallBindings(this.#d.db).filter((b) => b.entity_id.startsWith('vacuum.')).map((b) => b.entity_id);
    this.#watch = new Set([
      ...s.auto_ticks.map((t) => t.entity_id),
      ...s.buttons.map((b) => b.entity_id),
      ...s.triggers.map((t) => t.when.entity_id),
      ...vacuums,
      ...this.#cameraTriggers.keys(),
    ]);
    for (const id of this.#watch) {
      const st = this.#d.ha?.states.get(id);
      if (st && !this.#last.has(id)) this.#last.set(id, st);
    }
    for (const v of vacuums) this.#vacuumCheck(v);
  }

  stop(): void {
    // SECURITY: never leave water running because Family Hub stopped: close every valve it opened.
    for (const [id, t] of this.#valves) {
      clearTimeout(t);
      void this.#d.ha?.callService('valve', 'close_valve', {}, id).catch(() => {});
    }
    this.#valves.clear();
  }

  #lang(): 'ro' | 'en' {
    return this.#s.language === 'en' ? 'en' : 'ro';
  }
  #name(id: string): string {
    const n = this.#d.ha?.states.get(id)?.attributes.friendly_name;
    return typeof n === 'string' ? n.slice(0, 60) : id;
  }
  #day(): string {
    return localDay(this.#d.now(), this.#s.time_zone);
  }

  #onState(id: string, st: HaState): void {
    const prev = this.#last.get(id);
    this.#last.set(id, st);
    const s = this.#s;
    // Automatic ticks (toothbrush): the value crosses the minimum from below. Not while the family module is off.
    for (const t of s.modules.family ? s.auto_ticks : []) {
      if (t.entity_id !== id) continue;
      const before = num(prev), now = num(st);
      if (now !== null && now >= t.min && (before === null || before < t.min)) this.#tick(t.chore_id, t.member_id, 'auto');
    }
    // Physical buttons: an event entity's state is the time of its last event; the type is an attribute.
    if (id.startsWith('event.') && prev && prev.state !== st.state && !OFFLINE.includes(st.state)) {
      const type = st.attributes.event_type;
      for (const b of s.buttons) {
        if (b.entity_id !== id || b.event_type !== type) continue;
        this.#act(b, 'button');
      }
    }
    // Virtual buttons: the condition becomes true (it was false, or there was no state before), then the extra checks.
    for (const t of s.triggers) {
      if (t.when.entity_id !== id || !condHolds(t.when, st.state) || (prev && condHolds(t.when, prev.state))) continue;
      if (this.#extraOk(t)) this.#act(t, 'trigger');
    }
    if (id.startsWith('vacuum.')) this.#vacuumCheck(id);
    const cam = this.#cameraTriggers.get(id);
    if (cam && st.state === 'on' && prev?.state !== 'on') this.#d.broadcast('camera_alert', { entity_id: cam });
  }

  /** Another entity's state and the time window of a virtual button, at the moment it fires. */
  #extraOk(t: Trigger): boolean {
    if (t.and && !condHolds(t.and, this.#d.ha?.states.get(t.and.entity_id)?.state)) return false;
    if (t.from && t.to) {
      // "HH:MM" in the family's time zone (en-GB: 24 h with leading zeros; a machine key, never shown).
      const hm = new Intl.DateTimeFormat('en-GB', { timeZone: this.#s.time_zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(this.#d.now());
      if (!inWindow(hm, t.from, t.to)) return false;
    }
    return true;
  }

  /** What a physical or virtual button does; nothing for a module that is turned off. */
  #act(b: Pick<ButtonAction, 'action' | 'chore_id' | 'member_id' | 'camera_id'>, how: string): void {
    const s = this.#s;
    if (b.action === 'chore') {
      if (s.modules.family && b.chore_id && b.member_id) this.#tick(b.chore_id, b.member_id, how);
    } else if (b.action === 'nvr') {
      if (s.modules.nvr && s.nvr_cameras.length) this.#d.broadcast('wall', { action: 'nvr', camera: b.camera_id ?? null });
    } else if (b.action === 'frame') {
      if (s.frame_enabled) this.#d.broadcast('wall', { action: 'frame' });
    } else this.#d.broadcast('wall', { action: b.action });
  }

  #tick(choreId: number, memberId: number, how: string): void {
    try {
      completeChore(this.#d.db, choreId, memberId, this.#day());
      this.#d.broadcast('family', {});
      this.#d.familyChanged();
      this.#d.log.info('chore ticked', { how, chore: choreId });
    } catch (e) {
      // Not this member's chore today, already done, or gone: nothing to do.
      if (!(e instanceof FamilyError)) this.#d.log.warn('auto tick failed', { chore: choreId });
    }
  }

  #vacuumCheck(id: string): void {
    const st = this.#d.ha?.states.get(id);
    const err = (v: unknown) => typeof v === 'string' && v.trim() && !/^(no[_ ]?error|none|ok|normal|no[_ ]?warning|-)$/i.test(v.trim());
    const a = st?.attributes ?? {};
    const problem = err(a.error) ? String(a.error) : err(a.low_water_warning) ? String(a.low_water_warning) : null;
    if (problem && st && !OFFLINE.includes(st.state)) this.#d.alerts?.raise(`vacuum:${id}`, `${this.#name(id)}: ${problem.replace(/_/g, ' ').slice(0, 60)}`, 'warning', false);
    else this.#d.alerts?.clear(`vacuum:${id}`);
  }

  /** A tick waits for a parent: tell the chosen parent phones. SECURITY: fixed text, services from the settings only. */
  notifyPending(choreTitle: string): void {
    const ha = this.#d.ha;
    if (!ha?.connected) return;
    for (const svc of this.#s.notify_approvals) {
      // COMPLIANCE: only the chore title (no child name) leaves Family Hub, to the parents' own HA app.
      void ha.callService('notify', svc, { title: 'Family Hub', message: `${words[this.#lang()].pending}: ${choreTitle.slice(0, 60)}` })
        .catch(() => this.#d.log.warn('notify failed', { service: 'notify.mobile_app' }));
    }
  }

  /** Wrong PINs started a lock: tell the parents (HA notification + the chosen phones). Fixed text. */
  notifyLockout(address: string, minutes: number): void {
    const ha = this.#d.ha;
    if (!ha?.connected) return;
    const message = words[this.#lang()].lockout(address, minutes);
    const warn = (): void => this.#d.log.warn('lockout notice failed');
    void ha.callService('persistent_notification', 'create', { notification_id: 'family_hub_pin_lock', title: 'Family Hub', message }).catch(warn);
    for (const svc of this.#s.notify_approvals) void ha.callService('notify', svc, { title: 'Family Hub', message }).catch(warn);
  }

  /** Opens a valve for `minutes` (1-60), then closes it. SECURITY: never open-ended; callers check it is bound. */
  async openValve(id: string, minutes: number): Promise<void> {
    const ha = this.#d.ha!;
    clearTimeout(this.#valves.get(id));
    await ha.callService('valve', 'open_valve', {}, id);
    this.#valves.set(id, setTimeout(() => {
      this.#valves.delete(id);
      void ha.callService('valve', 'close_valve', {}, id).catch(() => this.#d.log.warn('valve close failed', { entity: id }));
    }, minutes * 60_000));
    this.#d.log.info('valve opened', { entity: id, minutes });
  }

  async closeValve(id: string): Promise<void> {
    clearTimeout(this.#valves.get(id));
    this.#valves.delete(id);
    await this.#d.ha!.callService('valve', 'close_valve', {}, id);
  }

}
