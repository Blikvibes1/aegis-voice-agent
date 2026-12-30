import { getEnv } from "../config/env.js";
import { recordOutboundWebhook } from "../db/webhooks-out.js";
import { getTenantId } from "../lib/tenant.js";
import { logger } from "../lib/logger.js";

export type AppEvent =
  | "appointment.booked"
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

/**
 * Fan-out domain events to configured outbound webhook URL(s).
 * OUTBOUND_WEBHOOK_URL can be a single URL or comma-separated list (Zapier/Make).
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

  await Promise.all(
    urls.map(async (url) => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "AEGIS-Voice-Agent/2.4",
            ...(env.OUTBOUND_WEBHOOK_SECRET
              ? { "X-Aegis-Secret": env.OUTBOUND_WEBHOOK_SECRET }
              : {}),
          },
          body: JSON.stringify(body),
          // Bound each target independently; parallel fan-out avoids N×timeout latency.
          signal: AbortSignal.timeout(10_000),
        });
        recordOutboundWebhook({
          event,
          target_url: url,
          payload: body,
          status: res.ok ? "delivered" : "failed",
          response_code: res.status,
          delivered: res.ok,
        });
        if (!res.ok) {
          logger.warn("outbound webhook non-2xx", {
            event,
            status: res.status,
            url,
          });
        }
      } catch (err) {
        recordOutboundWebhook({
          event,
          target_url: url,
          payload: body,
          status: "error",
          attempts: 1,
        });
        logger.error("outbound webhook failed", {
          event,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })
  );
}
