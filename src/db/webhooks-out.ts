import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export const OUTBOUND_WEBHOOK_MAX_ATTEMPTS = 8;
export const OUTBOUND_WEBHOOK_BASE_DELAY_MS = 15 * 60_000;
export const OUTBOUND_WEBHOOK_MAX_DELAY_MS = 24 * 60 * 60_000;
const CLAIM_LEASE_MS = 2 * 60_000;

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
  next_attempt_at: string | null;
  last_error: string | null;
  locked_at: string | null;
  locked_by: string | null;
};

type DeliveryResult = {
  ok: boolean;
  response_code?: number;
  error?: string;
  retryable?: boolean;
};

function aad(column: string, id: string): string { return `outbound_webhooks.${column}:${id}`; }

function mapRow(row: OutboundWebhookRow): OutboundWebhookRow {
  const encryption = optionalFieldEncryptionFromEnv();
  return {
    ...row,
    target_url: encryption ? encryption.decrypt(row.target_url, aad("target_url", row.id)) : row.target_url,
    payload: encryption ? encryption.decrypt(row.payload, aad("payload", row.id)) : row.payload,
  };
}

function stored(column: string, id: string, value: string): string {
  const encryption = optionalFieldEncryptionFromEnv();
  return encryption ? encryption.encrypt(value, aad(column, id)) : value;
}

/** Legacy/admin recording helper retained for audit and migration tests. */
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
       (id, tenant_id, event, target_url, payload, status, response_code, attempts, created_at, delivered_at,
        next_attempt_at, last_error, locked_at, locked_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`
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

/** Persist the event before attempting delivery so failures survive restarts. */
export function enqueueOutboundWebhook(input: {
  event: string;
  target_url: string;
  payload: unknown;
}): string {
  const id = newId("owh");
  const ts = nowIso();
  getDb().prepare(
    `INSERT INTO outbound_webhooks
     (id, tenant_id, event, target_url, payload, status, response_code, attempts, created_at, delivered_at,
      next_attempt_at, last_error, locked_at, locked_by)
     VALUES (?, ?, ?, ?, ?, 'queued', NULL, 0, ?, NULL, ?, NULL, NULL, NULL)`
  ).run(
    id,
    getTenantId(),
    input.event,
    stored("target_url", id, input.target_url),
    stored("payload", id, JSON.stringify(input.payload)),
    ts,
    ts
  );
  return id;
}

/** List candidate IDs only; claimOutboundWebhook performs the atomic lease. */
export function listDueOutboundWebhookIds(limit = 20): string[] {
  const now = nowIso();
  const staleLock = new Date(Date.now() - CLAIM_LEASE_MS).toISOString();
  const rows = getDb().prepare(
    `SELECT id FROM outbound_webhooks
     WHERE tenant_id = ?
       AND status IN ('queued', 'retry', 'failed', 'error')
       AND attempts < ?
       AND COALESCE(next_attempt_at, created_at) <= ?
       AND (locked_at IS NULL OR locked_at <= ?)
     ORDER BY COALESCE(next_attempt_at, created_at), created_at
     LIMIT ?`
  ).all(getTenantId(), OUTBOUND_WEBHOOK_MAX_ATTEMPTS, now, staleLock, Math.max(1, Math.min(limit, 100))) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Atomically lease a due row. The two-minute lease recovers work after a crash. */
export function claimOutboundWebhook(id: string, workerId: string): OutboundWebhookRow | null {
  const db = getDb();
  const now = nowIso();
  const staleLock = new Date(Date.now() - CLAIM_LEASE_MS).toISOString();
  db.exec("BEGIN IMMEDIATE;");
  try {
    const row = db.prepare(
      `SELECT * FROM outbound_webhooks
       WHERE id = ? AND tenant_id = ?
         AND status IN ('queued', 'retry', 'failed', 'error')
         AND attempts < ?
         AND COALESCE(next_attempt_at, created_at) <= ?
         AND (locked_at IS NULL OR locked_at <= ?)`
    ).get(id, getTenantId(), OUTBOUND_WEBHOOK_MAX_ATTEMPTS, now, staleLock) as OutboundWebhookRow | undefined;
    if (!row) {
      db.exec("COMMIT;");
      return null;
    }
    const claimed = db.prepare(
      "UPDATE outbound_webhooks SET locked_at = ?, locked_by = ? WHERE id = ? AND tenant_id = ? AND (locked_at IS NULL OR locked_at <= ?)"
    ).run(now, workerId, id, getTenantId(), staleLock);
    if (Number(claimed.changes) !== 1) {
      db.exec("COMMIT;");
      return null;
    }
    const fresh = db.prepare(
      "SELECT * FROM outbound_webhooks WHERE id = ? AND tenant_id = ? AND locked_by = ?"
    ).get(id, getTenantId(), workerId) as OutboundWebhookRow | undefined;
    db.exec("COMMIT;");
    return fresh ? mapRow(fresh) : null;
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
}

/** Finalize one attempt; failures are retried with bounded exponential backoff. */
export function finishOutboundWebhookAttempt(
  id: string,
  workerId: string,
  result: DeliveryResult
): boolean {
  const db = getDb();
  const row = db.prepare(
    "SELECT attempts FROM outbound_webhooks WHERE id = ? AND tenant_id = ? AND locked_by = ?"
  ).get(id, getTenantId(), workerId) as { attempts: number } | undefined;
  if (!row) return false;

  const attempts = Number(row.attempts) + 1;
  const now = nowIso();
  const retry = !result.ok && result.retryable !== false && attempts < OUTBOUND_WEBHOOK_MAX_ATTEMPTS;
  const delay = Math.min(
    OUTBOUND_WEBHOOK_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1),
    OUTBOUND_WEBHOOK_MAX_DELAY_MS
  );
  const nextAttempt = retry ? new Date(Date.now() + delay).toISOString() : null;
  const status = result.ok ? "delivered" : retry ? "retry" : "dead_letter";
  const lastError = result.ok ? null : (result.error || "delivery_failed").slice(0, 200);
  const updated = db.prepare(
    `UPDATE outbound_webhooks SET
       status = ?, response_code = ?, attempts = ?, delivered_at = CASE WHEN ? THEN ? ELSE delivered_at END,
       next_attempt_at = ?, last_error = ?, locked_at = NULL, locked_by = NULL
     WHERE id = ? AND tenant_id = ? AND locked_by = ?`
  ).run(
    status,
    result.response_code ?? null,
    attempts,
    result.ok ? 1 : 0,
    result.ok ? now : null,
    nextAttempt,
    lastError,
    id,
    getTenantId(),
    workerId
  );
  return Number(updated.changes) === 1;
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
