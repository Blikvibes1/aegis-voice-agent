import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

type AuditRow = { id: string; tenant_id: string; action: string; actor: string | null; detail: string; created_at: string };

function aad(column: string, id: string): string { return `audit_log.${column}:${id}`; }

function mapRow(row: AuditRow) {
  const encryption = optionalFieldEncryptionFromEnv();
  return {
    ...row,
    actor: row.actor === null ? null : encryption ? encryption.decrypt(row.actor, aad("actor", row.id)) : row.actor,
    detail: encryption ? encryption.decrypt(row.detail, aad("detail", row.id)) : row.detail,
  };
}
export function audit(
  action: string,
  detail: Record<string, unknown> = {},
  actor?: string
): void {
  const id = newId("aud");
  const encryption = optionalFieldEncryptionFromEnv();
  const storedActor = actor === undefined || actor === null ? null : encryption ? encryption.encrypt(actor, aad("actor", id)) : actor;
  const detailJson = JSON.stringify(detail);
  const storedDetail = encryption ? encryption.encrypt(detailJson, aad("detail", id)) : detailJson;
  getDb()
    .prepare(
      `INSERT INTO audit_log (id, tenant_id, action, actor, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(id, getTenantId(), action, storedActor, storedDetail, nowIso());
}

export function listAudit(opts?: { limit?: number; action?: string }) {
  const limit = Math.min(opts?.limit ?? 50, 200);
  let sql = `SELECT * FROM audit_log WHERE tenant_id = ?`;
  const args: unknown[] = [getTenantId()];
  if (opts?.action) {
    sql += ` AND action = ?`;
    args.push(opts.action);
  }
  sql += ` ORDER BY created_at DESC LIMIT ?`;
  args.push(limit);
  const rows = getDb().prepare(sql).all(...(args as never[])) as AuditRow[];
  return rows.map(mapRow);
}
