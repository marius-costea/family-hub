// HTTP layer: JSON API + SSE + static files. Zero dependencies.
//
// SECURITY MODEL
// - "ingress" actor: request arrives from the Supervisor ingress proxy (peer 172.30.32.2).
//   Home Assistant already authenticated that user and the add-on sets panel_admin, so this
//   actor is treated as admin without a PIN.
// - "direct" actor: anyone on the LAN who reaches the published port. It gets nothing from /api
//   (except health and the pairing routes) until a parent has paired that screen (screens.ts). Admin
//   actions need a PIN session (X-Admin-Token header, kept in memory by the page).
// - The ingress peer check uses the TCP peer address only; the X-Ingress-Path header is
//   client-controlled and is never trusted.
// - Every mutating request must carry "X-FH: 1". Browsers cannot add custom headers
//   cross-site without a CORS preflight, which this server never answers, so it blocks CSRF.
import { createServer } from 'node:http';
import { createScreens } from './screens.ts';
import { createTlsServer } from './tls.ts';
import type { TLSSocket } from 'node:tls';
import type { Server as TlsServer } from 'node:https';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import type { HaClient } from './ha/client.ts';
import type { Logger } from './logger.ts';
import { errorMessage } from './logger.ts';
import { BINDING_SIZES, MAX_BINDINGS, MAX_CHARTS, addBinding, boundEntityIds, cleanIcon, cleanLabel, cleanPresets, countBindings, countCharts, getBinding, listBindings, removeBinding, reorder, updateBinding, type BindingPatch, type BindingSize } from './bindings.ts';
import { isPeriod } from './insights.ts';
import { MAX_GROUPS, createGroup, defaultGroup, deleteGroup, getGroup, groupPage, listGroups, updateGroup, validateGroup, wallBindings } from './groups.ts';
import { createPlansRoutes, publicPlan } from './plans-routes.ts';
import { listPlans, planEntityIds } from './plans.ts';
import { entityView, kindOf } from './dashboard.ts';
import { checkServiceCall } from './ha/allowlist.ts';
import { HaRegistry } from './registry.ts';
import { AdminSessions, DEFAULT_LOCK_POLICY, LoginLimiter, hashPin, isValidNewPin, isValidPinFormat, verifyPin } from './pin.ts';
import { BackupError, MAX_RESTORE_BYTES, backupFileName, createBackup, restoreBackup } from './backup.ts';
import { getInternal, getSecret, readSettings, setInternal, setSecret, validateSettingsPatch, writeSettings } from './settings.ts';
import { WeatherService, weatherPublic } from './weather.ts';
import { HttpError, SECURITY_HEADERS, clientAddressOf, isSecureRequest, peerAddress, readJson, sendJson } from './http-util.ts';
import { createFamilyRoutes } from './family-routes.ts';
import { createAgendaRoutes } from './agenda-routes.ts';
import { createInsightsRoutes } from './insights-routes.ts';
import { createFrameRoutes } from './frame-routes.ts';
import { createMediaRoutes } from './media-routes.ts';
import { HaMeta } from './ha/meta.ts';
import { HomeService } from './home.ts';
import { createHomeRoutes, validLinks } from './home-routes.ts';
import { createAdventRoutes } from './advent-routes.ts';
import { HOME_KEYS, homeEntities } from './home-config.ts';
import type { ViewContext } from './dashboard.ts';
import type { PhotoFrame } from './photos.ts';
import { HaCalendar } from './ha/calendar.ts';
import { authenticateMcpCredential } from './mcp/credentials.ts';
import { handleMcpRequest } from './mcp/transport.ts';
import { createMcpAdminRoute } from './mcp/admin.ts';

export interface AppDeps {
  config: Config;
  db: Db;
  ha: HaClient | null;
  log: Logger;
  sessions?: AdminSessions;
  limiter?: LoginLimiter;
  /** Clock (tests move it to cross midnight). */
  now?: () => Date;
  /** Called after family data changes (points, chores, approvals): MQTT state refresh. */
  onFamilyChange?: () => void;
  /** Photo frame (null/absent: no photos). */
  frame?: PhotoFrame | null;
}

export interface App {
  server: Server;
  /** HTTPS for direct clients; null when off or the certificate cannot be read. */
  tlsServer: TlsServer | null;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

/**
 * SECURITY (DNS rebinding): a hostile web page can point its own domain at this Pi's LAN IP and
 * become "same origin" with the kiosk port, which defeats the X-FH CSRF guard. Browsers always
 * send the name they resolved in Host, so direct clients must use a name that an outside attacker
 * cannot control: an IP literal, localhost, a single-label name, *.local (mDNS), *.home.arpa, or a
 * name the administrator listed in allowed_hosts. Ingress traffic is exempt (identified by socket peer).
 */
export function isLocalHost(hostHeader: string | undefined, allowed: readonly string[]): boolean {
  if (!hostHeader || hostHeader.length > 300) return false;
  let name: string;
  try {
    name = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (name.startsWith('[') && name.endsWith(']')) return isIP(name.slice(1, -1)) === 6;
  if (isIP(name) === 4) return true;
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (!name) return false;
  if (allowed.includes(name)) return true;
  if (name === 'localhost' || !name.includes('.')) return true;
  return name.endsWith('.local') || name.endsWith('.home.arpa');
}

export function createApp(deps: AppDeps): App {
  const { config, db, ha, log } = deps;
  const sessions = deps.sessions ?? new AdminSessions();
  const limiter = deps.limiter ?? new LoginLimiter({
    policy: config.pinLock ?? DEFAULT_LOCK_POLICY,
    now: deps.now ? () => deps.now!().getTime() : undefined,
    load: getInternal(db, 'pin_lockouts'),
    save: (state) => setInternal(db, 'pin_lockouts', state),
  });
  // Settings change only through PUT /api/settings, so keep the weather entity in memory: the
  // state_changed handler below runs for every HA event (Zigbee2MQTT can send many per second).
  let weatherEntity = readSettings(db).weather_entity;
  const weather = ha ? new WeatherService(ha, () => weatherEntity) : null;
  const registry = ha ? new HaRegistry(ha) : null;
  // Registry facts + HA translations for the views; when they arrive, the wall reloads its items.
  const meta = ha ? new HaMeta(ha, () => readSettings(db).language, () => {
    refreshBound();
    broadcast('bindings', {});
  }) : null;
  const viewCtx: ViewContext = {
    text: (id, st, dc) => meta?.stateText(id, st, dc) ?? null,
    get: (id) => ha?.states.get(id),
    sameDevice: (id) => meta?.sameDevice(id) ?? [],
  };
  let home: HomeService | null = null;
  // `bound` = what the wall may control: devices in the row + plan items with a tap action.
  // `visible` = what the wall may see live: devices in the row + every plan item.
  let bound = new Set<string>();
  const nvrCameras = (): string[] => {
    const st = readSettings(db);
    return st.modules.nvr ? st.nvr_cameras : [];
  };
  let visible = new Set<string>();
  const refreshBound = (): void => {
    const visibleBindings = wallBindings(db);
    const row = new Set(visibleBindings.map((b) => b.entity_id));
    // Camera companions (privacy switch, night vision) and vacuum maps come with the bound item.
    const extra: string[] = [];
    // SECURITY: a plan vacuum counts only with a tap action (like every controllable plan item).
    const planned = planEntityIds(db, true);
    for (const b of visibleBindings) {
      if (b.links?.privacy) extra.push(b.links.privacy);
      if (b.links?.night) extra.push(b.links.night);
    }
    for (const id of new Set([...row, ...planned])) {
      if (!id.startsWith('vacuum.')) continue;
      const map = meta?.sameDevice(id).find((x) => x.startsWith('camera.') && ha?.states.get(x)?.attributes.rooms);
      if (map) extra.push(map);
    }
    bound = new Set([...row, ...planned, ...extra]);
    visible = new Set([...row, ...planEntityIds(db, false), ...extra, ...homeEntities(readSettings(db))]);
  };
  refreshBound();
  // Global limiter for touch controls: a stuck finger or a script cannot flood Home Assistant.
  const controlLog: number[] = [];
  const controlAllowed = (): boolean => {
    const t = Date.now();
    while (controlLog.length && t - controlLog[0]! > 10_000) controlLog.shift();
    if (controlLog.length >= 30) return false;
    controlLog.push(t);
    return true;
  };
  const clients = new Set<ServerResponse>();
  let restoring = false;
  const staticRoot = resolve(config.staticDir);
  const mcpRate = new Map<string, { started: number; count: number }>();
  const mcpRateAllowed = (id: string): boolean => {
    const now = Date.now();
    let bucket = mcpRate.get(id);
    if (!bucket || now - bucket.started >= 60_000) { bucket = { started: now, count: 0 }; mcpRate.set(id, bucket); }
    if (bucket.count >= 60) return false;
    bucket.count++;
    if (mcpRate.size > 512) for (const [key, value] of mcpRate) if (now - value.started >= 60_000) mcpRate.delete(key);
    return true;
  };
  const validMcpOrigin = (origin: string, req: IncomingMessage): boolean => {
    try {
      const secure = actorOf(req) === 'ingress' || isSecure(req);
      const parsed = new URL(origin);
      const host = req.headers.host;
      if (!host || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
      const protocol = secure ? 'https:' : 'http:';
      return parsed.protocol === protocol && parsed.host.toLowerCase() === new URL(protocol + '//' + host).host.toLowerCase();
    } catch { return false; }
  };
  const mcpRoute = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    if (url.pathname !== '/mcp') return false;
    if (url.search) throw new HttpError(400, 'invalid_request');
    if (!config.mcp.enabled) throw new HttpError(404, 'not_found');
    const method = req.method ?? 'GET';
    // POST only: the stateless server has nothing to push, and an open GET stream would outlive revocation.
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    if (actorOf(req) !== 'ingress' && !isSecure(req)) throw new HttpError(403, 'https_required');
    const origin = req.headers.origin;
    if (origin !== undefined && (typeof origin !== 'string' || !validMcpOrigin(origin, req))) throw new HttpError(403, 'origin_not_allowed');
    const authorization = req.headers.authorization;
    const match = typeof authorization === 'string' ? /^Bearer (fh_mcp_[A-Za-z0-9_-]{43})$/.exec(authorization) : null;
    const principal = match ? authenticateMcpCredential(db, match[1]) : null;
    if (!principal) {
      res.writeHead(401, { ...SECURITY_HEADERS, 'www-authenticate': 'Bearer', 'cache-control': 'no-store' });
      res.end(); return true;
    }
    if (!mcpRateAllowed(principal.id)) {
      res.writeHead(429, { ...SECURITY_HEADERS, 'retry-after': '60', 'cache-control': 'no-store' });
      res.end(); return true;
    }
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    res.setHeader('cache-control', 'no-store');
    await handleMcpRequest(req, res, { db, config, ha, principal, now: deps.now, onBindingsChanged: () => bindingsChanged(true) });
    return true;
  };

  const broadcast = (event: string, data: unknown): void => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) c.write(frame);
  };

  ha?.on('status', (connected: boolean) => broadcast('ha', { connected }));
  ha?.on('state', (id: string, state: any) => {
    if (state && id === weatherEntity) broadcast('weather', weatherPublic(state));
  });

  ha?.on('state', (id: string, state: any) => {
    if (state && visible.has(id)) broadcast('entity', entityView(state, viewCtx));
  });

  const heartbeat = setInterval(() => {
    for (const c of clients) c.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  const clientAddress = (req: IncomingMessage): string => clientAddressOf(req, config.trustedProxies ?? []);
  const isSecure = (req: IncomingMessage): boolean => isSecureRequest(req, config.trustedProxies ?? []);

  // SECURITY: ingress actor always uses the raw TCP socket peer, never X-Forwarded-For.
  const actorOf = (req: IncomingMessage): 'ingress' | 'direct' =>
    config.trustIngress && peerAddress(req) === config.ingressPeer ? 'ingress' : 'direct';

  const isAdmin = (req: IncomingMessage): boolean => {
    if (actorOf(req) === 'ingress') return true;
    const token = req.headers['x-admin-token'];
    return typeof token === 'string' && sessions.check(token);
  };

  const requireAdmin = (req: IncomingMessage): void => {
    if (!isAdmin(req)) throw new HttpError(401, 'admin_required');
  };

  const mcpAdminRoute = createMcpAdminRoute(db, config, ha, requireAdmin, () => bindingsChanged(true));

  const pinSet = (): boolean => getSecret(db, 'pin_hash') !== null;

  // SECURITY: one place checks a PIN, so login and pairing approval share the same budget.
  // Answers the request itself (429) or throws (401) when refused.
  const checkPin = async (req: IncomingMessage, res: ServerResponse, pin: unknown): Promise<boolean> => {
    const stored = getSecret(db, 'pin_hash');
    if (!stored) throw new HttpError(409, 'pin_not_set');
    const scope = screens.identify(req) === null ? 'open' : 'paired';
    const address = clientAddress(req);
    const locked = (): boolean => {
      const lock = limiter.remainingLockMs(scope, address);
      if (lock > 0) sendJson(res, 429, { error: 'locked', retry_after_s: Math.ceil(lock / 1000) });
      return lock > 0;
    };
    if (locked()) return false;
    // Reserve the attempt synchronously, before the async scrypt check (see LoginLimiter).
    if (!limiter.tryBegin(scope, address)) {
      if (!locked()) sendJson(res, 429, { error: 'busy', retry_after_s: 1 });
      return false;
    }
    let ok = false;
    let lockedForMs = 0;
    try {
      ok = isValidPinFormat(pin) && (await verifyPin(pin, stored));
    } finally {
      lockedForMs = limiter.finish(ok, scope, address);
    }
    if (ok) return true;
    log.warn('admin pin refused', { actor: actorOf(req) });
    if (lockedForMs) home?.notifyLockout(address, Math.ceil(lockedForMs / 60_000));
    // The failure that starts the lock says so at once, so the wall shows the countdown instead of "wrong PIN".
    if (locked()) return false;
    throw new HttpError(401, 'wrong_pin');
  };

  const screens = createScreens({
    db,
    log,
    now: deps.now ? () => deps.now!().getTime() : undefined,
    language: () => readSettings(db).language,
    pinSet,
    isIngress: (req) => actorOf(req) === 'ingress',
    isAdmin,
    requireAdmin,
    checkPin,
    clientAddress,
    isSecure,
    onChange: () => broadcast('screens', {}),
  });

  const familyRoute = createFamilyRoutes({
    db,
    ha,
    log,
    now: deps.now ?? (() => new Date()),
    requireAdmin,
    broadcast,
    changed: () => deps.onFamilyChange?.(),
    onPending: (title) => home?.notifyPending(title),
  });

  const agendaRoute = createAgendaRoutes({
    db,
    ha,
    calendar: ha && config.ha.restUrl ? new HaCalendar(ha, config.ha.restUrl, config.ha.token) : null,
    restUrl: config.ha.restUrl,
    token: config.ha.token,
    log,
    now: deps.now ?? (() => new Date()),
    requireAdmin,
    broadcast,
  });

  // SECURITY: same "offered" rule as the device picker (exists, not hidden/disabled/a device setting).
  const offered = async (id: string): Promise<boolean> => {
    if (!ha?.states.has(id)) return false;
    return registry ? registry.catalog().then((c) => c.entities.some((e) => e.entity_id === id), () => true) : true;
  };
  const insights = createInsightsRoutes({
    db,
    ha,
    log,
    now: deps.now ?? (() => new Date()),
    requireAdmin,
    broadcast,
    offered,
    isVisible: (id) => visible.has(id),
    stateText: (id, state, dc) => meta?.stateText(id, state, dc) ?? null,
  });

  home = new HomeService({
    db, ha, meta, log, now: deps.now ?? (() => new Date()), broadcast,
    alerts: insights.alerts,
    familyChanged: () => deps.onFamilyChange?.(),
  });
  const homeRoute = createHomeRoutes({
    db, ha, meta, home, log, requireAdmin, isBound: (id) => bound.has(id), visible: () => visible, controlAllowed,
  });

  const adventRoute = createAdventRoutes({ db, ha, log, now: deps.now ?? (() => new Date()), isAdmin, requireAdmin, broadcast });

  /** Items of a device widget changed: browsers reload; sensor charts are re-read when `charts` may have changed. */
  const bindingsChanged = (charts: boolean): void => {
    refreshBound();
    home?.reload();
    broadcast('bindings', {});
    if (charts) insights.chartsChanged();
  };

  deps.frame?.setOptions(() => {
    const s = readSettings(db);
    return { albums: s.frame_albums, onThisDay: s.frame_on_this_day, timeZone: s.time_zone };
  });
  const mediaRoute = createMediaRoutes({
    ha,
    log,
    restUrl: config.ha.restUrl,
    token: config.ha.token,
    // Cameras: in a widget, or chosen for the NVR view (settings). Never controllable through /api/control.
    // SECURITY: NVR cameras only while the NVR module is on.
    isBound: (id) => bound.has(id) || (id.startsWith('camera.') && nvrCameras().includes(id)),
    controlAllowed,
    radio: () => readSettings(db).radio_presets,
  });
  const frameRoute = createFrameRoutes(deps.frame ?? null, requireAdmin);

  const plansRoute = createPlansRoutes({
    db,
    ha,
    log,
    dataDir: config.dataDir,
    restUrl: config.ha.restUrl,
    token: config.ha.token,
    requireAdmin,
    offered,
    changed: () => {
      refreshBound();
      broadcast('bindings', {});
    },
  });

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const method = req.method ?? 'GET';
    const path = url.pathname;
    if (!path.startsWith('/api/')) return false;

    if (method !== 'GET' && method !== 'HEAD' && req.headers['x-fh'] !== '1') {
      throw new HttpError(403, 'csrf');
    }

    if (await mcpAdminRoute(req, res, method, path)) return true;
    if (await screens.route(req, res, method, path, url)) return true;
    if (await familyRoute(req, res, method, path, url)) return true;
    if (await agendaRoute(req, res, method, path)) return true;
    if (await plansRoute(req, res, method, path)) return true;
    if (await insights.route(req, res, method, path, url)) return true;
    if (await frameRoute(req, res, method, path)) return true;
    if (await mediaRoute(req, res, method, path)) return true;
    if (await homeRoute(req, res, method, path)) return true;
    if (await adventRoute(req, res, method, path)) return true;

    // ---- backup / restore (backup.ts). SECURITY: admin only; CSRF header checked above for the restore.
    if (path === '/api/admin/backup' && method === 'GET') {
      requireAdmin(req);
      const now = new Date();
      const body = JSON.stringify(createBackup(db, config.dataDir, now));
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="${backupFileName(now)}"`,
        'cache-control': 'no-store',
      });
      res.end(body);
      log.info('backup downloaded', { actor: actorOf(req) });
      return true;
    }
    if (path === '/api/admin/restore' && method === 'POST') {
      requireAdmin(req);
      if (restoring) throw new HttpError(409, 'busy');
      restoring = true;
      try {
        const input = await readJson(req, MAX_RESTORE_BYTES);
        const r = restoreBackup(db, config.dataDir, input);
        // Everything cached in memory follows the restored database; browsers reload the page.
        weatherEntity = readSettings(db).weather_entity;
        refreshBound();
        insights.reload();
        agendaRoute.reload();
        deps.onFamilyChange?.();
        log.info('backup restored', { actor: actorOf(req) });
        sendJson(res, 200, { ok: true, counts: r.counts });
        broadcast('reload', {});
      } catch (e) {
        if (e instanceof BackupError) throw new HttpError(e.status, e.message);
        throw e;
      } finally {
        restoring = false;
      }
      return true;
    }

    if (method === 'GET' && path === '/api/health') {
      sendJson(res, 200, { ok: true, ha: ha?.connected ?? false });
      return true;
    }

    if (method === 'GET' && path === '/api/bootstrap') {
      if (actorOf(req) === 'direct') screens.renew(req, res);
      sendJson(res, 200, {
        settings: readSettings(db),
        ha: { configured: ha !== null, connected: ha?.connected ?? false },
        actor: actorOf(req),
        admin: isAdmin(req),
        pinSet: pinSet(),
      });
      return true;
    }

    if (method === 'GET' && path === '/api/events') {
      if (clients.size >= 20) throw new HttpError(503, 'too_many_clients');
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      res.write(`event: hello\ndata: ${JSON.stringify({ ha: ha?.connected ?? false })}\n\n`);
      return true;
    }

    // NVR view: the chosen cameras in order, name + live-stream flag only (the pictures come
    // through /api/camera/<id>/snapshot|stream). Public like the wall. A camera missing in HA stays in the list as
    // unavailable, so the grid keeps its order.
    if (method === 'GET' && path === '/api/nvr') {
      const cameras = nvrCameras().map((id) => {
        const st = ha?.states.get(id);
        if (!st) return { entity_id: id, name: id, stream: false, available: false };
        const v = entityView(st, viewCtx);
        return { entity_id: id, name: v.name, stream: !!v.stream, available: st.state !== 'unavailable' };
      });
      sendJson(res, 200, { cameras });
      return true;
    }

    // Weather sheet: the card's forecast (hourly when the entity has it) plus the 7-day one. Public, cached.
    if (method === 'GET' && path === '/api/weather/week') {
      if (!weather) {
        sendJson(res, 200, { hourly: [], daily: [] });
        return true;
      }
      const [w, daily] = await Promise.all([weather.get(), weather.daily()]);
      sendJson(res, 200, { hourly: w.available && w.forecastType === 'hourly' ? w.forecast ?? [] : [], daily });
      return true;
    }
    if (method === 'GET' && path === '/api/weather') {
      sendJson(res, 200, weather ? await weather.get() : { available: false, reason: 'ha_unavailable' });
      return true;
    }

    if (method === 'POST' && path === '/api/admin/pin') {
      const body = (await readJson(req)) as { pin?: unknown };
      if (!isValidNewPin(body.pin)) throw new HttpError(400, 'invalid_pin');
      if (!pinSet()) {
        // First-time PIN can only be created from inside Home Assistant (ingress), never from the kiosk.
        if (actorOf(req) !== 'ingress') throw new HttpError(403, 'ha_admin_required');
      } else {
        requireAdmin(req);
      }
      setSecret(db, 'pin_hash', await hashPin(body.pin));
      sessions.clear();
      limiter.reset();
      log.info('admin pin updated', { actor: actorOf(req) });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === 'POST' && path === '/api/admin/login') {
      if (!pinSet()) throw new HttpError(409, 'pin_not_set');
      const body = (await readJson(req)) as { pin?: unknown };
      if (!(await checkPin(req, res, body.pin))) return true;
      sendJson(res, 200, { token: sessions.create(), idle_timeout_s: sessions.idleMs / 1000 });
      return true;
    }

    if (method === 'POST' && path === '/api/admin/logout') {
      const t = req.headers['x-admin-token'];
      sessions.revoke(typeof t === 'string' ? t : undefined);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === 'GET' && path === '/api/admin/ha-entities') {
      requireAdmin(req);
      const domain = url.searchParams.get('domain') ?? '';
      if (!/^[a-z_]+$/.test(domain)) throw new HttpError(400, 'invalid_domain');
      const list = [...(ha?.states.values() ?? [])]
        .filter((s) => s.entity_id.startsWith(`${domain}.`))
        .slice(0, 500)
        .map((s) => ({
          entity_id: s.entity_id,
          name: typeof s.attributes.friendly_name === 'string' ? s.attributes.friendly_name : s.entity_id,
        }));
      sendJson(res, 200, { entities: list });
      return true;
    }

    if (method === 'PUT' && path === '/api/settings') {
      requireAdmin(req);
      const checked = validateSettingsPatch(await readJson(req), readSettings(db));
      if (!checked.ok) throw new HttpError(400, checked.error);
      // SECURITY: NVR cameras must be offered by the picker (exist, not hidden / disabled), like a widget item.
      if (checked.patch.nvr_cameras) {
        for (const id of checked.patch.nvr_cameras) if (!(await offered(id))) throw new HttpError(400, 'invalid_nvr_cameras');
      }
      // A button that opens one camera: it must be an NVR camera (only those the wall may fetch), now and after the patch.
      if (checked.patch.buttons || checked.patch.triggers || checked.patch.nvr_cameras) {
        const cur = readSettings(db);
        const cams = checked.patch.nvr_cameras ?? cur.nvr_cameras;
        const bad = (list: Array<{ camera_id?: string | null }>) => list.some((b) => b.camera_id && !cams.includes(b.camera_id));
        if (bad(checked.patch.buttons ?? cur.buttons)) throw new HttpError(400, checked.patch.buttons ? 'invalid_buttons' : 'camera_in_button');
        if (bad(checked.patch.triggers ?? cur.triggers)) throw new HttpError(400, checked.patch.triggers ? 'invalid_triggers' : 'camera_in_button');
      }
      // SECURITY: a virtual button watches only entities the picker offers (exist, not hidden / disabled / config).
      if (checked.patch.triggers) {
        for (const t of checked.patch.triggers) {
          for (const c of [t.when, t.and]) if (c && !(await offered(c.entity_id))) throw new HttpError(400, 'invalid_triggers');
        }
      }
      // SECURITY: the advent scene / script must be offered by the picker (exists, not hidden / disabled).
      if (checked.patch.advent?.scene && checked.patch.advent.scene !== readSettings(db).advent.scene && !(await offered(checked.patch.advent.scene))) {
        throw new HttpError(400, 'invalid_advent');
      }
      const settings = writeSettings(db, checked.patch);
      weatherEntity = settings.weather_entity;
      if ('weather_entity' in checked.patch) weather?.invalidate();
      if ('mqtt_enabled' in checked.patch || 'time_zone' in checked.patch) deps.onFamilyChange?.();
      if ('time_zone' in checked.patch) broadcast('family', {});
      if (Object.keys(checked.patch).some((k) => (HOME_KEYS as string[]).includes(k) || ['language', 'modules', 'frame_enabled', 'nvr_cameras', 'time_zone'].includes(k))) {
        home?.reload();
        refreshBound();
        if ('language' in checked.patch) void meta?.refresh(true);
        broadcast('bindings', {});
      }
      broadcast('settings', settings);
      sendJson(res, 200, settings);
      return true;
    }

    if (method === 'GET' && path === '/api/dashboard') {
      const page = url.searchParams.get('page') ?? 'main';
      if (!/^[a-z0-9_-]{1,32}$/.test(page)) throw new HttpError(400, 'invalid_page');
      // Device widgets: every widget's items; `group_id` says which widget (page 'g<id>').
      const groups = listGroups(db).filter((g) => !g.hidden).map(({ id, name, style }) => ({ id, name, style }));
      const visibleGroupPages = new Set(groups.map((g) => `g${g.id}`));
      const bindings = listBindings(db)
        .filter((b) => !b.hidden && visibleGroupPages.has(b.page))
        .map((b) => ({ ...b, group_id: Number(b.page.slice(1)), kind: kindOf(b.entity_id) }));
      const entities: Record<string, unknown> = {};
      const plans = page === 'main' ? listPlans(db).map(publicPlan) : [];
      const ids = new Set([...bindings.map((b) => b.entity_id), ...plans.flatMap((p) => p.items.map((i) => i.entity_id)), ...visible]);
      for (const id of ids) {
        const st = ha?.states.get(id);
        if (st) entities[id] = entityView(st, viewCtx);
      }
      sendJson(res, 200, { bindings, groups, entities, plans });
      return true;
    }

    if (method === 'POST' && path === '/api/control') {
      const check = checkServiceCall(await readJson(req));
      if (!check.ok) throw new HttpError(400, check.error);
      // Only entities someone deliberately added in Admin can be controlled, even from the kiosk.
      if (!bound.has(check.entityId)) throw new HttpError(403, 'not_bound');
      if (!ha?.connected) throw new HttpError(503, 'ha_unavailable');
      // SECURITY: a source must be one the device itself lists (no free text reaches the integration).
      if (check.domain === 'media_player' && check.service === 'select_source') {
        const list = ha.states.get(check.entityId)?.attributes.source_list;
        if (!Array.isArray(list) || !list.includes(check.data.source)) throw new HttpError(400, 'unknown_source');
      }
      // SECURITY: every other "pick from a list" value must be one the entity itself lists.
      const listed: Array<[string, string]> = [['effect', 'effect_list'], ['sound_mode', 'sound_mode_list'], ['fan_speed', 'fan_speed_list'], ['preset_mode', 'preset_modes'], ['option', 'options']];
      for (const [key, attr] of listed) {
        if (!(key in check.data)) continue;
        const list = ha.states.get(check.entityId)?.attributes[attr];
        if (!Array.isArray(list) || !list.includes(check.data[key])) throw new HttpError(400, `unknown_${key}`);
      }
      if (!controlAllowed()) throw new HttpError(429, 'rate_limited');
      try {
        await ha.callService(check.domain, check.service, check.data, check.entityId);
      } catch (e) {
        log.warn('control failed', { service: `${check.domain}.${check.service}`, entity: check.entityId, error: errorMessage(e) });
        throw new HttpError(502, 'ha_error');
      }
      log.info('control', { service: `${check.domain}.${check.service}`, entity: check.entityId });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === 'GET' && path === '/api/admin/catalog') {
      requireAdmin(req);
      if (!registry || !ha?.connected) throw new HttpError(503, 'ha_unavailable');
      try {
        const cat = await registry.catalog();
        // Entities silent for more than 7 days are left out unless the parent asks for all of them.
        const all = url.searchParams.get('all') === '1';
        sendJson(res, 200, { ...cat, entities: all ? cat.entities : cat.entities.filter((e) => !e.stale), hidden_stale: all ? 0 : cat.entities.filter((e) => e.stale).length, bound: [...boundEntityIds(db)] });
      } catch (e) {
        log.warn('catalog failed', { error: errorMessage(e) });
        throw new HttpError(502, 'ha_error');
      }
      return true;
    }

    if (method === 'POST' && path === '/api/admin/bindings') {
      requireAdmin(req);
      const body = (await readJson(req)) as { entity_id?: unknown; group?: unknown; display?: unknown };
      if (typeof body !== 'object' || body === null || Object.keys(body).some((k) => !['entity_id', 'group', 'display'].includes(k))) throw new HttpError(400, 'invalid_body');
      const id = body.entity_id;
      if (typeof id !== 'string' || !/^[a-z_]+\.[a-z0-9_]+$/.test(id)) throw new HttpError(400, 'invalid_entity');
      if (!kindOf(id)) throw new HttpError(400, 'domain_not_allowed');
      if (body.group !== undefined && (!Number.isInteger(body.group) || !getGroup(db, body.group as number))) throw new HttpError(404, 'group_not_found');
      if (body.display !== undefined && body.display !== null && body.display !== 'chart') throw new HttpError(400, 'invalid_display');
      const display = (body.display ?? null) as 'chart' | null;
      if (display && !id.startsWith('sensor.')) throw new HttpError(400, 'chart_sensors_only');
      if (display && countCharts(db) >= MAX_CHARTS) throw new HttpError(409, 'too_many_charts');
      if (!ha?.connected) throw new HttpError(503, 'ha_unavailable');
      if (!ha.states.has(id)) throw new HttpError(404, 'entity_not_found');
      // SECURITY: only what the picker offers (not hidden, disabled or a device setting). If the registry
      // cannot be read (non-admin token), the domain + state checks above still apply.
      if (!(await offered(id))) throw new HttpError(400, 'not_offered');
      if (countBindings(db) >= MAX_BINDINGS) throw new HttpError(409, 'too_many');
      try {
        // No widget named: the first one (created when there is none, e.g. the first device ever).
        const group = body.group === undefined ? defaultGroup(db).id : (body.group as number);
        const b = addBinding(db, groupPage(group), id, display);
        // Adding to a widget an AI proposal had hidden shows it again: the new item must appear.
        db.prepare('UPDATE device_groups SET hidden = 0 WHERE id = ?').run(group);
        refreshBound();
        bindingsChanged(!!display);
        sendJson(res, 201, { ...b, group_id: group, kind: kindOf(id) });
      } catch (e) {
        if ((e as Error).message === 'duplicate') throw new HttpError(409, 'duplicate');
        throw e;
      }
      return true;
    }

    if (method === 'PUT' && path === '/api/admin/bindings-order') {
      requireAdmin(req);
      const body = (await readJson(req)) as { ids?: unknown };
      const ids = body.ids;
      if (!Array.isArray(ids) || ids.length > MAX_BINDINGS || !ids.every((i) => Number.isInteger(i))) {
        throw new HttpError(400, 'invalid_ids');
      }
      // One widget at a time: every id of that widget, in the new order.
      const first = ids.length ? getBinding(db, ids[0] as number) : undefined;
      if (!first || !reorder(db, first.page, ids as number[])) throw new HttpError(409, 'ids_mismatch');
      bindingsChanged(true);
      sendJson(res, 200, { ok: true });
      return true;
    }

    // Device widgets. SECURITY: admin only; names cleaned, style an enum, unknown keys refused.
    if (path === '/api/admin/groups') {
      requireAdmin(req);
      if (method === 'GET') {
        sendJson(res, 200, { groups: listGroups(db) });
        return true;
      }
      if (method === 'POST') {
        const v = validateGroup(await readJson(req));
        if (!v.ok) throw new HttpError(400, v.error);
        if (listGroups(db).length >= MAX_GROUPS) throw new HttpError(409, 'too_many');
        const g = createGroup(db, v.value);
        broadcast('bindings', {});
        sendJson(res, 201, g);
        return true;
      }
      throw new HttpError(405, 'method_not_allowed');
    }
    const groupMatch = /^\/api\/admin\/groups\/(\d+)$/.exec(path);
    if (groupMatch) {
      requireAdmin(req);
      const gid = Number(groupMatch[1]);
      if (method === 'PATCH') {
        const v = validateGroup(await readJson(req));
        if (!v.ok) throw new HttpError(400, v.error);
        const g = updateGroup(db, gid, v.value);
        if (!g) throw new HttpError(404, 'not_found');
        broadcast('bindings', {});
        sendJson(res, 200, g);
        return true;
      }
      if (method === 'DELETE') {
        if (!deleteGroup(db, gid)) throw new HttpError(404, 'not_found');
        refreshBound();
        bindingsChanged(true);
        sendJson(res, 200, { ok: true });
        return true;
      }
      throw new HttpError(405, 'method_not_allowed');
    }

    const bindingMatch = /^\/api\/admin\/bindings\/(\d+)$/.exec(path);
    if (bindingMatch && method === 'PATCH') {
      requireAdmin(req);
      const body = (await readJson(req)) as Record<string, unknown>;
      if (typeof body !== 'object' || body === null || Object.keys(body).some((k) => !['label', 'icon', 'show_name', 'display', 'period', 'presets', 'links', 'size'].includes(k))) throw new HttpError(400, 'invalid_body');
      const patch: BindingPatch = {};
      if ('links' in body) {
        const cur = getBinding(db, Number(bindingMatch[1]));
        if (!cur) throw new HttpError(404, 'not_found');
        if (!cur.entity_id.startsWith('camera.')) throw new HttpError(400, 'links_cameras_only');
        const l = validLinks(meta, ha, cur.entity_id, body.links);
        if (l === undefined) throw new HttpError(400, 'invalid_links');
        patch.links = l;
      }
      if ('period' in body || 'presets' in body) {
        const cur = getBinding(db, Number(bindingMatch[1]));
        if (!cur) throw new HttpError(404, 'not_found');
        if ('period' in body) {
          if (body.period !== null && !isPeriod(body.period)) throw new HttpError(400, 'invalid_period');
          if (!cur.entity_id.startsWith('sensor.')) throw new HttpError(400, 'period_sensors_only');
          patch.period = body.period as string | null;
        }
        if ('presets' in body) {
          const p = cleanPresets(body.presets);
          if (p === undefined) throw new HttpError(400, 'invalid_presets');
          if (!cur.entity_id.startsWith('climate.')) throw new HttpError(400, 'presets_climate_only');
          patch.presets = p;
        }
      }
      if ('display' in body) {
        if (body.display !== null && body.display !== 'chart') throw new HttpError(400, 'invalid_display');
        const cur = getBinding(db, Number(bindingMatch[1]));
        if (!cur) throw new HttpError(404, 'not_found');
        if (body.display === 'chart' && !cur.entity_id.startsWith('sensor.')) throw new HttpError(400, 'chart_sensors_only');
        if (body.display === 'chart' && cur.display !== 'chart' && countCharts(db) >= MAX_CHARTS) throw new HttpError(409, 'too_many_charts');
        patch.display = body.display as 'chart' | null;
      }
      if ('size' in body) {
        if (body.size !== null && !(BINDING_SIZES as readonly unknown[]).includes(body.size)) throw new HttpError(400, 'invalid_size');
        patch.size = body.size as BindingSize | null;
      }
      if ('show_name' in body) {
        if (typeof body.show_name !== 'boolean') throw new HttpError(400, 'invalid_show_name');
        patch.show_name = body.show_name;
      }
      if ('label' in body) {
        const label = cleanLabel(body.label);
        if (label === undefined) throw new HttpError(400, 'invalid_label');
        patch.label = label;
      }
      if ('icon' in body) {
        const icon = cleanIcon(body.icon);
        if (icon === undefined) throw new HttpError(400, 'invalid_icon');
        patch.icon = icon;
      }
      const b = updateBinding(db, Number(bindingMatch[1]), patch);
      if (!b) throw new HttpError(404, 'not_found');
      bindingsChanged(true);
      sendJson(res, 200, b);
      return true;
    }
    if (bindingMatch && method === 'DELETE') {
      requireAdmin(req);
      if (!removeBinding(db, Number(bindingMatch[1]))) throw new HttpError(404, 'not_found');
      refreshBound();
      bindingsChanged(true);
      sendJson(res, 200, { ok: true });
      return true;
    }

    throw new HttpError(404, 'not_found');
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    let rel: string;
    try {
      rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    } catch {
      throw new HttpError(400, 'bad_path');
    }
    const abs = normalize(join(staticRoot, rel));
    if (abs !== staticRoot && !abs.startsWith(staticRoot + sep)) throw new HttpError(403, 'forbidden');
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      throw new HttpError(404, 'not_found');
    }
    if (!stat.isFile()) throw new HttpError(404, 'not_found');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': MIME[extname(abs)] ?? 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    if (req.method === 'HEAD') res.end();
    else createReadStream(abs).pipe(res);
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      // SECURITY: with HTTPS on, the PIN and the screen cookie never travel in clear: plain HTTP is
      // only for Ingress (inside HA) and the health check.
      if (config.tls && !(req.socket as TLSSocket).encrypted && actorOf(req) === 'direct' && req.url !== '/api/health') {
        res.writeHead(403, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`Family Hub: use https:// and the HTTPS port (add-on default: 8143).\n`);
        return;
      }
      if (actorOf(req) === 'direct' && !isLocalHost(req.headers.host, config.allowedHosts)) {
        throw new HttpError(403, 'bad_host');
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      // SECURITY: an unpaired LAN browser gets the app's own files and nothing else, not even read-only.
      if (actorOf(req) === 'direct' && url.pathname.startsWith('/api/') && url.pathname !== '/api/health' && !url.pathname.startsWith('/api/pair/')) {
        const screen = screens.identify(req);
        if (screen === null) {
          screens.clearIfPresent(req, res);
          throw new HttpError(401, 'pairing_required');
        }
        screens.track(screen, res);
      }
      if (await mcpRoute(req, res, url)) return;
      if (await route(req, res, url)) return;
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
      serveStatic(req, res, url.pathname);
    } catch (e) {
      if (e instanceof HttpError) {
        if (!res.headersSent) sendJson(res, e.status, { error: e.message });
      } else {
        log.error('request failed', { error: errorMessage(e) });
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
      }
    }
  };
  const server = createServer(handle);
  const tls = config.tls ? createTlsServer(config.tls, handle, log) : null;

  return {
    server,
    tlsServer: tls?.server ?? null,
    close: () =>
      new Promise<void>((done) => {
        clearInterval(heartbeat);
        tls?.close();
        insights.stop();
        agendaRoute.stop();
        home?.stop();
        for (const c of clients) c.end();
        clients.clear();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
