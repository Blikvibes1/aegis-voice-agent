import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

export function audit(
  action: string,
  detail: Record<string, unknown> = {},
  actor?: string
): void {
  getDb()
    .prepare(
      `INSERT INTO audit_log (id, tenant_id, action, actor, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      newId("aud"),
      getTenantId(),
      action,
      actor ?? null,
      JSON.stringify(detail),
      nowIso()
    );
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
  return getDb().prepare(sql).all(...(args as never[]));
}
