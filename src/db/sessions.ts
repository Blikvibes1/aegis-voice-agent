import { getDb, nowIso } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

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

function aad(column: string, id: string): string { return `sessions.${column}:${id}`; }

function mapRow(r: SessionRow): SessionRecord {
  const encryption = optionalFieldEncryptionFromEnv();
  const messages = encryption ? encryption.decrypt(r.messages, aad("messages", r.id)) : r.messages;
  const meta = encryption ? encryption.decrypt(r.meta, aad("meta", r.id)) : r.meta;
  return {
    id: r.id,
    tenant_id: r.tenant_id,
    messages: JSON.parse(messages) as unknown[],
    meta: JSON.parse(meta) as Record<string, unknown>,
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
  const encryption = optionalFieldEncryptionFromEnv();
  const messagesJson = JSON.stringify(messages);
  const storedMessages = encryption ? encryption.encrypt(messagesJson, aad("messages", id)) : messagesJson;
  const existingMeta = existing ? (encryption ? encryption.decrypt(existing.meta, aad("meta", id)) : existing.meta) : "{}";
  const mergedMeta = JSON.stringify({ ...JSON.parse(existingMeta), ...meta });
  const storedMeta = encryption ? encryption.encrypt(mergedMeta, aad("meta", id)) : mergedMeta;

  if (existing) {
    getDb()
      .prepare(
        `UPDATE sessions
         SET messages = ?, meta = ?, updated_at = ?, expires_at = ?
         WHERE id = ? AND tenant_id = ?`
      )
      .run(
        storedMessages,
        storedMeta,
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
        storedMessages,
        storedMeta,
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
