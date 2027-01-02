import { getEnv } from "../config/env.js";
import { newId } from "../db/client.js";
import {
  claimOutboundWebhook,
  enqueueOutboundWebhook,
  finishOutboundWebhookAttempt,
  listDueOutboundWebhookIds,
} from "../db/webhooks-out.js";
import { getTenantId } from "../lib/tenant.js";
import { logger } from "../lib/logger.js";

export type AppEvent =
  | "appointment.booked"
  | "appointment.deposit_pending"
  | "appointment.deposit_paid"
  | "appointment.deposit_failed"
  | "appointment.canceled"
  | "appointment.rescheduled"
  | "appointment.confirmed"
  | "appointment.no_show"
  | "waitlist.joined"
  | "waitlist.offered"
  | "ticket.created"
  | "lead.qualified"
  | "call.ended"
  | "review.requested";

async function dispatchOutboundWebhook(id: string): Promise<void> {
  const workerId = newId("whw");
  const row = claimOutboundWebhook(id, workerId);
  if (!row) return;

  const env = getEnv();
  let outcome: {
    ok: boolean;
    response_code?: number;
    error?: string;
    retryable?: boolean;
  };

  try {
    const response = await fetch(row.target_url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "AEGIS-Voice-Agent/2.4",
        "X-Aegis-Event-Id": row.id,
        ...(env.OUTBOUND_WEBHOOK_SECRET
          ? { "X-Aegis-Secret": env.OUTBOUND_WEBHOOK_SECRET }
          : {}),
      },
      body: row.payload,
      signal: AbortSignal.timeout(10_000),
    });
    outcome = {
      ok: response.ok,
      response_code: response.status,
      error: response.ok ? undefined : `http_${response.status}`,
      // 408/429 and server errors are retryable; other 4xx/3xx responses
      // are permanent configuration or request failures.
      retryable: response.status === 408 || response.status === 429 || response.status >= 500,
    };
  } catch (err) {
    outcome = {
      ok: false,
      error: err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network_error",
      retryable: true,
    };
  }

  try {
    const finalized = finishOutboundWebhookAttempt(id, workerId, outcome);
    if (!finalized) {
      logger.warn("outbound webhook lease lost before completion", { event: row.event, delivery_id: id });
      return;
    }
    if (!outcome.ok) {
      logger.warn("outbound webhook delivery deferred", {
        event: row.event,
        delivery_id: id,
        status: outcome.response_code,
        error: outcome.error,
      });
    }
  } catch {
    // The lease expires automatically; a later worker safely retries the row.
    logger.error("outbound webhook result could not be persisted", { event: row.event, delivery_id: id });
  }
}

/** Retry due events from the persistent outbox for the active tenant. */
export async function dispatchDueOutboundWebhooks(limit = 20): Promise<{ attempted: number }> {
  const ids = listDueOutboundWebhookIds(limit);
  const results = await Promise.allSettled(ids.map((id) => dispatchOutboundWebhook(id)));
  const rejected = results.filter((result) => result.status === "rejected").length;
  if (rejected) logger.error("outbound webhook sweep had unhandled delivery errors", { rejected });
  return { attempted: ids.length };
}

/**
 * Persist each target delivery before attempting it. Failed attempts remain in
 * SQLite and are retried by the tenant maintenance worker. X-Aegis-Event-Id
 * is stable across retries so receivers can implement idempotent processing.
 */
export async function emitEvent(
  event: AppEvent,
  payload: Record<string, unknown>
): Promise<void> {
  const env = getEnv();
  const raw = env.OUTBOUND_WEBHOOK_URL || "";
  const urls = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!urls.length) return;

  const body = {
    event,
    tenant_id: getTenantId(),
    ts: new Date().toISOString(),
    data: payload,
  };

  await Promise.all(urls.map(async (url) => {
    try {
      const id = enqueueOutboundWebhook({ event, target_url: url, payload: body });
      await dispatchOutboundWebhook(id);
    } catch {
      // Do not turn a completed booking into an API failure because a
      // downstream integration or the outbox database is unavailable.
      logger.error("outbound webhook enqueue or immediate dispatch failed", { event });
    }
  }));
}
