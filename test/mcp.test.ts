import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb, migrate } from '../server/db.ts';
import { authenticateMcpCredential, createMcpCredential, listMcpCredentials, revokeMcpCredential } from '../server/mcp/credentials.ts';
import { createBackup, restoreBackup } from '../server/backup.ts';
import { setCalendarLinks } from '../server/agenda.ts';

function database() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

test('MCP credentials store only a hash and return the bearer token once', () => {
  const db = database();
  try {
    const created = createMcpCredential(db, 'ChatGPT', ['home:read', 'devices:read'], null, new Date('2026-12-26T10:00:00Z'));
    assert.match(created.token, /^fh_mcp_[A-Za-z0-9_-]{43}$/);
    const stored = db.prepare('SELECT token_hash, scopes_json FROM mcp_credentials WHERE id = ?').get(created.id) as { token_hash: string; scopes_json: string };
    assert.notEqual(stored.token_hash, created.token);
    assert.equal(stored.token_hash.length, 64);
    assert.deepEqual(JSON.parse(stored.scopes_json), ['home:read', 'devices:read']);
    assert.equal(authenticateMcpCredential(db, created.token, 'devices:read', new Date('2026-12-26T10:01:00Z'))?.id, created.id);
    assert.equal(authenticateMcpCredential(db, created.token, 'agenda:read'), null);
    assert.equal(listMcpCredentials(db)[0]?.name, 'ChatGPT');
    assert.equal(Date.parse(created.expires_at!), Date.parse('2027-03-26T10:00:00.000Z'));
    assert.equal(listMcpCredentials(db)[0] && 'token' in listMcpCredentials(db)[0]!, false);
  } finally { db.close(); }
});

test('MCP credentials reject invalid scopes, duplicate scopes and invalid expiry', () => {
  const db = database();
  try {
    assert.throws(() => createMcpCredential(db, 'AI', ['admin'], null), /invalid_scopes/);
    assert.throws(() => createMcpCredential(db, 'AI', ['home:read', 'home:read'], null), /invalid_scopes/);
    assert.throws(() => createMcpCredential(db, 'AI', ['home:read'], 'not-a-date'), /invalid_expiry/);
    assert.throws(() => createMcpCredential(db, 'AI', ['home:read'], ''), /invalid_expiry/);
    assert.throws(() => createMcpCredential(db, 'AI', ['home:read'], '2026-12-25T00:00:00Z', new Date('2026-12-26T00:00:00Z')), /invalid_expiry/);
    assert.throws(() => createMcpCredential(db, '   ', ['home:read']), /invalid_name/);
    assert.throws(() => createMcpCredential(db, 'AI', ['home:read'], '2028-01-01T00:00:00Z', new Date('2026-12-26T00:00:00Z')), /invalid_expiry/);
  } finally { db.close(); }
});

test('MCP credentials expire and revocation takes effect immediately', () => {
  const db = database();
  try {
    const created = createMcpCredential(db, 'AI', ['home:read'], '2026-12-27T00:00:00Z', new Date('2026-12-26T00:00:00Z'));
    assert.equal(authenticateMcpCredential(db, created.token, undefined, new Date('2026-12-27T00:00:00Z')), null);
    assert.equal(revokeMcpCredential(db, created.id, new Date('2026-12-26T12:00:00Z')), true);
    assert.equal(authenticateMcpCredential(db, created.token), null);
    assert.equal(revokeMcpCredential(db, created.id), false);
  } finally { db.close(); }
});

test('restoring a Family Hub backup revokes MCP credentials and never exports them', () => {
  const db = database();
  const dir = mkdtempSync(join(tmpdir(), 'family-hub-mcp-'));
  try {
    const created = createMcpCredential(db, 'AI', ['home:read']);
    const backup = createBackup(db, dir);
    assert.equal(JSON.stringify(backup).includes(created.token), false);
    assert.equal(JSON.stringify(backup).includes('token_hash'), false);
    assert.equal(JSON.stringify(backup).includes('mcp_audit'), false);
    restoreBackup(db, dir, backup, new Date('2026-12-26T12:00:00Z'));
    assert.equal(authenticateMcpCredential(db, created.token), null);
    assert.ok(listMcpCredentials(db)[0]?.revoked_at);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { startStack } from './helpers.ts';
import { addBinding, listBindings, updateBinding } from '../server/bindings.ts';
import { createGroup } from '../server/groups.ts';

test('MCP safety-class migration revokes every legacy device-control approval', () => {
  const db = openDb(':memory:');
  try {
    migrate(db, 27);
    const binding = addBinding(db, 'main', 'switch.relay_01');
    db.prepare("INSERT INTO mcp_device_bindings (binding_id, approved, climate_baseline, max_offset, updated_at) VALUES (?, 1, NULL, 3, ?)").run(binding.id, new Date().toISOString());
    migrate(db);
    const row = db.prepare('SELECT approved, safety_class FROM mcp_device_bindings WHERE binding_id = ?').get(binding.id) as { approved: number; safety_class: string };
    assert.deepEqual({ ...row }, { approved: 0, safety_class: 'unclassified' });
  } finally { db.close(); }
});

function decodeRpc(text: string): any {
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : text);
}
async function mcpRpc(base: string, token: string, body: unknown, protocol?: string, origin?: string) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  };
  if (protocol) headers['mcp-protocol-version'] = protocol;
  if (origin) headers.origin = origin;
  const response = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await response.text();
  return { response, data: text ? decodeRpc(text) : null };
}
async function initializeMcp(base: string, token: string): Promise<string> {
  const { response, data } = await mcpRpc(base, token, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'family-hub-test', version: '1.0.0' } },
  });
  assert.equal(response.status, 200);
  assert.equal(data.error, undefined);
  return data.result.protocolVersion;
}

test('MCP endpoint is disabled by default and rejects missing or invalid bearer credentials', async () => {
  const s = await startStack();
  try {
    let response = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 404);
    s.config.mcp.enabled = true;
    response = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    response = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer invalid', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 401);
  } finally { await s.stop(); }
});

test('MCP requires TLS for direct clients and rejects cross-origin requests', async () => {
  const s = await startStack();
  try {
    s.config.mcp.enabled = true;
    const created = createMcpCredential(s.db, 'test', ['home:read']);
    s.config.trustIngress = false;
    let response = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${created.token}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 403);
    s.config.trustIngress = true;
    const result = await mcpRpc(s.base, created.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }, undefined, 'https://attacker.example');
    assert.equal(result.response.status, 403);
  } finally { await s.stop(); }
});

test('MCP Streamable HTTP exposes only tools covered by the individual token scopes', async () => {
  const s = await startStack();
  try {
    s.config.mcp.enabled = true;
    const home = createMcpCredential(s.db, 'health client', ['home:read']);
    const protocol = await initializeMcp(s.base, home.token);
    const listed = await mcpRpc(s.base, home.token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, protocol);
    assert.equal(listed.response.status, 200);
    const names = listed.data.result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(names, ['get_system_health']);
    const called = await mcpRpc(s.base, home.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_system_health', arguments: {} } }, protocol);
    assert.equal(called.response.status, 200);
    assert.equal(called.data.result.isError, undefined);
    const payload = JSON.parse(called.data.result.content[0].text);
    assert.equal(payload.familyHub, 'ok');
    assert.equal(payload.homeAssistant, 'connected');
    const audit = (s.db.prepare('SELECT tool_name, scope, outcome FROM mcp_audit').all() as Array<{ tool_name: string; scope: string; outcome: string }>).map((row) => ({ ...row }));
    assert.deepEqual(audit, [{ tool_name: 'get_system_health', scope: 'home:read', outcome: 'success' }]);
  } finally { await s.stop(); }
});

test('MCP list writes require lists:write and add only validated items to configured lists', async () => {
  const s = await startStack({ notesList: true });
  try {
    s.config.mcp.enabled = true;
    const readOnly = createMcpCredential(s.db, 'read only', ['lists:read']);
    const readProtocol = await initializeMcp(s.base, readOnly.token);
    const readTools = await mcpRpc(s.base, readOnly.token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, readProtocol);
    assert.deepEqual(readTools.data.result.tools.map((tool: { name: string }) => tool.name), ['get_todo_overview']);

    const writer = createMcpCredential(s.db, 'shopping writer', ['lists:write']);
    const protocol = await initializeMcp(s.base, writer.token);
    const listed = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, protocol);
    assert.deepEqual(listed.data.result.tools.map((tool: { name: string }) => tool.name), ['add_shopping_item', 'add_family_note']);

    const added = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'add_shopping_item', arguments: { item: 'Lapte' } },
    }, protocol);
    assert.equal(added.response.status, 200);
    assert.equal(added.data.result.isError, undefined);
    assert.deepEqual(JSON.parse(added.data.result.content[0].text), { added: true, list: 'shopping' });
    assert.deepEqual(s.fake.todos.get('todo.shopping_list')?.map((item) => item.summary), ['Lapte']);
    assert.equal(JSON.stringify(added.data).includes('Lapte'), false);

    const invalid = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'add_shopping_item', arguments: { item: '   ' } },
    }, protocol);
    assert.equal(invalid.response.status, 200);
    assert.equal(invalid.data.result.isError, true);
    assert.equal(s.fake.todos.get('todo.shopping_list')?.length, 1);

    const extra = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'add_shopping_item', arguments: { item: 'Pâine', entity_id: 'todo.notite' } },
    }, protocol);
    assert.equal(extra.data.result.isError, true);
    assert.equal(s.fake.todos.get('todo.notite')?.length ?? 0, 0);

    const noteWriter = createMcpCredential(s.db, 'notes writer', ['lists:write']);
    const notesProtocol = await initializeMcp(s.base, noteWriter.token);
    const note = await mcpRpc(s.base, noteWriter.token, {
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'add_family_note', arguments: { item: 'Programare dentist' } },
    }, notesProtocol);
    assert.equal(note.data.result.isError, undefined);
    assert.deepEqual(JSON.parse(note.data.result.content[0].text), { added: true, list: 'notes' });
    assert.ok(s.fake.todos.get('todo.notite')?.some((item) => item.summary === 'Programare dentist'));
    assert.equal(JSON.stringify(note.data).includes('Programare dentist'), false);

    const audit = (s.db.prepare('SELECT tool_name, scope, outcome FROM mcp_audit').all() as Array<{ tool_name: string; scope: string; outcome: string }>).map((row) => ({ ...row }));
    assert.ok(audit.some((row) => row.tool_name === 'add_shopping_item' && row.scope === 'lists:write' && row.outcome === 'success'));
    assert.equal(JSON.stringify(audit).includes('Lapte'), false);
  } finally { await s.stop(); }
});

test('MCP shopping-list writes enforce per-token rate and list-size limits', async () => {
  const s = await startStack();
  try {
    s.config.mcp.enabled = true;
    const writer = createMcpCredential(s.db, 'rate limited writer', ['lists:write']);
    const protocol = await initializeMcp(s.base, writer.token);
    const add = (id: number) => mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'add_shopping_item', arguments: { item: `Item ${id}` } },
    }, protocol);
    for (let i = 0; i < 10; i++) {
      const result = await add(20 + i);
      assert.equal(result.data.result.isError, undefined);
    }
    const limited = await add(31);
    assert.equal(limited.data.result.isError, true);
    assert.equal(s.fake.todos.get('todo.shopping_list')?.length, 10);

    const fullWriter = createMcpCredential(s.db, 'full list writer', ['lists:write']);
    const fullProtocol = await initializeMcp(s.base, fullWriter.token);
    s.fake.todos.set('todo.shopping_list', Array.from({ length: 200 }, (_, i) => ({
      uid: `existing-${i}`, summary: `Existing ${i}`, status: 'needs_action' as const,
    })));
    const full = await mcpRpc(s.base, fullWriter.token, {
      jsonrpc: '2.0', id: 40, method: 'tools/call',
      params: { name: 'add_shopping_item', arguments: { item: 'Nu mai adăuga' } },
    }, fullProtocol);
    assert.equal(full.data.result.isError, true);
    assert.equal(s.fake.todos.get('todo.shopping_list')?.length, 200);
  } finally { await s.stop(); }
});

test('MCP device projection exposes only administrator-configured bindings and omits sensitive state', async () => {
  const s = await startStack();
  try {
    s.config.mcp.enabled = true;
    addBinding(s.db, 'main', 'light.living');
    addBinding(s.db, 'main', 'sensor.outdoor_temperature');
    addBinding(s.db, 'main', 'sensor.pv_power');
    addBinding(s.db, 'main', 'media_player.kitchen_speaker');
    addBinding(s.db, 'main', 'switch.irrigation_pump');
    s.ha!.states.set('switch.irrigation_pump', { entity_id: 'switch.irrigation_pump', state: 'on', attributes: { friendly_name: 'Pompa irigație' } });
    const created = createMcpCredential(s.db, 'device reader', ['devices:read']);
    const protocol = await initializeMcp(s.base, created.token);
    const result = await mcpRpc(s.base, created.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_device_states', arguments: {} } }, protocol);
    assert.equal(result.response.status, 200);
    assert.equal(result.data.result.isError, undefined);
    const payload = JSON.parse(result.data.result.content[0].text);
    const serialized = JSON.stringify(payload);
    assert.equal(payload.available, true);
    assert.ok(payload.devices.some((d: any) => d.category === 'light' && d.state === 'off'));
    assert.equal(payload.devices.filter((d: any) => d.category === 'light').length, 1, 'an eligible HA light without a Family Hub binding must not be readable');
    assert.ok(payload.devices.some((d: any) => d.category === 'temperature' && d.value === 3.5 && d.unit === '°C'));
    assert.ok(!payload.devices.some((d: any) => d.category === 'power'));
    assert.ok(!serialized.includes('irrigation_pump'));
    assert.ok(!serialized.includes('Pompa irigație'));
    assert.ok(!serialized.includes('light.living'));
    assert.ok(!serialized.includes('sensor.outdoor_temperature'));
    assert.ok(!serialized.includes('media_title'));
    assert.ok(!serialized.includes('Radio'));
  } finally { await s.stop(); }
});

test('admin MCP credential API issues a one-time token, lists metadata and revokes immediately', async () => {
  const s = await startStack();
  try {
    const headers = { 'content-type': 'application/json', 'x-fh': '1' };
    let response = await fetch(`${s.base}/api/admin/mcp/credentials`, {
      method: 'POST', headers,
      body: JSON.stringify({ name: 'ChatGPT', scopes: ['home:read', 'devices:read'] }),
    });
    assert.equal(response.status, 201);
    const created = await response.json() as any;
    assert.match(created.token, /^fh_mcp_[A-Za-z0-9_-]{43}$/);
    response = await fetch(`${s.base}/api/admin/mcp/credentials`);
    assert.equal(response.status, 200);
    const listed = await response.json() as any;
    assert.equal(listed.credentials.length, 1);
    assert.equal(listed.credentials[0].name, 'ChatGPT');
    assert.equal('token' in listed.credentials[0], false);
    response = await fetch(`${s.base}/api/admin/mcp/credentials/${created.id}`, { method: 'DELETE', headers });
    assert.equal(response.status, 200);
    assert.equal(authenticateMcpCredential(s.db, created.token), null);
  } finally { await s.stop(); }
});

test('admin MCP credential API rejects unknown fields and write scopes', async () => {
  const s = await startStack();
  try {
    const headers = { 'content-type': 'application/json', 'x-fh': '1' };
    let response = await fetch(`${s.base}/api/admin/mcp/credentials`, {
      method: 'POST', headers, body: JSON.stringify({ name: 'AI', scopes: ['home:read'], admin: true }),
    });
    assert.equal(response.status, 400);
    response = await fetch(`${s.base}/api/admin/mcp/credentials`, {
      method: 'POST', headers, body: JSON.stringify({ name: 'AI', scopes: ['admin:all'] }),
    });
    assert.equal(response.status, 400);
  } finally { await s.stop(); }
});

test('admin MCP credential API refuses unprivileged direct requests', async () => {
  const s = await startStack();
  try {
    s.config.trustIngress = false;
    const response = await fetch(`${s.base}/api/admin/mcp/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fh': '1' },
      body: JSON.stringify({ name: 'untrusted', scopes: ['home:read'] }),
    });
    assert.equal(response.status, 401);
  } finally { await s.stop(); }
});

test('MCP credential issuance has a bounded active-token count', () => {
  const db = database();
  try {
    for (let i = 0; i < 50; i++) createMcpCredential(db, `AI ${i}`, ['home:read']);
    assert.throws(() => createMcpCredential(db, 'overflow', ['home:read']), /credential_limit/);
    const first = listMcpCredentials(db)[49]!;
    assert.equal(revokeMcpCredential(db, first.id), true);
    assert.doesNotThrow(() => createMcpCredential(db, 'replacement', ['home:read']));
  } finally { db.close(); }
});


test('MCP calendar writes create only family-wide events in the linked shared calendar', async () => {
  const s = await startStack();
  try {
    s.config.mcp.enabled = true;
    setCalendarLinks(s.db, [{ entity_id: 'calendar.family', member_id: null }]);
    const writer = createMcpCredential(s.db, 'calendar writer', ['agenda:read', 'agenda:write']);
    const protocol = await initializeMcp(s.base, writer.token);
    const result = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 51, method: 'tools/call',
      params: { name: 'create_calendar_event', arguments: { summary: 'Înot', all_day: false, start: '2026-12-27T10:00', end: '2026-12-27T11:00' } },
    }, protocol);
    assert.equal(result.data.result.isError, undefined);
    assert.deepEqual(JSON.parse(result.data.result.content[0].text), { created: true, calendar: 'family' });
    assert.ok(s.fake.calls.some((call: any) => call.domain === 'calendar' && call.service === 'create_event' && call.entity_id === 'calendar.family'));
    const agenda = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 52, method: 'tools/call', params: { name: 'get_family_agenda', arguments: {} } }, protocol);
    const event = JSON.parse(agenda.data.result.content[0].text).events[0];
    assert.ok(event.ref);
    const updated = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 53, method: 'tools/call',
      params: { name: 'update_calendar_event', arguments: { ref: event.ref, summary: 'Înot copii', all_day: false, start: '2026-12-27T10:30', end: '2026-12-27T11:30' } },
    }, protocol);
    assert.equal(updated.data.result.isError, undefined);
    assert.ok(s.fake.calls.some((call: any) => call.domain === 'calendar' && call.service === 'update' && call.entity_id === 'calendar.family'));
  } finally { await s.stop(); }
});

test('MCP dashboard changes require Admin approval and can hide/reorder existing groups and widgets', async () => {
  const s = await startStack();
  try {
    s.config.mcp.enabled = true;
    const living = createGroup(s.db, { name: 'Living' });
    const kitchen = createGroup(s.db, { name: 'Kitchen' });
    const hiddenWidget = addBinding(s.db, `g${living.id}`, 'light.living');
    const visibleWidget = addBinding(s.db, `g${living.id}`, 'light.hidden_one');
    const kitchenWidget = addBinding(s.db, `g${kitchen.id}`, 'switch.coffee');
    const writer = createMcpCredential(s.db, 'dashboard writer', ['dashboard:read', 'dashboard:write']);
    const protocol = await initializeMcp(s.base, writer.token);
    const structure = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 52, method: 'tools/call', params: { name: 'get_dashboard_structure', arguments: {} } }, protocol);
    const dashboard = JSON.parse(structure.data.result.content[0].text);
    const groupLiving = dashboard.groups.find((item: any) => item.itemCount === 2);
    const groupKitchen = dashboard.groups.find((item: any) => item.itemCount === 1);
    const hiddenRef = dashboard.bindings.find((item: any) => item.group_ref === groupLiving.ref && item.size === null)?.ref;
    const visibleRef = dashboard.bindings.find((item: any) => item.group_ref === groupLiving.ref && item.ref !== hiddenRef)?.ref;
    const kitchenRef = dashboard.bindings.find((item: any) => item.group_ref === groupKitchen.ref)?.ref;
    assert.ok(groupLiving?.ref && groupKitchen?.ref && hiddenRef && visibleRef && kitchenRef);
    const partialOrder = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 53, method: 'tools/call',
      params: { name: 'propose_dashboard_changes', arguments: { changes: [{ ref: hiddenRef, order: 0 }] } },
    }, protocol);
    assert.equal(partialOrder.data.result.isError, true, 'widget order must include the complete page');
    const proposed = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 53, method: 'tools/call',
      params: { name: 'propose_dashboard_changes', arguments: { changes: [
        { ref: groupLiving.ref, name: 'Living area', order: 0, hidden: false },
        { ref: groupKitchen.ref, order: 1, hidden: true },
        { ref: hiddenRef, label: 'Lampă ascunsă', size: 'w', hidden: true, order: 1 },
        { ref: visibleRef, hidden: false, order: 0 },
        { ref: kitchenRef, hidden: false, order: 0 },
      ] } },
    }, protocol);
    assert.equal(proposed.data.result.isError, undefined);
    const proposal = JSON.parse(proposed.data.result.content[0].text);
    const row = s.db.prepare('SELECT id FROM mcp_dashboard_proposals WHERE credential_id = ?').get(writer.id) as { id: string };
    const approved = await fetch(`${s.base}/api/admin/mcp/dashboard-proposals/${row.id}/approve`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-fh': '1' }, body: '{}',
    });
    assert.equal(approved.status, 200);
    const applied = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 54, method: 'tools/call', params: { name: 'apply_dashboard_changes', arguments: { proposal: proposal.proposal } },
    }, protocol);
    assert.equal(applied.data.result.isError, undefined);
    const groupRows = s.db.prepare('SELECT id, name, sort_order, hidden FROM device_groups ORDER BY sort_order').all() as Array<{ id: number; name: string; sort_order: number; hidden: number }>;
    assert.deepEqual(groupRows.map((g) => [g.name, g.sort_order, g.hidden]), [['Living area', 0, 0], ['Kitchen', 1, 1]]);
    const bindingRows = s.db.prepare('SELECT id, hidden, sort_order FROM ha_bindings').all() as Array<{ id: number; hidden: number; sort_order: number }>;
    assert.deepEqual(bindingRows.map((b) => [b.id, b.hidden, b.sort_order]).sort((a,b) => Number(a[0])-Number(b[0])), [[hiddenWidget.id, 1, 1], [visibleWidget.id, 0, 0], [kitchenWidget.id, 0, 0]].sort((a,b) => Number(a[0])-Number(b[0])));
    const publicDashboard = await fetch(`${s.base}/api/dashboard`);
    const publicData = await publicDashboard.json() as { groups: Array<{ id: number }>; bindings: Array<{ id: number }> };
    assert.deepEqual(publicData.groups.map((g) => g.id), [living.id]);
    assert.deepEqual(publicData.bindings.map((b) => b.id), [visibleWidget.id]);
    const hiddenControl = await fetch(`${s.base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fh': '1' }, body: JSON.stringify({ service: 'light.turn_on', entity_id: 'light.living' }) });
    assert.equal(hiddenControl.status, 403, 'hidden widgets are removed from the wall control allowlist');
    const visibleControl = await fetch(`${s.base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fh': '1' }, body: JSON.stringify({ service: 'light.turn_on', entity_id: 'light.hidden_one' }) });
    assert.equal(visibleControl.status, 200);
    const repeated = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 55, method: 'tools/call', params: { name: 'apply_dashboard_changes', arguments: { proposal: proposal.proposal } },
    }, protocol);
    assert.equal(repeated.data.result.isError, true);
    const hidden = await (await fetch(`${s.base}/api/admin/mcp/hidden`)).json() as { items: Array<{ kind: string; id: number }> };
    assert.deepEqual(hidden.items.map((i) => [i.kind, i.id]), [['group', kitchen.id], ['binding', hiddenWidget.id]]);
    for (const item of hidden.items) {
      const shown = await fetch(`${s.base}/api/admin/mcp/hidden/${item.kind}/${item.id}`, { method: 'DELETE', headers: { 'x-fh': '1' } });
      assert.equal(shown.status, 200);
    }
    const restored = await (await fetch(`${s.base}/api/dashboard`)).json() as { groups: unknown[]; bindings: unknown[] };
    assert.deepEqual([restored.groups.length, restored.bindings.length], [2, 3]);
    const controlAgain = await fetch(`${s.base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fh': '1' }, body: JSON.stringify({ service: 'light.turn_on', entity_id: 'light.living' }) });
    assert.equal(controlAgain.status, 200);
  } finally { await s.stop(); }
});

test('MCP dashboard proposals with more than 30 changes can be applied', async () => {
  const s = await startStack();
  try {
    s.config.mcp.enabled = true;
    const group = createGroup(s.db, { name: 'Big' });
    addBinding(s.db, `g${group.id}`, 'light.living');
    const writer = createMcpCredential(s.db, 'big writer', ['dashboard:read', 'dashboard:write']);
    const protocol = await initializeMcp(s.base, writer.token);
    const structure = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 80, method: 'tools/call', params: { name: 'get_dashboard_structure', arguments: {} } }, protocol);
    const groupRef = JSON.parse(structure.data.result.content[0].text).groups[0].ref;
    const changes = Array.from({ length: 120 }, (_, i) => ({ ref: groupRef, name: `Name ${i}` }));
    const proposed = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 81, method: 'tools/call', params: { name: 'propose_dashboard_changes', arguments: { changes } } }, protocol);
    const proposal = JSON.parse(proposed.data.result.content[0].text);
    const row = s.db.prepare('SELECT id FROM mcp_dashboard_proposals WHERE credential_id = ?').get(writer.id) as { id: string };
    await fetch(`${s.base}/api/admin/mcp/dashboard-proposals/${row.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fh': '1' }, body: '{}' });
    const applied = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 82, method: 'tools/call', params: { name: 'apply_dashboard_changes', arguments: { proposal: proposal.proposal } } }, protocol);
    assert.equal(applied.data.result.isError, undefined);
  } finally { await s.stop(); }
});

test('MCP refuses batches and GET streams, and caps calendar writes and pending proposals', async () => {
  const s = await startStack();
  try {
    s.config.mcp.enabled = true;
    setCalendarLinks(s.db, [{ entity_id: 'calendar.family', member_id: null }]);
    const client = createMcpCredential(s.db, 'flooder', ['agenda:write', 'dashboard:read', 'dashboard:write']);
    const protocol = await initializeMcp(s.base, client.token);
    const call = (id: number, name: string, args: object) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const event = { summary: 'x', all_day: true, start: '2030-01-01', end: '2030-01-01' };
    const before = s.fake.calls.length;
    const batch = await mcpRpc(s.base, client.token, [call(90, 'create_calendar_event', event), call(91, 'create_calendar_event', event)], protocol);
    assert.equal(batch.response.status, 400);
    assert.equal(s.fake.calls.length, before);
    const stream = await fetch(`${s.base}/mcp`, { headers: { authorization: `Bearer ${client.token}`, accept: 'text/event-stream' } });
    assert.equal(stream.status, 405);
    const writes: boolean[] = [];
    for (let i = 0; i < 11; i++) writes.push((await mcpRpc(s.base, client.token, call(100 + i, 'create_calendar_event', event), protocol)).data.result.isError === true);
    assert.deepEqual(writes, [...Array(10).fill(false), true]);
    createGroup(s.db, { name: 'G' });
    const structure = await mcpRpc(s.base, client.token, call(120, 'get_dashboard_structure', {}), protocol);
    const ref = JSON.parse(structure.data.result.content[0].text).groups[0].ref;
    const proposals: boolean[] = [];
    for (let i = 0; i < 11; i++) proposals.push((await mcpRpc(s.base, client.token, call(130 + i, 'propose_dashboard_changes', { changes: [{ ref, name: `N${i}` }] }), protocol)).data.result.isError === true);
    assert.deepEqual(proposals, [...Array(10).fill(false), true]);
  } finally { await s.stop(); }
});

test('hidden widgets do not break wall reordering or adding devices', async () => {
  const s = await startStack();
  try {
    const group = createGroup(s.db, { name: 'G' });
    const [a, b, c] = ['light.living', 'light.hidden_one', 'switch.coffee'].map((id) => addBinding(s.db, `g${group.id}`, id));
    updateBinding(s.db, b!.id, { hidden: true });
    const headers = { 'content-type': 'application/json', 'x-fh': '1' };
    const reordered = await fetch(`${s.base}/api/admin/bindings-order`, { method: 'PUT', headers, body: JSON.stringify({ ids: [c!.id, a!.id] }) });
    assert.equal(reordered.status, 200);
    assert.deepEqual(listBindings(s.db, `g${group.id}`).map((x) => x.id), [c!.id, b!.id, a!.id]);
    s.db.prepare('UPDATE device_groups SET hidden = 1').run();
    const added = await fetch(`${s.base}/api/admin/bindings`, { method: 'POST', headers, body: JSON.stringify({ entity_id: 'light.kitchen' }) });
    assert.equal(added.status, 201);
    const wall = await (await fetch(`${s.base}/api/dashboard`)).json() as { bindings: Array<{ entity_id: string }> };
    assert.ok(wall.bindings.some((x) => x.entity_id === 'light.kitchen'));
  } finally { await s.stop(); }
});

test('MCP device reads require an administrator-created binding; device control additionally requires per-binding approval', async () => {
  const s = await startStack({ climate: true });
  try {
    s.config.mcp.enabled = true;
    s.config.mcp.deviceControlAllowedDomains = ['light', 'climate', 'switch'];
    const binding = addBinding(s.db, 'main', 'light.living');
    const now = new Date().toISOString();
    s.db.prepare("INSERT INTO mcp_device_bindings (binding_id, approved, climate_baseline, max_offset, updated_at, safety_class) VALUES (?, 1, NULL, 3, ?, 'lighting')").run(binding.id, now);
    const writer = createMcpCredential(s.db, 'light controller', ['devices:read', 'devices:control']);
    const protocol = await initializeMcp(s.base, writer.token);
    const states = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 56, method: 'tools/call', params: { name: 'get_device_states', arguments: {} } }, protocol);
    const devices = JSON.parse(states.data.result.content[0].text).devices;
    const target = devices.find((item: any) => item.category === 'light');
    assert.ok(target?.ref);
    const controlled = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 57, method: 'tools/call',
      params: { name: 'set_light_state', arguments: { ref: target.ref, state: 'on', brightness: 128 } },
    }, protocol);
    assert.equal(controlled.data.result.isError, undefined);
    assert.ok(s.fake.calls.some((call: any) => call.domain === 'light' && call.service === 'turn_on' && call.entity_id === 'light.living'));
    // The budget is per client across requests: 8 a minute, then refused.
    const budget = createMcpCredential(s.db, 'busy controller', ['devices:read', 'devices:control']);
    const busyProtocol = await initializeMcp(s.base, budget.token);
    const busyStates = await mcpRpc(s.base, budget.token, { jsonrpc: '2.0', id: 70, method: 'tools/call', params: { name: 'get_device_states', arguments: {} } }, busyProtocol);
    const busyRef = JSON.parse(busyStates.data.result.content[0].text).devices.find((item: any) => item.category === 'light').ref;
    const outcomes: boolean[] = [];
    for (let i = 0; i < 9; i++) {
      const call = await mcpRpc(s.base, budget.token, { jsonrpc: '2.0', id: 71 + i, method: 'tools/call', params: { name: 'set_light_state', arguments: { ref: busyRef, state: 'off' } } }, busyProtocol);
      outcomes.push(call.data.result.isError === true);
    }
    assert.deepEqual(outcomes, [false, false, false, false, false, false, false, false, true]);
    const climate = addBinding(s.db, 'main', 'climate.thermostat');
    const gate = addBinding(s.db, 'main', 'switch.gate_privacy');
    s.db.prepare("INSERT INTO mcp_device_bindings (binding_id, approved, climate_baseline, max_offset, updated_at, safety_class) VALUES (?, 1, 21, 3, ?, 'climate')").run(climate.id, now);
    s.db.prepare('INSERT INTO mcp_device_bindings (binding_id, approved, climate_baseline, max_offset, updated_at) VALUES (?, 1, NULL, 3, ?)').run(gate.id, now);
    const climateStates = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 58, method: 'tools/call', params: { name: 'get_device_states', arguments: {} } }, protocol);
    const climateRef = JSON.parse(climateStates.data.result.content[0].text).devices.find((item: any) => item.category === 'climate')?.ref;
    assert.ok(climateRef);
    const climateSet = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 59, method: 'tools/call', params: { name: 'set_climate_target', arguments: { ref: climateRef, temperature: 24 } } }, protocol);
    assert.equal(climateSet.data.result.isError, undefined);
    const outsideBand = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 60, method: 'tools/call', params: { name: 'set_climate_target', arguments: { ref: climateRef, temperature: 25 } } }, protocol);
    assert.equal(outsideBand.data.result.isError, true);

    // Invalid HA limits, an impossible range, and corrupt persisted offsets must all fail closed.
    const originalClimateState = s.ha!.states.get('climate.thermostat')!;
    const invalidLimits = [
      { ...originalClimateState.attributes, min_temp: 'not-a-number' },
      { ...originalClimateState.attributes, max_temp: Number.POSITIVE_INFINITY },
      { ...originalClimateState.attributes, min_temp: 30, max_temp: 10 },
    ];
    for (let i = 0; i < invalidLimits.length; i++) {
      s.ha!.states.set('climate.thermostat', { ...originalClimateState, attributes: invalidLimits[i] });
      const callsBefore = s.fake.calls.length;
      const rejected = await mcpRpc(s.base, writer.token, {
        jsonrpc: '2.0', id: 63 + i, method: 'tools/call',
        params: { name: 'set_climate_target', arguments: { ref: climateRef, temperature: 22 } },
      }, protocol);
      assert.equal(rejected.data.result.isError, true, `invalid climate limits case ${i} must be rejected`);
      assert.equal(s.fake.calls.length, callsBefore, `invalid climate limits case ${i} must not call Home Assistant`);
    }
    s.ha!.states.set('climate.thermostat', originalClimateState);
    // Simulate legacy/corrupt persisted data that bypassed the current CHECK constraint.
    s.db.exec('PRAGMA ignore_check_constraints = ON');
    s.db.prepare('UPDATE mcp_device_bindings SET max_offset = 5 WHERE binding_id = ?').run(climate.id);
    s.db.exec('PRAGMA ignore_check_constraints = OFF');
    const callsBeforeInvalidOffset = s.fake.calls.length;
    const invalidOffset = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 66, method: 'tools/call',
      params: { name: 'set_climate_target', arguments: { ref: climateRef, temperature: 22 } },
    }, protocol);
    assert.equal(invalidOffset.data.result.isError, true, 'offset above the hard ceiling must be rejected, not clamped');
    assert.equal(s.fake.calls.length, callsBeforeInvalidOffset, 'invalid offset must not call Home Assistant');

    assert.equal(JSON.parse(climateStates.data.result.content[0].text).devices.some((item: any) => item.category === 'switch'), false, 'hard-denied gate privacy binding is not exposed');
    // A neutral entity ID and friendly name do not grant control to a generic relay.
    const relay = addBinding(s.db, 'main', 'switch.coffee');
    s.db.prepare("INSERT INTO mcp_device_bindings (binding_id, approved, climate_baseline, max_offset, updated_at, safety_class) VALUES (?, 1, NULL, 3, ?, 'unclassified')").run(relay.id, now);
    const relayWriter = createMcpCredential(s.db, 'relay controller', ['devices:read', 'devices:control']);
    const relayProtocol = await initializeMcp(s.base, relayWriter.token);
    const relayStates = await mcpRpc(s.base, relayWriter.token, { jsonrpc: '2.0', id: 67, method: 'tools/call', params: { name: 'get_device_states', arguments: {} } }, relayProtocol);
    const relayRef = JSON.parse(relayStates.data.result.content[0].text).devices.find((item: any) => item.category === 'switch')?.ref;
    assert.ok(relayRef, 'the binding may be read, but its safety class remains unclassified');
    const relayDenied = await mcpRpc(s.base, relayWriter.token, { jsonrpc: '2.0', id: 68, method: 'tools/call', params: { name: 'set_switch_state', arguments: { ref: relayRef, state: 'on' } } }, relayProtocol);
    assert.equal(relayDenied.data.result.isError, true, 'an old approval flag cannot bypass an unclassified safety class');
    s.db.prepare("UPDATE mcp_device_bindings SET safety_class = 'verified_safe_switch' WHERE binding_id = ?").run(relay.id);
    const relayAllowed = await mcpRpc(s.base, relayWriter.token, { jsonrpc: '2.0', id: 69, method: 'tools/call', params: { name: 'set_switch_state', arguments: { ref: relayRef, state: 'on' } } }, relayProtocol);
    assert.equal(relayAllowed.data.result.isError, undefined);
    assert.ok(s.fake.calls.some((call: any) => call.domain === 'switch' && call.service === 'turn_on' && call.entity_id === 'switch.coffee'));
    addBinding(s.db, 'main', 'light.kitchen');
    const allStates = await mcpRpc(s.base, writer.token, { jsonrpc: '2.0', id: 61, method: 'tools/call', params: { name: 'get_device_states', arguments: {} } }, protocol);
    const notControlApproved = JSON.parse(allStates.data.result.content[0].text).devices.find((item: any) => item.category === 'light' && item.ref !== target.ref);
    // A configured Family Hub binding is the explicit read approval; the separate MCP
    // per-binding approval is required only for state-changing control operations.
    assert.ok(notControlApproved?.ref);
    const denied = await mcpRpc(s.base, writer.token, {
      jsonrpc: '2.0', id: 62, method: 'tools/call',
      params: { name: 'set_light_state', arguments: { ref: notControlApproved.ref, state: 'off' } },
    }, protocol);
    assert.equal(denied.data.result.isError, true);
  } finally { await s.stop(); }
});

test('MCP device approvals are per-binding, allowlisted and climate-bound', async () => {
  const s = await startStack({ climate: true });
  try {
    s.config.mcp.deviceControlAllowedDomains = ['light', 'climate', 'switch'];
    const light = addBinding(s.db, 'main', 'light.living');
    const climate = addBinding(s.db, 'main', 'climate.thermostat');
    const genericRelay = addBinding(s.db, 'main', 'switch.coffee');
    addBinding(s.db, 'main', 'switch.gate_privacy');
    const headers = { 'content-type': 'application/json', 'x-fh': '1' };
    const listed = await fetch(`${s.base}/api/admin/mcp/device-bindings`, { headers });
    assert.equal(listed.status, 200);
    const candidates = (await listed.json() as { bindings: Array<{ id: number }> }).bindings;
    assert.deepEqual(candidates.map((item) => item.id).sort((a,b) => a-b), [light.id, climate.id, genericRelay.id].sort((a,b) => a-b));
    const relayWithoutClassification = await fetch(`${s.base}/api/admin/mcp/device-bindings/${genericRelay.id}`, {
      method: 'PUT', headers, body: JSON.stringify({ approved: true }),
    });
    assert.equal(relayWithoutClassification.status, 400, 'a neutral relay must remain blocked until explicitly classified');
    const relaySafetyCritical = await fetch(`${s.base}/api/admin/mcp/device-bindings/${genericRelay.id}`, {
      method: 'PUT', headers, body: JSON.stringify({ approved: true, safety_class: 'safety_critical' }),
    });
    assert.equal(relaySafetyCritical.status, 400, 'safety-critical equipment can never be approved');
    const relayApproved = await fetch(`${s.base}/api/admin/mcp/device-bindings/${genericRelay.id}`, {
      method: 'PUT', headers, body: JSON.stringify({ approved: true, safety_class: 'verified_safe_switch' }),
    });
    assert.equal(relayApproved.status, 200, 'a relay requires an explicit verified-safe classification');
    const reclassifiedCritical = await fetch(`${s.base}/api/admin/mcp/device-bindings/${genericRelay.id}`, {
      method: 'PUT', headers, body: JSON.stringify({ approved: false, safety_class: 'safety_critical' }),
    });
    assert.equal(reclassifiedCritical.status, 200);
    const criticalRow = s.db.prepare('SELECT approved, safety_class FROM mcp_device_bindings WHERE binding_id = ?').get(genericRelay.id) as { approved: number; safety_class: string };
    assert.deepEqual({ ...criticalRow }, { approved: 0, safety_class: 'safety_critical' }, 'changing classification revokes the previous control approval');
    const missingBaseline = await fetch(`${s.base}/api/admin/mcp/device-bindings/${climate.id}`, {
      method: 'PUT', headers, body: JSON.stringify({ approved: true, safety_class: 'climate' }),
    });
    assert.equal(missingBaseline.status, 400);
    const saved = await fetch(`${s.base}/api/admin/mcp/device-bindings/${climate.id}`, {
      method: 'PUT', headers, body: JSON.stringify({ approved: true, safety_class: 'climate', climate_baseline: 21, max_offset: 2 }),
    });
    assert.equal(saved.status, 200);
    const row = s.db.prepare('SELECT approved, climate_baseline, max_offset, safety_class FROM mcp_device_bindings WHERE binding_id = ?').get(climate.id) as { approved: number; climate_baseline: number; max_offset: number; safety_class: string };
    assert.deepEqual({ approved: row.approved, climate_baseline: row.climate_baseline, max_offset: row.max_offset, safety_class: row.safety_class }, { approved: 1, climate_baseline: 21, max_offset: 2, safety_class: 'climate' });
  } finally { await s.stop(); }
});
