import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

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

function aad(column: string, id: string): string { return `outbound_webhooks.${column}:${id}`; }

function mapRow(row: OutboundWebhookRow): OutboundWebhookRow {
  const encryption = optionalFieldEncryptionFromEnv();
  return { ...row, target_url: encryption ? encryption.decrypt(row.target_url, aad("target_url", row.id)) : row.target_url, payload: encryption ? encryption.decrypt(row.payload, aad("payload", row.id)) : row.payload };
}

function stored(column: string, id: string, value: string): string {
  const encryption = optionalFieldEncryptionFromEnv();
  return encryption ? encryption.encrypt(value, aad(column, id)) : value;
}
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
      stored("target_url", id, input.target_url),
      stored("payload", id, JSON.stringify(input.payload)),
      input.status,
      input.response_code ?? null,
      input.attempts ?? 1,
      ts,
      input.delivered ? ts : null
    );
  return id;
}

export function listOutboundWebhooks(limit = 50): OutboundWebhookRow[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM outbound_webhooks WHERE tenant_id = ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(getTenantId(), limit) as OutboundWebhookRow[];
  return rows.map(mapRow);
}
