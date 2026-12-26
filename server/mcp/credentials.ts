import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.ts';

/** Explicit, narrowly scoped MCP permissions. Device control and destructive list operations are not exposed. */
export const MCP_SCOPES = [
  'agenda:read',
  'agenda:write',
  'lists:read',
  'lists:write',
  'dashboard:read',
  'dashboard:write',
  'home:read',
  'devices:read',
  'devices:control',
] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

export interface McpPrincipal {
  id: string;
  name: string;
  scopes: McpScope[];
}

export interface McpCredentialSummary extends McpPrincipal {
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface CreatedMcpCredential extends McpCredentialSummary {
  /** Returned once. Only its SHA-256 hash is persisted. */
  token: string;
}

const TOKEN_PREFIX = 'fh_mcp_';
const TOKEN_RE = /^fh_mcp_[A-Za-z0-9_-]{43}$/;
const DEFAULT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_CREDENTIALS = 50;

const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');
function normalizeScopes(input: unknown): McpScope[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > MCP_SCOPES.length) throw new Error('invalid_scopes');
  const scopes = [...new Set(input)];
  if (scopes.length !== input.length || scopes.some((s) => typeof s !== 'string' || !(MCP_SCOPES as readonly string[]).includes(s))) {
    throw new Error('invalid_scopes');
  }
  return scopes as McpScope[];
}

function readScopes(raw: string): McpScope[] | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || value.length < 1 || value.some((s) => typeof s !== 'string' || !(MCP_SCOPES as readonly string[]).includes(s))) return null;
    const scopes = [...new Set(value)];
    return scopes.length === value.length ? scopes as McpScope[] : null;
  } catch {
    return null;
  }
}

function validateExpiry(expiresAt: string | null | undefined, now: Date): string | null {
  if (expiresAt == null) return null;
  if (expiresAt === '') throw new Error('invalid_expiry');
  if (typeof expiresAt !== 'string') throw new Error('invalid_expiry');
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms) || ms <= now.getTime() || ms > now.getTime() + MAX_TTL_MS) throw new Error('invalid_expiry');
  return new Date(ms).toISOString();
}

export function createMcpCredential(
  db: Db,
  nameInput: unknown,
  scopesInput: unknown,
  expiresAt?: string | null,
  now = new Date(),
): CreatedMcpCredential {
  const name = typeof nameInput === 'string' ? nameInput.trim() : '';
  if (!name || name.length > 48 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('invalid_name');
  const scopes = normalizeScopes(scopesInput);
  const expiry = validateExpiry(expiresAt ?? new Date(now.getTime() + DEFAULT_TTL_MS).toISOString(), now);
  const active = db.prepare(`SELECT COUNT(*) AS count FROM mcp_credentials
    WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`).get(now.toISOString()) as { count: number };
  if (Number(active.count) >= MAX_ACTIVE_CREDENTIALS) throw new Error('credential_limit');
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const id = randomUUID();
  const created = now.toISOString();
  db.prepare(`INSERT INTO mcp_credentials
    (id, name, token_hash, scopes_json, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, name, hashToken(token), JSON.stringify(scopes), created, expiry);
  return { id, name, token, scopes, created_at: created, expires_at: expiry, revoked_at: null, last_used_at: null };
}

export function listMcpCredentials(db: Db): McpCredentialSummary[] {
  const rows = db.prepare(`SELECT id, name, scopes_json, created_at, expires_at, revoked_at, last_used_at
    FROM mcp_credentials ORDER BY created_at DESC, id`).all() as Array<Record<string, unknown>>;
  return rows.flatMap((row) => {
    const scopes = readScopes(String(row.scopes_json));
    if (!scopes) return [];
    return [{
      id: String(row.id), name: String(row.name), scopes,
      created_at: String(row.created_at),
      expires_at: typeof row.expires_at === 'string' ? row.expires_at : null,
      revoked_at: typeof row.revoked_at === 'string' ? row.revoked_at : null,
      last_used_at: typeof row.last_used_at === 'string' ? row.last_used_at : null,
    }];
  });
}

export function revokeMcpCredential(db: Db, id: string, now = new Date()): boolean {
  const result = db.prepare(`UPDATE mcp_credentials SET revoked_at = ?
    WHERE id = ? AND revoked_at IS NULL`).run(now.toISOString(), id);
  return Number(result.changes) === 1;
}

/** Authenticate a bearer token. Unknown, malformed, expired, revoked or corrupt credentials fail closed. */
export function authenticateMcpCredential(
  db: Db,
  tokenInput: unknown,
  requiredScope?: McpScope,
  now = new Date(),
): McpPrincipal | null {
  if (typeof tokenInput !== 'string' || tokenInput.length > 64 || !TOKEN_RE.test(tokenInput)) return null;
  const candidate = Buffer.from(hashToken(tokenInput), 'hex');
  const row = db.prepare(`SELECT id, name, token_hash, scopes_json, expires_at
    FROM mcp_credentials WHERE token_hash = ? AND revoked_at IS NULL`).get(candidate.toString('hex')) as Record<string, unknown> | undefined;
  if (!row || typeof row.token_hash !== 'string') return null;
  const stored = Buffer.from(row.token_hash, 'hex');
  if (stored.length !== candidate.length || !timingSafeEqual(stored, candidate)) return null;
  if (typeof row.expires_at === 'string' && Date.parse(row.expires_at) <= now.getTime()) return null;
  const scopes = readScopes(String(row.scopes_json));
  if (!scopes || (requiredScope && !scopes.includes(requiredScope))) return null;
  db.prepare('UPDATE mcp_credentials SET last_used_at = ? WHERE id = ?').run(now.toISOString(), String(row.id));
  return { id: String(row.id), name: String(row.name), scopes };
}

export function recordMcpAudit(
  db: Db,
  credentialId: string,
  toolName: string,
  scope: McpScope,
  outcome: 'success' | 'error',
  now = new Date(),
): void {
  if (!/^[a-z_]{1,64}$/.test(toolName) || !(MCP_SCOPES as readonly string[]).includes(scope)) throw new Error('invalid_audit_record');
  db.prepare(`INSERT INTO mcp_audit (credential_id, tool_name, scope, occurred_at, outcome) VALUES (?, ?, ?, ?, ?)`)
    .run(credentialId, toolName, scope, now.toISOString(), outcome);
  // Keep the most recent 5,000 metadata-only records; do not log arguments or returned data.
  // Reads and changes are kept apart, so a flood of reads cannot push out the record of a change.
  const read = scope.endsWith(':read') ? 1 : 0;
  db.prepare(`DELETE FROM mcp_audit WHERE (scope LIKE '%:read') = ? AND id NOT IN
    (SELECT id FROM mcp_audit WHERE (scope LIKE '%:read') = ? ORDER BY id DESC LIMIT 5000)`).run(read, read);
}
