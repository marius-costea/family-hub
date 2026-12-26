import type { PhotoFrame } from '../server/photos.ts';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../server/config.ts';
import { migrate, openDb } from '../server/db.ts';
import { startFakeHa } from '../dev/fake-ha.ts';
import { HaClient } from '../server/ha/client.ts';
import { createApp } from '../server/http.ts';
import { createLogger } from '../server/logger.ts';

export const silentLog = createLogger('error', () => {});

export function randomToken(): string {
  return randomBytes(16).toString('hex');
}

// The wall screen in the tests is a paired one: requests made with fetch() carry its cookie.
// Tests of unpaired access send their own `cookie` header (or use node:http).
const screenCookies = new Map<string, string>(); // origin -> cookie
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: any, init: RequestInit = {}) => {
  const cookie = screenCookies.get(new URL(input instanceof Request ? input.url : String(input)).origin);
  if (!cookie) return realFetch(input, init);
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!headers.has('cookie')) headers.set('cookie', cookie);
  return realFetch(input, { ...init, headers });
}) as typeof fetch;

export function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > ms) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

export async function startStack(opts: { weatherFeatures?: number; notesList?: boolean; climate?: boolean; quotes?: boolean; withHa?: boolean; now?: () => Date; onFamilyChange?: () => void; frame?: PhotoFrame | null } = {}) {
  const token = randomToken();
  const fake = await startFakeHa({ token, weatherFeatures: opts.weatherFeatures, notesList: opts.notesList, climate: opts.climate });
  const db = openDb(':memory:');
  migrate(db);
  // The thought-of-the-day fill (60 add_item calls) runs in the background; only tests that ask for it get it.
  if (!opts.quotes) db.prepare("INSERT INTO settings (key, value) VALUES ('internal:quotes_seeded', 'true')").run();
  const dir = mkdtempSync(join(tmpdir(), 'fh-web-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>fh</title>');
  const config: Config = {
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    staticDir: dir,
    logLevel: 'error',
    trustIngress: true,
    ingressPeer: '127.0.0.1', // tests connect from loopback, so loopback plays the Supervisor
    allowedHosts: [],
    ha: { mode: 'standalone', wsUrl: `ws://127.0.0.1:${fake.port}/api/websocket`, restUrl: `http://127.0.0.1:${fake.port}`, token },
    mcp: { enabled: false, dashboardAllowedDomains: ['light', 'switch', 'climate', 'vacuum', 'media_player'], deviceControlAllowedDomains: [] },
  };
  const ha =
    opts.withHa === false
      ? null
      : new HaClient({ url: config.ha.wsUrl, token, log: silentLog, pingIntervalMs: 60_000 });
  ha?.start();
  if (ha) await waitFor(() => ha.connected);
  const app = createApp({ config, db, ha, log: silentLog, now: opts.now, onFamilyChange: opts.onFamilyChange, frame: opts.frame });
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const screenToken = randomBytes(32).toString('base64url');
  const at = new Date().toISOString();
  db.prepare('INSERT INTO screens (name, address, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run('test wall', '127.0.0.1', createHash('sha256').update(screenToken).digest('hex'), at, at);
  const screenCookie = `fh_screen=${screenToken}`;
  screenCookies.set(base, screenCookie);
  return {
    base,
    screenCookie,
    fake,
    ha,
    db,
    config,
    async stop() {
      ha?.stop();
      await app.close();
      await fake.close();
      db.close();
    },
  };
}
