import { isIP } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// SECURITY: all secrets come from the environment (Supervisor injects SUPERVISOR_TOKEN;
// standalone uses HA_URL + HA_TOKEN). Nothing is hardcoded or written to the DB.
import { existsSync, readFileSync } from 'node:fs';
import type { LogLevel } from './logger.ts';
import { DEFAULT_LOCK_POLICY, type LockPolicy } from './pin.ts';

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  staticDir: string;
  /** Photo frame: read-only photo folder (add-on: the HA media share). Optional so tests can omit it. */
  photosDir?: string;
  /** Photo frame: rendered slides cache; under /tmp so HA backups stay small. */
  frameCacheDir?: string;
  logLevel: LogLevel;
  /** Only requests from this peer address are treated as authenticated HA Ingress traffic. */
  trustIngress: boolean;
  ingressPeer: string;
  /**
   * Extra host names (lower case, no port) that direct clients may use, e.g. a LAN DNS name.
   * IP literals, localhost, single-label names, *.local and *.home.arpa are always accepted.
   */
  allowedHosts: string[];
  /**
   * SECURITY: IP addresses of reverse proxies allowed to supply X-Forwarded-For (for per-client
   * rate limits, PIN lockouts and screen addresses) and X-Forwarded-Proto (for Secure cookies).
   * Never affects ingress actor identification, which always uses the raw TCP socket peer.
   */
  trustedProxies?: string[];
  /** Wrong-PIN locks. Optional so tests can omit it (defaults in pin.ts). */
  pinLock?: LockPolicy;
  /** HTTPS for direct clients; plain HTTP is then only for Ingress and the health check. */
  tls?: { port: number; certFile: string; keyFile: string } | null;
  /** restUrl: HA REST base (read-only calendar listing needs it: the WS API has no list with uids). */
  ha: { mode: 'supervisor' | 'standalone' | 'none'; wsUrl: string; restUrl: string; token: string };
  /** MCP is opt-in; domain allowlists only affect purpose-built read tools. */
  mcp: { enabled: boolean; dashboardAllowedDomains: string[]; deviceControlAllowedDomains: string[] };
  /**
   * MQTT broker. 'supervisor': ask the Supervisor services API (add-on with `services: mqtt:want`).
   * 'env': MQTT_URL (+ MQTT_USERNAME / MQTT_PASSWORD). 'none': MQTT discovery disabled.
   */
  mqtt: { mode: 'supervisor' | 'env' | 'none'; host: string; port: number; tls: boolean; username?: string; password?: string };
}

export function parseMqttUrl(raw: string): { host: string; port: number; tls: boolean } | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'mqtt:' && u.protocol !== 'mqtts:') return null;
    const tls = u.protocol === 'mqtts:';
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port ? Number(u.port) : tls ? 8883 : 1883, tls };
  } catch {
    return null;
  }
}

const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];
const MCP_ELIGIBLE_DOMAINS = ['light', 'switch', 'climate', 'vacuum', 'media_player'] as const;
function parseMcpDomains(envValue: string | undefined, optionValue: unknown, fallback: readonly string[]): string[] {
  const raw: unknown[] = envValue !== undefined ? envValue.split(',')
    : Array.isArray(optionValue) ? optionValue
    : typeof optionValue === 'string' ? optionValue.split(',') : [...fallback];
  const allowed = new Set<string>(MCP_ELIGIBLE_DOMAINS);
  return [...new Set(raw.map((v) => typeof v === 'string' ? v.trim().toLowerCase() : '').filter((v) => allowed.has(v)))];
}

function readOptions(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function toWsUrl(haUrl: string): string {
  const u = new URL(haUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = u.pathname.replace(/\/+$/, '') + '/api/websocket';
  u.search = '';
  u.hash = '';
  return u.toString();
}

const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

export function parseAllowedHosts(env: string | undefined, option: unknown): string[] {
  const raw = [...(env ?? '').split(','), ...(Array.isArray(option) ? option : [])];
  const out = new Set<string>();
  for (const h of raw) {
    const v = typeof h === 'string' ? h.trim().toLowerCase() : '';
    if (v && v.length <= 253 && HOSTNAME_RE.test(v)) out.add(v);
  }
  return [...out];
}

export function parseTrustedProxies(env: string | undefined, option: unknown): string[] {
  const raw = [...(env ?? '').split(','), ...(Array.isArray(option) ? option : [])];
  const out = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim().replace(/^\[|\]$/g, '');
    const ip = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
    if (ip && isIP(ip)) out.add(ip);
  }
  return [...out];
}

/** A whole number from env or the add-on options, kept inside [min, max]. */
function bounded(value: unknown, fallback: number, min: number, max: number): number {
  const n = value === undefined || value === '' ? fallback : Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

export function parsePinLock(env: NodeJS.ProcessEnv, options: Record<string, unknown>): LockPolicy {
  const lockMs = bounded(env.PIN_LOCK_MINUTES ?? options.pin_lock_minutes, DEFAULT_LOCK_POLICY.lockMs / 60_000, 1, 1440) * 60_000;
  const maxLockMs = bounded(env.PIN_LOCK_MAX_HOURS ?? options.pin_lock_max_hours, DEFAULT_LOCK_POLICY.maxLockMs / 3600_000, 1, 168) * 3600_000;
  return {
    maxAttempts: bounded(env.PIN_MAX_ATTEMPTS ?? options.pin_max_attempts, DEFAULT_LOCK_POLICY.maxAttempts, 3, 50),
    lockMs,
    maxLockMs: Math.max(lockMs, maxLockMs),
  };
}

/** SSL_CERT + SSL_KEY (paths), or the add-on's `ssl` option with file names inside HA's /ssl folder. */
export function parseTls(env: NodeJS.ProcessEnv, options: Record<string, unknown>): Config['tls'] {
  const port = bounded(env.TLS_PORT, 8443, 0, 65535);
  if (env.SSL_CERT && env.SSL_KEY) return { port, certFile: env.SSL_CERT, keyFile: env.SSL_KEY };
  if (options.ssl !== true) return null;
  const dir = env.SSL_DIR ?? '/ssl';
  const file = (v: unknown, fallback: string): string => {
    const name = typeof v === 'string' && v.trim() ? v.trim() : fallback;
    return join(dir, name.split('/').includes('..') ? fallback : name);
  };
  return { port, certFile: file(options.certfile, 'fullchain.pem'), keyFile: file(options.keyfile, 'privkey.pem') };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const options = readOptions(env.OPTIONS_FILE ?? '/data/options.json');
  const rawLevel = String(env.LOG_LEVEL ?? options.log_level ?? 'info');
  const logLevel = (LEVELS as string[]).includes(rawLevel) ? (rawLevel as LogLevel) : 'info';

  let ha: Config['ha'] = { mode: 'none', wsUrl: '', restUrl: '', token: '' };
  if (env.SUPERVISOR_TOKEN) {
    ha = { mode: 'supervisor', wsUrl: 'ws://supervisor/core/websocket', restUrl: 'http://supervisor/core', token: env.SUPERVISOR_TOKEN };
  } else if (env.HA_URL && env.HA_TOKEN) {
    ha = { mode: 'standalone', wsUrl: toWsUrl(env.HA_URL), restUrl: env.HA_URL.replace(/\/+$/, ''), token: env.HA_TOKEN };
  }

  let mqtt: Config['mqtt'] = { mode: 'none', host: '', port: 0, tls: false };
  const parsed = env.MQTT_URL ? parseMqttUrl(env.MQTT_URL) : null;
  if (parsed) mqtt = { mode: 'env', ...parsed, username: env.MQTT_USERNAME, password: env.MQTT_PASSWORD };
  else if (env.SUPERVISOR_TOKEN) mqtt = { mode: 'supervisor', host: '', port: 0, tls: false };

  return {
    port: Number(env.PORT ?? 8099),
    host: env.HOST ?? '0.0.0.0',
    dataDir: env.DATA_DIR ?? '/data',
    staticDir: env.STATIC_DIR ?? new URL('../web', import.meta.url).pathname,
    photosDir: env.PHOTOS_DIR ?? '/media/family-photos',
    frameCacheDir: env.FRAME_CACHE_DIR ?? join(tmpdir(), 'family-hub-frame'),
    logLevel,
    trustIngress: env.TRUST_INGRESS ? env.TRUST_INGRESS === 'true' : ha.mode === 'supervisor',
    ingressPeer: env.INGRESS_PEER ?? '172.30.32.2',
    allowedHosts: parseAllowedHosts(env.ALLOWED_HOSTS, options.allowed_hosts),
    trustedProxies: parseTrustedProxies(env.TRUST_PROXY, options.trusted_proxies),
    pinLock: parsePinLock(env, options),
    tls: parseTls(env, options),
    ha,
    mcp: {
      enabled: env.MCP_ENABLED === 'true' || options.mcp_enabled === true,
      dashboardAllowedDomains: parseMcpDomains(env.MCP_DASHBOARD_ALLOWED_DOMAINS, options.mcp_dashboard_allowed_domains, MCP_ELIGIBLE_DOMAINS),
      deviceControlAllowedDomains: parseMcpDomains(env.MCP_DEVICE_CONTROL_ALLOWED_DOMAINS, options.mcp_device_control_allowed_domains, []),
    },
    mqtt,
  };
}

/** Safe to log: never includes the token. */
export function describeConfig(c: Config): Record<string, unknown> {
  return {
    port: c.port,
    dataDir: c.dataDir,
    haMode: c.ha.mode,
    haUrl: c.ha.wsUrl,
    trustIngress: c.trustIngress,
    allowedHosts: c.allowedHosts,
    trustedProxies: c.trustedProxies ?? [],
    https: !!c.tls,
    mqttMode: c.mqtt.mode,
    mcpEnabled: c.mcp.enabled,
    logLevel: c.logLevel,
  };
}
