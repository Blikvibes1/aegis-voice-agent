import { createHash, randomBytes } from "node:crypto";
import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

export type ApiKeyRole = "admin" | "operator" | "readonly";

export type ApiKeyRecord = {
  id: string;
  tenant_id: string;
  key_hash: string;
  key_prefix: string;
  role: ApiKeyRole;
  label: string | null;
  active: number;
  created_at: string;
  last_used_at: string | null;
};

export function hashKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function createApiKey(input: {
  role: ApiKeyRole;
  label?: string;
  tenant_id?: string;
}): { record: ApiKeyRecord; secret: string } {
  const secret = `aegis_${randomBytes(24).toString("base64url")}`;
  const id = newId("key");
  const ts = nowIso();
  const tenant = input.tenant_id ?? getTenantId();
  const key_hash = hashKey(secret);
  const key_prefix = secret.slice(0, 12);
  getDb()
    .prepare(
      `INSERT INTO api_keys
       (id, tenant_id, key_hash, key_prefix, role, label, active, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL)`
    )
    .run(id, tenant, key_hash, key_prefix, input.role, input.label ?? null, ts);
  const record = getDb()
    .prepare("SELECT * FROM api_keys WHERE id = ?")
    .get(id) as ApiKeyRecord;
  return { record, secret };
}

export function lookupApiKey(
  raw: string
): { tenant_id: string; role: ApiKeyRole; id: string } | null {
  if (!raw) return null;
  const key_hash = hashKey(raw);
  const row = getDb()
    .prepare(
      `SELECT * FROM api_keys WHERE key_hash = ? AND active = 1`
    )
    .get(key_hash) as ApiKeyRecord | undefined;
  if (!row) return null;
  getDb()
    .prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`)
    .run(nowIso(), row.id);
  return { tenant_id: row.tenant_id, role: row.role, id: row.id };
}

export function listApiKeys(): Array<Omit<ApiKeyRecord, "key_hash">> {
  const rows = getDb()
    .prepare(
      `SELECT id, tenant_id, key_prefix, role, label, active, created_at, last_used_at
       FROM api_keys WHERE tenant_id = ? ORDER BY created_at DESC`
    )
    .all(getTenantId()) as Array<Omit<ApiKeyRecord, "key_hash">>;
  return rows;
}

export function revokeApiKey(id: string): boolean {
  const r = getDb()
    .prepare(
      `UPDATE api_keys SET active = 0 WHERE id = ? AND tenant_id = ?`
    )
    .run(id, getTenantId());
  return Number(r.changes) > 0;
}
