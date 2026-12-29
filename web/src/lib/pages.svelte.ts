// Page tabs. Built-in pages come from the widget registry; the family can give them another
// name / icon and create their own pages (`p<n>`), which have no blocks of their own: only widgets added from the other
// pages (layout.add). Stored in the `page_info` setting.
// COMPLIANCE: page names are short free text typed by the family (tab titles); kept in the settings only.
// SECURITY: a UI shortcut; saving needs the admin session and the server validates names, ids and icons (settings.ts).
import {
  mdiBedOutline, mdiBookOpenVariant, mdiCalendarMonthOutline, mdiCameraOutline, mdiCarOutline, mdiCartOutline, mdiChartLine,
  mdiFlowerOutline, mdiGamepadVariantOutline, mdiGiftOutline, mdiHeartOutline, mdiHomeFloor0, mdiHomeFloor1, mdiHomeOutline, mdiLightbulb, mdiMusicNote, mdiNoteTextOutline,
  mdiPaw, mdiPineTree, mdiSchoolOutline, mdiSilverware, mdiSofaOutline, mdiSoccer, mdiStarOutline, mdiTelevisionClassic,
  mdiThermometer, mdiWashingMachine, mdiWeatherPartlyCloudy, mdiWrench,
} from '@mdi/js';
import { api } from './api';
import { showToast } from './dashboard.svelte';
import { t } from './i18n.svelte';
import { app, moduleOn, type ModuleId } from './store.svelte';
import { adventShown } from './advent.svelte';
import { WIDGETS, type WidgetDef } from '../widgets/registry';

/** Icons a page can have (monochrome, like the rest of the wall). Keys are stored; unknown keys fall back. */
export const PAGE_ICONS: Record<string, string> = {
  star: mdiStarOutline, calendar: mdiCalendarMonthOutline, note: mdiNoteTextOutline, home: mdiHomeOutline,
  'home-floor-0': mdiHomeFloor0, 'home-floor-1': mdiHomeFloor1,
  lightbulb: mdiLightbulb, cart: mdiCartOutline, heart: mdiHeartOutline, sofa: mdiSofaOutline, bed: mdiBedOutline,
  silverware: mdiSilverware, washer: mdiWashingMachine, flower: mdiFlowerOutline, tree: mdiPineTree, car: mdiCarOutline,
  school: mdiSchoolOutline, book: mdiBookOpenVariant, game: mdiGamepadVariantOutline, soccer: mdiSoccer, music: mdiMusicNote,
  tv: mdiTelevisionClassic, camera: mdiCameraOutline, paw: mdiPaw, chart: mdiChartLine, thermometer: mdiThermometer,
  weather: mdiWeatherPartlyCloudy, wrench: mdiWrench, gift: mdiGiftOutline,
};
const DEFAULT_ICON: Record<string, string> = { family: 'star', agenda: 'calendar', notes: 'note', home: 'home', advent: 'gift' };
export const MAX_CUSTOM_PAGES = 8;
export const NAME_MAX = 24;

export interface PageDef {
  id: string;
  /** The registry entry of a built-in page; null for a page the family created. */
  builtin: WidgetDef | null;
  title: string;
  icon: string;
  /** The page's own blocks (none on a custom page). */
  blocks: () => string[];
}

const info = (id: string) => app.settings.page_info.find((p) => p.id === id);
export const isCustom = (id: string): boolean => /^p[1-9]\d{0,5}$/.test(id);

export function pageTitle(id: string): string {
  const w = WIDGETS.find((x) => x.id === id);
  return info(id)?.name ?? (w ? t(w.titleKey) : id);
}
export function pageIconKey(id: string): string {
  const k = info(id)?.icon;
  return k && PAGE_ICONS[k] ? k : (DEFAULT_ICON[id] ?? 'star');
}
export const pageIconPath = (id: string): string => PAGE_ICONS[pageIconKey(id)]!;

/** Every page: built-in ones (registry order), then the custom ones (creation order). */
export function allPages(): PageDef[] {
  // A built-in page whose module is off is not offered at all.
  // The advent page also hides outside its season (auto); never when it is the only page left.
  const on = (id: string): boolean => (id === 'advent' ? adventShown() : moduleOn(id as ModuleId));
  const live = WIDGETS.filter((w) => on(w.id));
  const builtin = (live.length ? live : WIDGETS.filter((w) => moduleOn(w.id as ModuleId))).map((w) => ({ id: w.id, builtin: w, title: pageTitle(w.id), icon: pageIconKey(w.id), blocks: w.blocks }));
  const custom = app.settings.page_info.filter((p) => isCustom(p.id)).map((p) => ({ id: p.id, builtin: null, title: pageTitle(p.id), icon: pageIconKey(p.id), blocks: () => [] }));
  return [...builtin, ...custom];
}

async function save(page_info: typeof app.settings.page_info, extra: Record<string, unknown> = {}): Promise<boolean> {
  const before = app.settings.page_info;
  app.settings.page_info = page_info;
  try {
    const s = await api<typeof app.settings>('/settings', { method: 'PUT', body: { page_info, ...extra } });
    // The server prunes the layout / tab order of a deleted page: take its answer.
    app.settings.layout = s.layout;
    app.settings.pages_order = s.pages_order;
    return true;
  } catch {
    app.settings.page_info = before;
    showToast('admin.saveError');
    return false;
  }
}

/** A new page; returns its id (or null when it could not be saved). */
export async function createPage(name: string, icon: string): Promise<string | null> {
  const used = app.settings.page_info.filter((p) => isCustom(p.id)).map((p) => Number(p.id.slice(1)));
  if (used.length >= MAX_CUSTOM_PAGES) return null;
  const id = `p${Math.max(0, ...used) + 1}`;
  return (await save([...app.settings.page_info, { id, name: name.trim(), icon }])) ? id : null;
}

/** New name / icon; `name: null` on a built-in page = its normal name again. */
export async function updatePage(id: string, name: string | null, icon: string | null): Promise<boolean> {
  const rest = app.settings.page_info.filter((p) => p.id !== id);
  const entry = { id, name: name?.trim() || null, icon };
  // A built-in page back to its defaults needs no entry at all.
  const keep = isCustom(id) || entry.name !== null || entry.icon !== null;
  const at = app.settings.page_info.findIndex((p) => p.id === id);
  const next = keep ? (at < 0 ? [...rest, entry] : app.settings.page_info.map((p) => (p.id === id ? entry : p))) : rest;
  return save(next);
}

export async function deletePage(id: string): Promise<boolean> {
  if (!isCustom(id)) return false;
  return save(app.settings.page_info.filter((p) => p.id !== id));
}
