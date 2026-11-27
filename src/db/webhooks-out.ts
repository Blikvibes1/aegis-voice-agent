import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

export type OutboundWebhookRow = {
  id: string;
  tenant_id: string;
  event: string;
  target_url: string;
  payload: string;
  status: string;
  response_code: number | null;
  attempts: number;
  created_at: string;
  delivered_at: string | null;
};

export function recordOutboundWebhook(input: {
  event: string;
  target_url: string;
  payload: unknown;
  status: string;
  response_code?: number;
  attempts?: number;
  delivered?: boolean;
}): string {
  const id = newId("owh");
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO outbound_webhooks
       (id, tenant_id, event, target_url, payload, status, response_code, attempts, created_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      getTenantId(),
      input.event,
      input.target_url,
      JSON.stringify(input.payload),
      input.status,
      input.response_code ?? null,
      input.attempts ?? 1,
      ts,
      input.delivered ? ts : null
    );
  return id;
}

export function listOutboundWebhooks(limit = 50): OutboundWebhookRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM outbound_webhooks WHERE tenant_id = ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(getTenantId(), limit) as OutboundWebhookRow[];
}
