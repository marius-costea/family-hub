import { createHash, randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { cleanLabel, listBindings } from '../bindings.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { CAL_CREATE, CAL_UPDATE, listCalendarLinks, targetCalendar, validateEvent } from '../agenda.ts';
import { familyHubTags } from '../ha/calendar.ts';
import { listGroups } from '../groups.ts';
import { HaCalendar } from '../ha/calendar.ts';
import type { HaClient, HaState } from '../ha/client.ts';
import { readSettings } from '../settings.ts';
import { hardDeniedName, hardDeniedEntityMetadata, safetyClassAllowsControl } from './policy.ts';
import { recordMcpAudit, type McpPrincipal, type McpScope } from './credentials.ts';

export interface McpToolDeps {
  db: Db; config: Config; ha: HaClient | null; principal: McpPrincipal; now?: () => Date; onBindingsChanged?: () => void;
}
const TEMP_UNITS = new Set(['°C', '°F', 'K', 'C', 'F']);
const HVAC_MODES = new Set(['off', 'heat', 'cool', 'auto', 'heat_cool', 'dry', 'fan_only']);
const VACUUM_STATES = new Set(['cleaning', 'docked', 'idle', 'paused', 'returning', 'error', 'unavailable', 'unknown']);
const PLAYBACK_STATES = new Set(['playing', 'paused', 'idle', 'off', 'unavailable', 'unknown']);

/** Writes (lists and calendar together) per client per minute. */
const TODO_WRITE_LIMIT = 10;
const MAX_PENDING_PROPOSALS = 10;
const TODO_WRITE_WINDOW_MS = 60_000;
const todoWriteBuckets = new Map<string, { started: number; count: number }>();
function allowTodoWrite(principalId: string, now: number): boolean {
  let bucket = todoWriteBuckets.get(principalId);
  if (!bucket || now - bucket.started >= TODO_WRITE_WINDOW_MS) {
    bucket = { started: now, count: 0 };
    todoWriteBuckets.set(principalId, bucket);
  }
  if (bucket.count >= TODO_WRITE_LIMIT) return false;
  bucket.count++;
  if (todoWriteBuckets.size > 512) {
    for (const [id, value] of todoWriteBuckets) if (now - value.started >= TODO_WRITE_WINDOW_MS) todoWriteBuckets.delete(id);
  }
  return true;
}
/** One MCP server is built per request, so budgets live at module level. */
const CONTROL_LIMIT = 8;
const controlBuckets = new Map<string, { started: number; count: number }>();
function controlAllowed(id: string, now: number): boolean {
  let b = controlBuckets.get(id);
  if (!b || now - b.started >= 60_000) { b = { started: now, count: 0 }; controlBuckets.set(id, b); }
  if (b.count >= CONTROL_LIMIT) return false;
  b.count++;
  if (controlBuckets.size > 512) for (const [key, value] of controlBuckets) if (now - value.started >= 60_000) controlBuckets.delete(key);
  return true;
}
/** A page holds up to 150 widgets and a reorder must list them all. */
const MAX_PROPOSAL_CHANGES = 150;
/** The SDK counts every value: a full proposal is 150 changes with up to 7 fields each. */
const MAX_TOOL_INPUT_ELEMENTS = 2000;
function finiteNumber(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value); return Number.isFinite(n) ? n : null;
}
function opaqueRef(principalId: string, kind: string, id: number): string {
  return createHash('sha256').update('family-hub:mcp:opaque-ref:v1\0').update(principalId).update('\0').update(kind).update('\0').update(String(id)).digest('base64url').slice(0, 22);
}
function sensorProjection(state: HaState): { category: 'temperature' | 'humidity'; value: number; unit: string } | null {
  if (!state.entity_id.startsWith('sensor.')) return null;
  const dc = state.attributes.device_class, unit = state.attributes.unit_of_measurement, value = finiteNumber(state.state);
  if (value === null || typeof unit !== 'string') return null;
  if (dc === 'temperature' && TEMP_UNITS.has(unit)) return { category: 'temperature', value, unit };
  if (dc === 'humidity' && unit === '%') return { category: 'humidity', value, unit };
  return null;
}
function hardDenied(binding: ReturnType<typeof listBindings>[number], state: HaState): boolean {
  return hardDeniedName(binding.entity_id, binding.label, state.attributes.friendly_name) || hardDeniedEntityMetadata(state.attributes);
}
function projectDevice(binding: ReturnType<typeof listBindings>[number], state: HaState, principalId: string, allowed: readonly string[]): Record<string, unknown> | null {
  const domain = binding.entity_id.split('.')[0] ?? '';
  if (hardDenied(binding, state)) return null;
  const ref = opaqueRef(principalId, 'binding', binding.id);
  if (domain === 'sensor') {
    const sensor = sensorProjection(state);
    return sensor ? { ref, category: sensor.category, value: sensor.value, unit: sensor.unit } : null;
  }
  if (!allowed.includes(domain)) return null;
  const label = binding.label ? { label: binding.label } : {};
  if (domain === 'light' || domain === 'switch') return { ref, category: domain, ...label, state: state.state === 'on' ? 'on' : state.state === 'off' ? 'off' : 'unknown' };
  if (domain === 'climate') return {
    ref, category: domain, ...label,
    mode: HVAC_MODES.has(state.state) ? state.state : 'unknown',
    currentTemperature: finiteNumber(state.attributes.current_temperature),
    targetTemperature: finiteNumber(state.attributes.temperature),
  };
  if (domain === 'vacuum') return { ref, category: domain, ...label, status: VACUUM_STATES.has(state.state) ? state.state : 'unknown' };
  if (domain === 'media_player') return { ref, category: domain, ...label, playbackState: PLAYBACK_STATES.has(state.state) ? state.state : 'unknown' };
  return null;
}
function addReadTool(server: McpServer, db: Db, principal: McpPrincipal, scope: McpScope, name: string, description: string, run: () => Promise<unknown> | unknown): void {
  if (!principal.scopes.includes(scope)) return;
  server.registerTool(name, { description, inputSchema: z.object({}).strict(), annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true } }, async () => {
    if (!principal.scopes.includes(scope)) throw new Error('not_authorized');
    try {
      const result = await run();
      recordMcpAudit(db, principal.id, name, scope, 'success');
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch {
      try { recordMcpAudit(db, principal.id, name, scope, 'error'); } catch { /* fail closed without leaking data */ }
      throw new Error('temporarily_unavailable');
    }
  });
}
function bindingsForProposal(db: Db, id: number): ReturnType<typeof listBindings>[number] | null { return listBindings(db).find((b) => b.id === id) ?? null; }
function calendarEventRef(principalId: string, calendar: string, uid: string, recurrenceId: string | null): string {
  return createHash('sha256').update('family-hub:mcp:event-ref:v1\\0').update(principalId).update('\\0').update(calendar).update('\\0').update(uid).update('\\0').update(recurrenceId ?? '').digest('base64url').slice(0, 22);
}
function todoEntity(ha: HaClient, settings: ReturnType<typeof readSettings>, kind: 'shopping' | 'note' | 'quote'): string | null {
  const selected = kind === 'shopping' ? settings.todo_shopping : kind === 'note' ? settings.todo_notes : settings.todo_quotes;
  if (selected) return ha.states.has(selected) && selected.startsWith('todo.') ? selected : null;
  const defaults = { shopping: 'todo.shopping_list', note: 'todo.notite', quote: 'todo.gandul_zilei' };
  if (ha.states.has(defaults[kind])) return defaults[kind];
  const aliases = { shopping: ['shopping list', 'lista de cumparaturi', 'cumparaturi'], note: ['notite', 'notes'], quote: ['gandul zilei', 'thought of the day'] };
  const fold = (v: string): string => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  for (const state of ha.states.values()) {
    if (!state.entity_id.startsWith('todo.')) continue;
    const name = typeof state.attributes.friendly_name === 'string' ? fold(state.attributes.friendly_name) : '';
    if (aliases[kind].includes(name)) return state.entity_id;
  }
  return null;
}
export function createMcpServer(deps: McpToolDeps): McpServer {
  const { db, config, ha, principal } = deps;
  const server = new McpServer({ name: 'family-hub', version: process.env.FH_VERSION || 'dev' }, { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS });

  addReadTool(server, db, principal, 'agenda:read', 'get_family_agenda',
    'Read the next 14 days of linked Family Hub calendar events. Returns event title and time only; no description, location, attendee, calendar or member identifiers.',
    async () => {
      if (!ha?.connected || !config.ha.restUrl) return { available: false, events: [] };
      const calendar = new HaCalendar(ha, config.ha.restUrl, config.ha.token), links = listCalendarLinks(db);
      if (!links.length) return { available: true, events: [] };
      const now = deps.now?.() ?? new Date(), tz = readSettings(db).time_zone || 'UTC';
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
      const from = new Date(Date.parse(day + 'T00:00:00Z') - 14 * 60 * 60 * 1000), to = new Date(from.getTime() + 15 * 86_400_000);
      const results = await Promise.all(links.map((link) => calendar.list(link.entity_id, from, to).catch(() => null)));
      const events = results.flatMap((list) => list ?? []).filter((event) => {
        const end = Date.parse(event.end); return Number.isFinite(end) && end > now.getTime();
      }).map((event) => ({ ref: event.uid ? calendarEventRef(principal.id, event.calendar, event.uid, event.recurrence_id) : null, title: event.summary.slice(0, 200), start: event.start, end: event.end, allDay: event.all_day }))
        .sort((a, b) => Date.parse(a.start) - Date.parse(b.start)).slice(0, 100);
      return { available: true, calendarsAvailable: results.every((list) => list !== null), events };
    });

  if (principal.scopes.includes('lists:write')) {
    server.registerTool('add_shopping_item', {
      description: 'Add one item to the administrator-selected Family Hub shopping list. The tool cannot read list contents, choose another list, edit or delete items, or perform bulk operations. Returns only whether the item was added.',
      inputSchema: z.object({
        item: z.string().trim().min(1).max(120).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'invalid_item'),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    }, async ({ item }) => {
      if (!principal.scopes.includes('lists:write')) throw new Error('not_authorized');
      try {
        const now = deps.now?.().getTime() ?? Date.now();
        if (!allowTodoWrite(principal.id, now)) throw new Error('rate_limited');
        if (!ha?.connected) throw new Error('todo_unavailable');
        const entity = todoEntity(ha, readSettings(db), 'shopping');
        if (!entity) throw new Error('todo_unavailable');
        const state = ha.states.get(entity);
        if (!state || !(Number(state.attributes.supported_features ?? 0) & 1)) throw new Error('todo_not_supported');
        const current = await ha.todoCommand('todo/item/list', { entity_id: entity }) as { items?: unknown };
        if (!Array.isArray(current?.items)) throw new Error('todo_unavailable');
        if (current.items.length >= 200) throw new Error('todo_full');
        await ha.callService('todo', 'add_item', { item }, entity);
        recordMcpAudit(db, principal.id, 'add_shopping_item', 'lists:write', 'success', deps.now?.() ?? new Date());
        return { content: [{ type: 'text', text: JSON.stringify({ added: true, list: 'shopping' }) }] };
      } catch {
        try { recordMcpAudit(db, principal.id, 'add_shopping_item', 'lists:write', 'error'); } catch { /* do not leak household data */ }
        throw new Error('temporarily_unavailable');
      }
    });
  }

  if (principal.scopes.includes('lists:write')) {
    server.registerTool('add_family_note', {
      description: 'Add one short note to the administrator-selected Family Hub notes list. The tool cannot read existing notes, choose another list, edit or delete notes, or perform bulk operations.',
      inputSchema: z.object({
        item: z.string().trim().min(1).max(120).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'invalid_item'),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    }, async ({ item }) => {
      if (!principal.scopes.includes('lists:write')) throw new Error('not_authorized');
      try {
        const now = deps.now?.().getTime() ?? Date.now();
        if (!allowTodoWrite(principal.id, now)) throw new Error('rate_limited');
        if (!ha?.connected) throw new Error('todo_unavailable');
        const entity = todoEntity(ha, readSettings(db), 'note');
        if (!entity) throw new Error('todo_unavailable');
        const state = ha.states.get(entity);
        if (!state || !(Number(state.attributes.supported_features ?? 0) & 1)) throw new Error('todo_not_supported');
        const current = await ha.todoCommand('todo/item/list', { entity_id: entity }) as { items?: unknown };
        if (!Array.isArray(current?.items)) throw new Error('todo_unavailable');
        if (current.items.length >= 200) throw new Error('todo_full');
        await ha.callService('todo', 'add_item', { item }, entity);
        recordMcpAudit(db, principal.id, 'add_family_note', 'lists:write', 'success', deps.now?.() ?? new Date());
        return { content: [{ type: 'text', text: JSON.stringify({ added: true, list: 'notes' }) }] };
      } catch {
        try { recordMcpAudit(db, principal.id, 'add_family_note', 'lists:write', 'error'); } catch { /* metadata only */ }
        throw new Error('temporarily_unavailable');
      }
    });
  }

  addReadTool(server, db, principal, 'lists:read', 'get_todo_overview',
    'Read counts for the Family Hub shopping, notes and (when enabled) quote lists. Item text, due dates, UIDs and list entity IDs are never returned.',
    async () => {
      if (!ha?.connected) return { available: false, lists: [] };
      const settings = readSettings(db), kinds: Array<'shopping' | 'note' | 'quote'> = settings.quote_enabled ? ['shopping', 'note', 'quote'] : ['shopping', 'note'];
      const lists = await Promise.all(kinds.map(async (kind) => {
        const entity = todoEntity(ha, settings, kind);
        if (!entity) return { kind, available: false, total: 0, open: 0, completed: 0 };
        try {
          const result = await ha.todoCommand('todo/item/list', { entity_id: entity }) as { items?: unknown };
          const items = Array.isArray(result?.items) ? result.items.slice(0, 200) as Array<Record<string, unknown>> : [];
          const completed = items.filter((item) => item.status === 'completed').length;
          return { kind, available: true, total: items.length, open: items.length - completed, completed };
        } catch { return { kind, available: false, total: 0, open: 0, completed: 0 }; }
      }));
      return { available: true, lists };
    });

  addReadTool(server, db, principal, 'dashboard:read', 'get_dashboard_structure',
    'Read a privacy-preserving summary of the existing Family Hub dashboard. Returns opaque refs, group/widget order and visibility, sizes and broad eligible categories; no entity IDs, room names, internal IDs or raw states.',
    () => {
      const bindings = listBindings(db);
      const eligible = (b: typeof bindings[number]): boolean => {
        const state = ha?.states.get(b.entity_id);
        if (!state || hardDenied(b, state)) return false;
        const domain = b.entity_id.split('.')[0] ?? '';
        if (domain === 'sensor') { const state = ha?.states.get(b.entity_id); return !!state && !!sensorProjection(state); }
        return config.mcp.dashboardAllowedDomains.includes(domain);
      };
      const categories = (items: typeof bindings): string[] => [...new Set(items.filter(eligible).map((b) => {
        const domain = b.entity_id.split('.')[0] ?? '';
        return domain === 'sensor' ? sensorProjection(ha!.states.get(b.entity_id)!)!.category : domain;
      }))].sort();
      const groupRefs = new Map(listGroups(db).map((g) => ['g' + g.id, opaqueRef(principal.id, 'group', g.id)]));
      const groups = listGroups(db).map((g) => {
        const items = bindings.filter((b) => b.page === 'g' + g.id && eligible(b));
        return { ref: groupRefs.get('g' + g.id), style: g.style, order: g.sort_order, hidden: g.hidden, itemCount: items.length, categories: categories(items) };
      });
      const mainItems = bindings.filter((b) => b.page === 'main' && eligible(b));
      const visibleBindings = bindings.filter(eligible).slice(0, 150).map((b) => { const domain = b.entity_id.split('.')[0] ?? ''; const state = ha!.states.get(b.entity_id)!; return { ref: opaqueRef(principal.id, 'binding', b.id), category: domain === 'sensor' ? sensorProjection(state)!.category : domain, page_ref: opaqueRef(principal.id, 'page', b.page), group_ref: groupRefs.get(b.page) ?? null, size: b.size, order: b.sort_order, hidden: b.hidden }; });
      return { main: { itemCount: mainItems.length, categories: categories(mainItems) }, groups, bindings: visibleBindings };
    });

  addReadTool(server, db, principal, 'devices:read', 'get_device_states',
    'Read normalized current states from administrator-configured Family Hub bindings (the read-approval boundary) only. The separate per-binding MCP approval is required for control, not reading. Supports allowlisted lights, switches, climate, vacuum, media playback state, and temperature/humidity sensors. Never returns Home Assistant entity IDs or raw attributes.',
    () => {
      if (!ha?.connected) return { available: false, devices: [] };
      const devices = listBindings(db).flatMap((b) => {
        const state = ha.states.get(b.entity_id);
        if (!state) return [];
        const projection = projectDevice(b, state, principal.id, config.mcp.dashboardAllowedDomains);
        return projection ? [projection] : [];
      }).slice(0, 150);
      return { available: true, devices };
    });

  addReadTool(server, db, principal, 'home:read', 'get_system_health',
    'Read coarse Family Hub service health only. Does not expose hostnames, addresses, configuration, logs, tokens or household data.',
    () => ({ familyHub: 'ok', homeAssistant: ha?.connected ? 'connected' : 'disconnected' }));

  // Calendar creation is deliberately family-wide: MCP cannot choose a member calendar or attach
  // descriptions, locations, attendees, or arbitrary tags.
  if (principal.scopes.includes('agenda:write')) {
    server.registerTool('create_calendar_event', {
      description: 'Create one family-wide event in the administrator-linked shared calendar. Only title and times are accepted; no location, description, attendees, or member routing.',
      inputSchema: z.object({
        summary: z.string().trim().min(1).max(100).refine((v) => !/[\u0000-\u001f\u007f]/.test(v)),
        all_day: z.boolean(),
        start: z.string().min(10).max(32),
        end: z.string().min(10).max(32),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    }, async (input) => {
      try {
        if (!allowTodoWrite(principal.id, deps.now?.().getTime() ?? Date.now())) throw new Error('rate_limited');
        if (!ha?.connected || !config.ha.restUrl) throw new Error('unavailable');
        const validated = validateEvent(input, readSettings(db).time_zone || 'UTC');
        if (!validated.ok) throw new Error('invalid_event');
        const calendar = new HaCalendar(ha, config.ha.restUrl, config.ha.token);
        const target = targetCalendar(listCalendarLinks(db), null, (id) => (calendar.features(id) & CAL_CREATE) !== 0);
        if (!target) throw new Error('no_shared_calendar');
        await calendar.create(target.entity_id, validated.value);
        recordMcpAudit(db, principal.id, 'create_calendar_event', 'agenda:write', 'success', deps.now?.() ?? new Date());
        return { content: [{ type: 'text', text: JSON.stringify({ created: true, calendar: 'family' }) }] };
      } catch {
        try { recordMcpAudit(db, principal.id, 'create_calendar_event', 'agenda:write', 'error'); } catch { /* metadata only */ }
        throw new Error('temporarily_unavailable');
      }
    });
  }

  if (principal.scopes.includes('agenda:write')) {
    server.registerTool('update_calendar_event', {
      description: 'Update the title or time of an event returned by get_family_agenda. Only linked calendar events in the upcoming 14-day window can be updated; member tags are preserved server-side.',
      inputSchema: z.object({
        ref: z.string().min(20).max(32),
        summary: z.string().trim().min(1).max(100).refine((v) => !/[\u0000-\u001f\u007f]/.test(v)),
        all_day: z.boolean(),
        start: z.string().min(10).max(32),
        end: z.string().min(10).max(32),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    }, async (input) => {
      try {
        if (!allowTodoWrite(principal.id, deps.now?.().getTime() ?? Date.now())) throw new Error('rate_limited');
        if (!ha?.connected || !config.ha.restUrl) throw new Error('unavailable');
        const validated = validateEvent(input, readSettings(db).time_zone || 'UTC');
        if (!validated.ok) throw new Error('invalid_event');
        const calendar = new HaCalendar(ha, config.ha.restUrl, config.ha.token);
        const links = listCalendarLinks(db), now = deps.now?.() ?? new Date();
        const tz = readSettings(db).time_zone || 'UTC';
        const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
        const from = new Date(Date.parse(day + 'T00:00:00Z') - 14 * 60 * 60 * 1000), to = new Date(from.getTime() + 15 * 86_400_000);
        const lists = await Promise.all(links.map((link) => calendar.list(link.entity_id, from, to).catch(() => [])));
        const event = lists.flat().find((item) => item.uid && calendarEventRef(principal.id, item.calendar, item.uid, item.recurrence_id) === input.ref);
        if (!event?.uid || !(calendar.features(event.calendar) & CAL_UPDATE)) throw new Error('event_not_editable');
        await calendar.update(event.calendar, event.uid, event.recurrence_id, {
          ...validated.value,
          description: familyHubTags(event.tag ?? null, event.countdown) ?? undefined,
        });
        recordMcpAudit(db, principal.id, 'update_calendar_event', 'agenda:write', 'success', now);
        return { content: [{ type: 'text', text: JSON.stringify({ updated: true }) }] };
      } catch {
        try { recordMcpAudit(db, principal.id, 'update_calendar_event', 'agenda:write', 'error'); } catch { /* metadata only */ }
        throw new Error('temporarily_unavailable');
      }
    });
  }

  // Dashboard proposals are intentionally limited to existing groups/bindings. No entity binding,
  // entity ID, widget action, data source, or raw HA state can be added or changed.
  const proposalRef = (id: string): string => createHash('sha256')
    .update('family-hub:mcp:proposal:v1\\0').update(principal.id).update('\\0').update(id)
    .digest('base64url').slice(0, 22);
  if (principal.scopes.includes('dashboard:write')) {
    server.registerTool('propose_dashboard_changes', {
      description: 'Propose layout-only changes to existing approved dashboard groups and bindings. Every proposal requires approval in the Family Hub Admin UI before it can be applied.',
      inputSchema: z.object({
        changes: z.array(z.object({
          ref: z.string().min(20).max(32),
          name: z.string().trim().min(1).max(40).optional(),
          style: z.enum(['tiles', 'icons']).optional(),
          label: z.string().trim().min(1).max(40).optional(),
          size: z.enum(['s', 'w', 'l']).nullable().optional(),
          hidden: z.boolean().optional(),
          order: z.number().int().min(0).max(149).optional(),
        }).strict()).min(1).max(MAX_PROPOSAL_CHANGES),
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    }, async ({ changes }) => {
      try {
        const groups = listGroups(db), bindings = listBindings(db);
        const normalized: Array<Record<string, unknown>> = [];
        for (const change of changes) {
          const group = groups.find((g) => opaqueRef(principal.id, 'group', g.id) === change.ref);
          if (group) {
            if (change.label !== undefined || change.size !== undefined || (change.name === undefined && change.style === undefined && change.hidden === undefined && change.order === undefined)) throw new Error('invalid_change');
            const safeName = change.name === undefined ? undefined : cleanLabel(change.name);
            if (change.name !== undefined && (safeName === undefined || safeName === null)) throw new Error('invalid_name');
            normalized.push({ kind: 'group', id: group.id, ...(safeName !== undefined ? { name: safeName } : {}), ...(change.style !== undefined ? { style: change.style } : {}), ...(change.hidden !== undefined ? { hidden: change.hidden } : {}), ...(change.order !== undefined ? { order: change.order } : {}) });
            continue;
          }
          const binding = bindings.find((b) => opaqueRef(principal.id, 'binding', b.id) === change.ref);
          if (!binding || change.name !== undefined || change.style !== undefined || (change.label === undefined && change.size === undefined && change.hidden === undefined && change.order === undefined)) throw new Error('invalid_change');
          const state = ha?.states.get(binding.entity_id);
          const domain = binding.entity_id.split('.')[0] ?? '';
          if (!state || hardDenied(binding, state) || (domain !== 'sensor' && !config.mcp.dashboardAllowedDomains.includes(domain)) || (domain === 'sensor' && !sensorProjection(state))) throw new Error('not_eligible');
          const safeLabel = change.label === undefined ? undefined : cleanLabel(change.label);
          if (change.label !== undefined && (safeLabel === undefined || safeLabel === null)) throw new Error('invalid_label');
          normalized.push({ kind: 'binding', id: binding.id, page: binding.page, ...(safeLabel !== undefined ? { label: safeLabel } : {}), ...(change.size !== undefined ? { size: change.size } : {}), ...(change.hidden !== undefined ? { hidden: change.hidden } : {}), ...(change.order !== undefined ? { order: change.order } : {}) });
        }
        const groupOrderChanges = normalized.filter((c) => c.kind === 'group' && c.order !== undefined);
        if (groupOrderChanges.length) {
          const current = listGroups(db);
          const ids = new Set(groupOrderChanges.map((c) => Number(c.id)));
          const orders = groupOrderChanges.map((c) => Number(c.order)).sort((a, b) => a - b);
          if (groupOrderChanges.length !== current.length || ids.size !== current.length || current.some((g) => !ids.has(g.id)) || orders.some((n, i) => n !== i)) throw new Error('incomplete_group_order');
        }
        const orderedPages = new Set(normalized.filter((c) => c.kind === 'binding' && c.order !== undefined).map((c) => String(c.page)));
        for (const page of orderedPages) {
          const current = bindings.filter((b) => b.page === page);
          const changesForPage = normalized.filter((c) => c.kind === 'binding' && c.page === page && c.order !== undefined);
          const ids = new Set(changesForPage.map((c) => Number(c.id)));
          const orders = changesForPage.map((c) => Number(c.order)).sort((a, b) => a - b);
          if (changesForPage.length !== current.length || ids.size !== current.length || current.some((b) => !ids.has(b.id)) || orders.some((n, i) => n !== i)) throw new Error('incomplete_binding_order');
        }
        const id = randomUUID(), now = deps.now?.() ?? new Date(), expires = new Date(now.getTime() + 15 * 60_000);
        db.prepare('DELETE FROM mcp_dashboard_proposals WHERE expires_at < ?').run(new Date(now.getTime() - 24 * 3_600_000).toISOString());
        const waiting = db.prepare(`SELECT COUNT(*) AS n FROM mcp_dashboard_proposals
          WHERE credential_id = ? AND status IN ('pending', 'approved') AND expires_at > ?`).get(principal.id, now.toISOString()) as { n: number };
        if (Number(waiting.n) >= MAX_PENDING_PROPOSALS) throw new Error('too_many_proposals');
        db.prepare('INSERT INTO mcp_dashboard_proposals (id, credential_id, proposal_json, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, principal.id, JSON.stringify({ changes: normalized }), 'pending', now.toISOString(), expires.toISOString());
        recordMcpAudit(db, principal.id, 'propose_dashboard_changes', 'dashboard:write', 'success', now);
        return { content: [{ type: 'text', text: JSON.stringify({ proposal: proposalRef(id), status: 'pending', expires_at: expires.toISOString(), change_count: normalized.length }) }] };
      } catch {
        try { recordMcpAudit(db, principal.id, 'propose_dashboard_changes', 'dashboard:write', 'error'); } catch { /* metadata only */ }
        throw new Error('invalid_or_unavailable');
      }
    });

    server.registerTool('get_dashboard_change', {
      description: 'Check whether one of this client’s dashboard proposals is pending, approved, rejected, applied, or expired. Does not return private dashboard data.',
      inputSchema: z.object({ proposal: z.string().min(20).max(32) }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    }, async ({ proposal }) => {
      const rows = db.prepare('SELECT id, status, expires_at FROM mcp_dashboard_proposals WHERE credential_id = ?')
        .all(principal.id) as Array<{ id: string; status: string; expires_at: string }>;
      const row = rows.find((r) => proposalRef(r.id) === proposal);
      if (!row) throw new Error('not_found');
      const status = ['pending', 'approved'].includes(row.status) && Date.parse(row.expires_at) <= (deps.now?.() ?? new Date()).getTime() ? 'expired' : row.status;
      recordMcpAudit(db, principal.id, 'get_dashboard_change', 'dashboard:write', 'success', deps.now?.() ?? new Date());
      return { content: [{ type: 'text', text: JSON.stringify({ status }) }] };
    });

    server.registerTool('apply_dashboard_changes', {
      description: 'Apply a dashboard proposal only after an administrator has approved it in the Family Hub Admin UI. Approval is short-lived and single-use.',
      inputSchema: z.object({ proposal: z.string().min(20).max(32) }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    }, async ({ proposal }) => {
      const rows = db.prepare('SELECT id, proposal_json, status, expires_at FROM mcp_dashboard_proposals WHERE credential_id = ?')
        .all(principal.id) as Array<{ id: string; proposal_json: string; status: string; expires_at: string }>;
      const row = rows.find((r) => proposalRef(r.id) === proposal);
      const now = deps.now?.() ?? new Date();
      if (!row || row.status !== 'approved' || Date.parse(row.expires_at) <= now.getTime()) throw new Error('approval_required');
      try {
        const parsed = JSON.parse(row.proposal_json) as { changes?: Array<Record<string, unknown>> };
        if (!Array.isArray(parsed.changes) || parsed.changes.length < 1 || parsed.changes.length > MAX_PROPOSAL_CHANGES) throw new Error('invalid_proposal');
        db.exec('BEGIN');
        for (const change of parsed.changes) {
          if (change.kind === 'group') {
            const id = Number(change.id);
            if (!listGroups(db).some((g) => g.id === id)) throw new Error('stale_proposal');
            const cur = listGroups(db).find((g) => g.id === id)!;
            db.prepare('UPDATE device_groups SET name = ?, style = ?, hidden = ?, sort_order = ? WHERE id = ?')
              .run(change.name ?? cur.name, change.style ?? cur.style, change.hidden === undefined ? (cur.hidden ? 1 : 0) : (change.hidden ? 1 : 0), change.order ?? cur.sort_order, id);
          } else if (change.kind === 'binding') {
            const id = Number(change.id);
            const cur = bindingsForProposal(db, id);
            if (!cur) throw new Error('stale_proposal');
            db.prepare('UPDATE ha_bindings SET label = ?, size = ?, hidden = ?, sort_order = ? WHERE id = ?')
              .run(change.label ?? cur.label, change.size !== undefined ? change.size : cur.size, change.hidden === undefined ? (cur.hidden ? 1 : 0) : (change.hidden ? 1 : 0), change.order ?? cur.sort_order, id);
          } else throw new Error('invalid_proposal');
        }
        db.prepare("UPDATE mcp_dashboard_proposals SET status = 'applied', applied_at = ? WHERE id = ? AND status = 'approved'")
          .run(now.toISOString(), row.id);
        db.exec('COMMIT');
        deps.onBindingsChanged?.();
        recordMcpAudit(db, principal.id, 'apply_dashboard_changes', 'dashboard:write', 'success', now);
        return { content: [{ type: 'text', text: JSON.stringify({ applied: true }) }] };
      } catch {
        try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
        try { recordMcpAudit(db, principal.id, 'apply_dashboard_changes', 'dashboard:write', 'error'); } catch { /* metadata only */ }
        throw new Error('temporarily_unavailable');
      }
    });
  }

  // Device control is available only when the token scope, deployment allowlist, and a separate
  // per-binding administrator approval all agree. The HA target is resolved server-side.
  const authorizedBinding = (ref: string, domain: string) => {
    if (!ha?.connected || !principal.scopes.includes('devices:control') || !config.mcp.deviceControlAllowedDomains.includes(domain)) return null;
    const binding = listBindings(db).find((b) => opaqueRef(principal.id, 'binding', b.id) === ref);
    if (!binding || binding.entity_id.split('.')[0] !== domain) return null;
    const state = ha.states.get(binding.entity_id);
    if (!state || hardDenied(binding, state)) return null;
    const approval = db.prepare('SELECT approved, climate_baseline, max_offset, safety_class FROM mcp_device_bindings WHERE binding_id = ?')
      .get(binding.id) as { approved: number; climate_baseline: number | null; max_offset: number; safety_class: string } | undefined;
    if (!approval || approval.approved !== 1 || !safetyClassAllowsControl(approval.safety_class, domain)) return null;
    return { binding, state, approval };
  };
  const registerControl = (name: string, domain: string, schema: z.ZodType, run: (entity: string, state: HaState, input: Record<string, unknown>, policy: { climate_baseline: number | null; max_offset: number }) => Promise<unknown>) => {
    if (!principal.scopes.includes('devices:control') || !config.mcp.deviceControlAllowedDomains.includes(domain)) return;
    server.registerTool(name, {
      description: 'Control one individually approved Family Hub binding using a fixed, purpose-built action. Raw Home Assistant entity IDs and arbitrary service data are never accepted.',
      inputSchema: schema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    }, async (input: Record<string, unknown>) => {
      try {
        if (!controlAllowed(principal.id, (deps.now?.() ?? new Date()).getTime())) throw new Error('rate_limited');
        const ref = typeof input.ref === 'string' ? input.ref : '';
        const authorized = authorizedBinding(ref, domain);
        if (!authorized) throw new Error('not_authorized');
        const result = await run(authorized.binding.entity_id, authorized.state, input, authorized.approval);
        recordMcpAudit(db, principal.id, name, 'devices:control', 'success', deps.now?.() ?? new Date());
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch {
        try { recordMcpAudit(db, principal.id, name, 'devices:control', 'error'); } catch { /* metadata only */ }
        throw new Error('temporarily_unavailable');
      }
    });
  };
  registerControl('set_light_state', 'light', z.object({ ref: z.string().min(20).max(32), state: z.enum(['on', 'off']), brightness: z.number().int().min(1).max(255).optional() }).strict(),
    async (entity, _state, input) => {
      const service = input.state === 'on' ? 'turn_on' : 'turn_off';
      await ha!.callService('light', service, service === 'turn_on' && input.brightness ? { brightness: input.brightness } : {}, entity);
      return { applied: true, category: 'light', state: input.state };
    });
  registerControl('set_switch_state', 'switch', z.object({ ref: z.string().min(20).max(32), state: z.enum(['on', 'off']) }).strict(),
    async (entity, _state, input) => {
      await ha!.callService('switch', input.state === 'on' ? 'turn_on' : 'turn_off', {}, entity);
      return { applied: true, category: 'switch', state: input.state };
    });
  registerControl('set_climate_target', 'climate', z.object({ ref: z.string().min(20).max(32), temperature: z.number().min(5).max(35) }).strict(),
    async (entity, state, input, policy) => {
      const baseline = policy.climate_baseline, offset = policy.max_offset;
      if (baseline === null || !Number.isFinite(baseline)) throw new Error('baseline_required');
      // Treat persisted policy and HA-reported limits as untrusted input. Never let NaN
      // make the range comparisons fail open, and do not silently clamp corrupt policy.
      if (!Number.isFinite(offset) || offset < 0 || offset > 4) throw new Error('invalid_climate_policy');
      const haMin = state.attributes.min_temp ?? 5;
      const haMax = state.attributes.max_temp ?? 35;
      if (typeof haMin !== 'number' || !Number.isFinite(haMin) || typeof haMax !== 'number' || !Number.isFinite(haMax)) {
        throw new Error('invalid_climate_limits');
      }
      const min = Math.max(5, haMin, baseline - offset);
      const max = Math.min(35, haMax, baseline + offset);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) throw new Error('invalid_climate_limits');
      const requested = typeof input.temperature === 'number' ? input.temperature : Number.NaN;
      if (!Number.isFinite(requested) || requested < min || requested > max) throw new Error('outside_comfort_band');
      await ha!.callService('climate', 'set_temperature', { temperature: requested }, entity);
      return { applied: true, category: 'climate', temperature: requested };
    });
  registerControl('set_vacuum_state', 'vacuum', z.object({ ref: z.string().min(20).max(32), action: z.enum(['start', 'pause', 'return']) }).strict(),
    async (entity, state, input) => {
      const features = Number(state.attributes.supported_features ?? 0);
      const map = { start: { bit: 8192, service: 'start' }, pause: { bit: 4, service: 'pause' }, return: { bit: 16, service: 'return_to_base' } } as const;
      const selected = map[input.action as keyof typeof map];
      if (!(features & selected.bit)) throw new Error('unsupported_action');
      await ha!.callService('vacuum', selected.service, {}, entity);
      return { applied: true, category: 'vacuum', action: input.action };
    });
  registerControl('set_media_player_state', 'media_player', z.object({ ref: z.string().min(20).max(32), action: z.enum(['play', 'pause', 'stop']) }).strict(),
    async (entity, state, input) => {
      const features = Number(state.attributes.supported_features ?? 0);
      const map = { play: { bit: 16384, service: 'media_play' }, pause: { bit: 1, service: 'media_pause' }, stop: { bit: 4096, service: 'media_stop' } } as const;
      const selected = map[input.action as keyof typeof map];
      if (!(features & selected.bit)) throw new Error('unsupported_action');
      await ha!.callService('media_player', selected.service, {}, entity);
      return { applied: true, category: 'media_player', action: input.action };
    });

  return server;
}
