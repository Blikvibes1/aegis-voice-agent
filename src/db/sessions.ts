import { getDb, nowIso } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type SessionRecord = {
  id: string;
  tenant_id: string;
  messages: unknown[];
  meta: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  expires_at: string;
};

type SessionRow = {
  id: string;
  tenant_id: string;
  messages: string;
  meta: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
};

function mapRow(r: SessionRow): SessionRecord {
  return {
    id: r.id,
    tenant_id: r.tenant_id,
    messages: JSON.parse(r.messages) as unknown[],
    meta: JSON.parse(r.meta) as Record<string, unknown>,
    created_at: r.created_at,
    updated_at: r.updated_at,
    expires_at: r.expires_at,
  };
}

export function getSession(id: string): SessionRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM sessions WHERE id = ? AND tenant_id = ?")
    .get(id, getTenantId()) as SessionRow | undefined;
  if (!row) return null;
  if (row.expires_at < nowIso()) {
    deleteSession(id);
    return null;
  }
  return mapRow(row);
}

export function saveSession(
  id: string,
  messages: unknown[],
  meta: Record<string, unknown> = {},
  ttlMs = DEFAULT_TTL_MS
): SessionRecord {
  const existing = getDb()
    .prepare("SELECT * FROM sessions WHERE id = ? AND tenant_id = ?")
    .get(id, getTenantId()) as SessionRow | undefined;
  const ts = nowIso();
  const expires = new Date(Date.now() + ttlMs).toISOString();
  const tenant = getTenantId();

  if (existing) {
    getDb()
      .prepare(
        `UPDATE sessions
         SET messages = ?, meta = ?, updated_at = ?, expires_at = ?
         WHERE id = ? AND tenant_id = ?`
      )
      .run(
        JSON.stringify(messages),
        JSON.stringify({ ...JSON.parse(existing.meta), ...meta }),
        ts,
        expires,
        id,
        tenant
      );
  } else {
    getDb()
      .prepare(
        `INSERT INTO sessions (id, tenant_id, messages, meta, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        tenant,
        JSON.stringify(messages),
        JSON.stringify(meta),
        ts,
        ts,
        expires
      );
  }

  return getSession(id)!;
}

export function deleteSession(id: string): void {
  getDb()
    .prepare("DELETE FROM sessions WHERE id = ? AND tenant_id = ?")
    .run(id, getTenantId());
}

export function purgeExpiredSessions(): number {
  const result = getDb()
    .prepare("DELETE FROM sessions WHERE expires_at < ?")
    .run(nowIso());
  return Number(result.changes ?? 0);
}
