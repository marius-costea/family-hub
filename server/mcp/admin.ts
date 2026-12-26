import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Db } from '../db.ts';
import type { Config } from '../config.ts';
import type { HaClient } from '../ha/client.ts';
import { listBindings } from '../bindings.ts';
import { listGroups } from '../groups.ts';
import { HttpError, readJson, sendJson } from '../http-util.ts';
import { hardDeniedName, hardDeniedEntityMetadata, MCP_SAFETY_CLASSES, safetyClassAllowsControl } from './policy.ts';
import { createMcpCredential, listMcpCredentials, revokeMcpCredential } from './credentials.ts';

const COLLECTION = '/api/admin/mcp/credentials';
const ID_PATH = /^\/api\/admin\/mcp\/credentials\/([0-9a-f-]{36})$/i;

type RequireAdmin = (req: IncomingMessage) => void;

export function createMcpAdminRoute(db: Db, config: Config, ha: HaClient | null, requireAdmin: RequireAdmin, onBindingsChanged: () => void) {
  return async (req: IncomingMessage, res: ServerResponse, method: string, path: string): Promise<boolean> => {
    const match = ID_PATH.exec(path);
    const deviceCollection = path === '/api/admin/mcp/device-bindings';
    const devicePrefix = '/api/admin/mcp/device-bindings/';
    const deviceIdPath = path.startsWith(devicePrefix) ? path.slice(devicePrefix.length) : '';
    const deviceItem = deviceIdPath.length > 0 && [...deviceIdPath].every((char) => char >= '0' && char <= '9');
    const proposalCollection = path === '/api/admin/mcp/dashboard-proposals';
    const proposalPrefix = '/api/admin/mcp/dashboard-proposals/';
    const proposalParts = path.startsWith(proposalPrefix) ? path.slice(proposalPrefix.length).split('/') : [];
    const proposalItem = proposalParts.length === 2 && /^[0-9a-f-]{36}$/i.test(proposalParts[0]!) && ['approve', 'reject'].includes(proposalParts[1]!);
    const showPath = /^\/api\/admin\/mcp\/hidden\/(group|binding)\/(\d{1,15})$/.exec(path);
    const hiddenCollection = path === '/api/admin/mcp/hidden';
    if (!showPath && !hiddenCollection && path !== COLLECTION && !match && !deviceCollection && !deviceItem && !proposalCollection && !proposalItem) return false;
    requireAdmin(req);

    if (hiddenCollection && method === 'GET') {
      const groups = listGroups(db).filter((g) => g.hidden).map((g) => ({ kind: 'group', id: g.id, name: g.name }));
      const bindings = listBindings(db).filter((b) => b.hidden).map((b) => {
        const friendly = ha?.states.get(b.entity_id)?.attributes.friendly_name;
        return { kind: 'binding', id: b.id, name: b.label ?? (typeof friendly === 'string' ? friendly.slice(0, 80) : b.entity_id) };
      });
      sendJson(res, 200, { items: [...groups, ...bindings] });
      return true;
    }
    if (showPath && method === 'DELETE') {
      const table = showPath[1] === 'group' ? 'device_groups' : 'ha_bindings';
      const result = db.prepare(`UPDATE ${table} SET hidden = 0 WHERE id = ? AND hidden = 1`).run(Number(showPath[2]));
      if (Number(result.changes) !== 1) throw new HttpError(404, 'not_found');
      onBindingsChanged();
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (path === COLLECTION && method === 'GET') {
      sendJson(res, 200, { credentials: listMcpCredentials(db) });
      return true;
    }
    if (path === COLLECTION && method === 'POST') {
      const body = await readJson(req, 8 * 1024);
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'invalid_body');
      const input = body as Record<string, unknown>;
      if (Object.keys(input).some((key) => !['name', 'scopes', 'expires_at'].includes(key))) throw new HttpError(400, 'invalid_body');
      if ('expires_at' in input && input.expires_at !== null && typeof input.expires_at !== 'string') throw new HttpError(400, 'invalid_expiry');
      try {
        const created = createMcpCredential(db, input.name, input.scopes, input.expires_at as string | null | undefined);
        sendJson(res, 201, created);
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (['invalid_name', 'invalid_scopes', 'invalid_expiry'].includes(code)) throw new HttpError(400, code);
        if (code === 'credential_limit') throw new HttpError(409, code);
        throw error;
      }
      return true;
    }
    if (match && method === 'DELETE') {
      if (!revokeMcpCredential(db, match[1]!)) throw new HttpError(404, 'not_found');
      db.prepare('DELETE FROM mcp_dashboard_proposals WHERE credential_id = ?').run(match[1]!);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (path === '/api/admin/mcp/device-bindings' && method === 'GET') {
      const rows = db.prepare('SELECT binding_id, approved, climate_baseline, max_offset, safety_class FROM mcp_device_bindings').all() as Array<{ binding_id: number; approved: number; climate_baseline: number | null; max_offset: number; safety_class: string }>;
      const settings = new Map(rows.map((r) => [r.binding_id, r]));
      const bindings = listBindings(db).flatMap((b) => {
        const domain = b.entity_id.split('.')[0] ?? '';
        if (!config.mcp.deviceControlAllowedDomains.includes(domain) || !['light', 'switch', 'climate', 'vacuum', 'media_player'].includes(domain)) return [];
        const state = ha?.states.get(b.entity_id);
        if (!state || hardDeniedName(b.entity_id, b.label, state.attributes.friendly_name) || hardDeniedEntityMetadata(state.attributes)) return [];
        const row = settings.get(b.id);
        const safetyClass = row?.safety_class ?? 'unclassified';
        return [{ id: b.id, entity_id: b.entity_id, domain, label: b.label, safety_class: safetyClass, approved: row?.approved === 1 && safetyClassAllowsControl(safetyClass, domain), climate_baseline: row?.climate_baseline ?? null, max_offset: row?.max_offset ?? 3 }];
      });
      sendJson(res, 200, { bindings });
      return true;
    }
    const controlBinding = deviceItem ? deviceIdPath : null;
    if (controlBinding !== null && method === 'PUT') {
      const id = Number(controlBinding);
      const binding = listBindings(db).find((b) => b.id === id);
      if (!binding) throw new HttpError(404, 'not_found');
      const domain = binding.entity_id.split('.')[0] ?? '';
      if (!config.mcp.deviceControlAllowedDomains.includes(domain) || !['light', 'switch', 'climate', 'vacuum', 'media_player'].includes(domain)) throw new HttpError(403, 'domain_not_allowed');
      const state = ha?.states.get(binding.entity_id);
      if (!state || hardDeniedName(binding.entity_id, binding.label, state.attributes.friendly_name) || hardDeniedEntityMetadata(state.attributes)) throw new HttpError(403, 'not_eligible');
      const body = await readJson(req, 4096);
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'invalid_body');
      const input = body as Record<string, unknown>;
      if (Object.keys(input).some((k) => !['approved', 'climate_baseline', 'max_offset', 'safety_class'].includes(k)) || typeof input.approved !== 'boolean') throw new HttpError(400, 'invalid_body');
      const existing = db.prepare('SELECT safety_class FROM mcp_device_bindings WHERE binding_id = ?').get(id) as { safety_class: string } | undefined;
      const safetyClass = input.safety_class === undefined ? (existing?.safety_class ?? 'unclassified') : input.safety_class;
      if (typeof safetyClass !== 'string' || !(MCP_SAFETY_CLASSES as readonly string[]).includes(safetyClass)) throw new HttpError(400, 'invalid_safety_class');
      if (input.approved && !safetyClassAllowsControl(safetyClass, domain)) throw new HttpError(400, 'safety_class_required');
      const baseline = input.climate_baseline === undefined ? null : input.climate_baseline;
      const offset = input.max_offset === undefined ? 3 : input.max_offset;
      if (domain === 'climate' && input.approved && (typeof baseline !== 'number' || !Number.isFinite(baseline) || baseline < 5 || baseline > 35 || !Number.isInteger(baseline * 2))) throw new HttpError(400, 'climate_baseline_required');
      if (domain !== 'climate' && baseline !== null) throw new HttpError(400, 'invalid_climate_baseline');
      if (typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0 || offset > 4) throw new HttpError(400, 'invalid_max_offset');
      db.prepare(`INSERT INTO mcp_device_bindings (binding_id, approved, climate_baseline, max_offset, updated_at, safety_class)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(binding_id) DO UPDATE SET approved = excluded.approved,
        climate_baseline = excluded.climate_baseline, max_offset = excluded.max_offset, safety_class = excluded.safety_class, updated_at = excluded.updated_at`)
        .run(id, input.approved ? 1 : 0, domain === 'climate' ? baseline : null, offset, new Date().toISOString(), safetyClass);
      sendJson(res, 200, { ok: true, approved: input.approved });
      return true;
    }
    if (path === '/api/admin/mcp/dashboard-proposals' && method === 'GET') {
      const rows = db.prepare(`SELECT id, credential_id, proposal_json, status, created_at, expires_at
        FROM mcp_dashboard_proposals WHERE status IN ('pending', 'approved') ORDER BY created_at DESC LIMIT 50`).all() as Array<{ id: string; credential_id: string; proposal_json: string; status: string; created_at: string; expires_at: string }>;
      const groups = listGroups(db), bindings = listBindings(db);
      const proposals = rows.map((row) => {
        let changes: unknown[] = [];
        try {
          const parsed = JSON.parse(row.proposal_json) as { changes?: Array<Record<string, unknown>> };
          changes = (parsed.changes ?? []).map((change) => {
            if (change.kind === 'group') {
              const current = groups.find((g) => g.id === Number(change.id));
              return current ? { type: 'group', current_name: current.name, current_style: current.style, current_hidden: current.hidden, current_order: current.sort_order, name: change.name ?? current.name, style: change.style ?? current.style, hidden: change.hidden ?? current.hidden, order: change.order ?? current.sort_order } : { type: 'stale' };
            }
            const current = bindings.find((b) => b.id === Number(change.id));
            return current ? { type: 'binding', entity: current.entity_id, current_label: current.label, label: change.label ?? current.label, current_size: current.size, size: change.size !== undefined ? change.size : current.size, current_hidden: current.hidden, hidden: change.hidden ?? current.hidden, current_order: current.sort_order, order: change.order ?? current.sort_order } : { type: 'stale' };
          });
        } catch { changes = [{ type: 'invalid' }]; }
        return { id: row.id, credential_id: row.credential_id, status: Date.parse(row.expires_at) <= Date.now() && ['pending', 'approved'].includes(row.status) ? 'expired' : row.status, created_at: row.created_at, expires_at: row.expires_at, changes };
      });
      sendJson(res, 200, { proposals });
      return true;
    }
    const proposalAction = proposalItem ? proposalParts : null;
    if (proposalAction && method === 'POST') {
      const id = proposalAction[0]!, action = proposalAction[1]!;
      const row = db.prepare('SELECT status, expires_at FROM mcp_dashboard_proposals WHERE id = ?').get(id) as { status: string; expires_at: string } | undefined;
      if (!row) throw new HttpError(404, 'not_found');
      if (row.status !== 'pending' || Date.parse(row.expires_at) <= Date.now()) throw new HttpError(409, 'proposal_not_pending');
      const next = action === 'approve' ? 'approved' : 'rejected';
      db.prepare('UPDATE mcp_dashboard_proposals SET status = ?, approved_at = ? WHERE id = ? AND status = ?')
        .run(next, action === 'approve' ? new Date().toISOString() : null, id, 'pending');
      sendJson(res, 200, { ok: true, status: next });
      return true;
    }
    throw new HttpError(405, 'method_not_allowed');
  };
}
