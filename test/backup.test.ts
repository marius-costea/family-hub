// Backup / restore: one JSON file with everything Family Hub keeps itself.
// COMPLIANCE: test data is invented first names only; tokens are random per run (helpers).
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setSecret, getSecret } from '../server/settings.ts';
import { startStack } from './helpers.ts';

const H = { 'content-type': 'application/json', 'x-fh': '1' };
const j = (r: Response): Promise<any> => r.json();

test('backup: admin only, refusals first, then a full round trip that keeps the PIN and makes a safety copy', async () => {
  const s = await startStack({ notesList: true });
  try {
    const call = (method: string, p: string, b?: unknown) =>
      fetch(`${s.base}${p}`, { method, headers: H, body: b === undefined ? undefined : typeof b === 'string' ? b : JSON.stringify(b) });

    // some data: settings, a member with a chore and points, a device, a plan with its image, a post-it look
    assert.equal((await call('PUT', '/api/settings', { language: 'en', palette: 'night' })).status, 200);
    const ana = await j(await call('POST', '/api/admin/members', { name: 'Ana', role: 'child', age: 9, color: 'c2', avatar: '🦊' }));
    const chore = await j(await call('POST', '/api/admin/chores', { title: 'Patul', icon: '🛏️', points: 3, part_of_day: 'anytime', assign_mode: 'single', assignees: [ana.id] }));
    assert.equal((await call('POST', `/api/family/chores/${chore.id}/complete`, { member_id: ana.id })).status, 200);
    const binding = await j(await call('POST', '/api/admin/bindings', { entity_id: 'light.living' }));
    const src = await j(await call('GET', '/api/admin/plans/sources'));
    const hub = src.dashboards.find((d: any) => d.title === 'GoogleHub');
    const plan = await j(await call('POST', '/api/admin/plans/import', { dashboard: hub.url_path, card: 0, name: 'Parter' }));
    const image = await (await fetch(`${s.base}/api/plans/${plan.id}/image`)).arrayBuffer();
    const note = await j(await call('POST', '/api/admin/notes', { kind: 'note', text: 'Bilet', pinned: true }));
    await call('PUT', `/api/admin/notes/${note.id}/look`, { color: 3, fold: true, w: 4, h: 3 });
    setSecret(s.db, 'pin_hash', 'hash-before');

    // ---- refusals
    s.config.trustIngress = false;
    assert.equal((await call('GET', '/api/admin/backup')).status, 401);
    assert.equal((await call('POST', '/api/admin/restore', {})).status, 401);
    s.config.trustIngress = true;
    assert.equal((await fetch(`${s.base}/api/admin/restore`, { method: 'POST', body: '{}' })).status, 403); // CSRF header

    // ---- backup
    const r = await call('GET', '/api/admin/backup');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition') ?? '', /^attachment; filename="family-hub-backup-\d{4}-\d{2}-\d{2}\.json"$/);
    const text = await r.text();
    const backup = JSON.parse(text);
    assert.equal(backup.format, 'family-hub-backup');
    assert.equal(backup.version, 1);
    assert.ok(!text.includes('hash-before'), 'the PIN hash never leaves the server');
    assert.ok(!text.includes('secret:') && !text.includes('internal:'));
    assert.equal(backup.settings.language, 'en');
    assert.equal(backup.tables.members.length, 1);
    assert.equal(backup.tables.point_ledger.length, 1);
    assert.equal(Object.keys(backup.images).length, 1);
    assert.deepEqual(backup.tables.todo_note_looks.map((l: any) => [l.color, l.w]), [[3, 4]]);

    const bad = async (b: unknown, status = 400) => assert.equal((await call('POST', '/api/admin/restore', b)).status, status, JSON.stringify(b).slice(0, 120));
    await bad('not json');
    await bad([]);
    await bad({ ...backup, format: 'other' });
    await bad({ ...backup, version: 2 });
    await bad({ ...backup, schema: 999 }, 409); // made by a newer Family Hub
    await bad({ ...backup, tables: { ...backup.tables, sqlite_master: [] } }); // unknown table
    await bad({ ...backup, tables: { ...backup.tables, members: [{ ...backup.tables.members[0], evil: 1 }] } }); // unknown column
    await bad({ ...backup, tables: { ...backup.tables, members: [{ ...backup.tables.members[0], name: { x: 1 } }] } }); // not a plain value
    await bad({ ...backup, tables: { ...backup.tables, chore_assignees: [{ chore_id: 999, member_id: 999 }] } }); // broken reference
    await bad({ ...backup, settings: { ...backup.settings, palette: 'pink' } });
    await bad({ ...backup, settings: { ...backup.settings, 'secret:pin_hash': 'x' } }); // never a secret
    await bad({ ...backup, tables: { ...backup.tables, floorplans: [{ ...backup.tables.floorplans[0], image: '../x.png' }] } });
    await bad({ ...backup, images: {} }); // plan without its image
    await bad({ ...backup, images: { [backup.tables.floorplans[0].image]: Buffer.from('<svg onload=alert(1)>').toString('base64') } }, 415);
    // nothing was changed by the refused restores
    assert.equal((await j(await fetch(`${s.base}/api/family`))).members.length, 1);

    // a backup from before the finer grid (schema 17, 24 x 15): its layout is doubled
    const oldLayout = { global: { clock: [0, 0, 6, 2] }, pages: { notes: { 'notes.shopping': [6, 1, 8, 14] } } };
    assert.equal((await call('POST', '/api/admin/restore', { ...backup, schema: 17, settings: { ...backup.settings, layout: oldLayout } })).status, 200);
    assert.deepEqual((await j(await fetch(`${s.base}/api/bootstrap`))).settings.layout, { global: { clock: [0, 0, 12, 4] }, pages: { notes: { 'notes.shopping': [12, 2, 16, 28] } } });
    // the same file from today is taken as it is
    assert.equal((await call('POST', '/api/admin/restore', { ...backup, settings: { ...backup.settings, layout: oldLayout } })).status, 200);
    assert.deepEqual((await j(await fetch(`${s.base}/api/bootstrap`))).settings.layout, oldLayout);
    assert.equal((await call('POST', '/api/admin/restore', backup)).status, 200);

    // ---- change everything, then restore
    const mcpNow = new Date().toISOString();
    s.db.prepare('INSERT INTO mcp_device_bindings (binding_id, approved, climate_baseline, max_offset, updated_at) VALUES (?, 1, NULL, 3, ?)').run(binding.id, mcpNow);
    s.db.prepare('INSERT INTO mcp_dashboard_proposals (id, credential_id, proposal_json, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run('00000000-0000-4000-8000-000000000001', 'cred', JSON.stringify({ changes: [] }), 'pending', mcpNow, new Date(Date.now() + 60_000).toISOString());
    await call('DELETE', `/api/admin/members/${ana.id}`);
    await call('DELETE', `/api/admin/plans/${plan.id}`);
    await call('PUT', '/api/settings', { language: 'ro', palette: 'light' });
    setSecret(s.db, 'pin_hash', 'hash-now');
    const ok = await call('POST', '/api/admin/restore', text);
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal((await j(ok)).ok, true);

    const boot = await j(await fetch(`${s.base}/api/bootstrap`));
    assert.equal(boot.settings.language, 'en');
    assert.equal(boot.settings.palette, 'night');
    const fam = await j(await fetch(`${s.base}/api/family`));
    assert.deepEqual(fam.members.map((m: any) => [m.name, m.balance]), [['Ana', 3]]);
    const dash = await j(await fetch(`${s.base}/api/dashboard?page=main`));
    assert.deepEqual(dash.bindings.map((b: any) => b.entity_id), ['light.living']);
    assert.equal(dash.plans.length, 1);
    assert.deepEqual(new Uint8Array(await (await fetch(`${s.base}/api/plans/${dash.plans[0].id}/image`)).arrayBuffer()), new Uint8Array(image));
    assert.equal(getSecret(s.db, 'pin_hash'), 'hash-now', 'restore keeps the current PIN');
    assert.equal((s.db.prepare('SELECT COUNT(*) AS n FROM mcp_device_bindings').get() as { n: number }).n, 0, 'restore clears per-binding MCP control approvals');
    assert.equal((s.db.prepare('SELECT COUNT(*) AS n FROM mcp_dashboard_proposals').get() as { n: number }).n, 0, 'restore clears one-time dashboard approvals');
    // the ledger stays append-only after a restore
    assert.throws(() => s.db.prepare('DELETE FROM point_ledger').run(), /append-only/);
    // the state before the restore was saved next to the database (0600), at most 3 kept
    const dir = join(s.config.dataDir, 'backups');
    for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/api/admin/restore', text)).status, 200);
    const files = readdirSync(dir).filter((f) => /^before-restore-.*\.json$/.test(f));
    assert.equal(files.length, 3);
    assert.ok(existsSync(join(dir, files[0]!)));
  } finally {
    await s.stop();
  }
});
