import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { getEnv } from "../config/env.js";
import { listTenantIds } from "../services/business.js";
import { runWithTenantAsync } from "../lib/tenant.js";
import { applyStripeCheckoutEvent } from "../db/payment-webhooks.js";
import { audit } from "../db/audit.js";
import { logger } from "../lib/logger.js";
import { emitEvent } from "../services/events.js";

const ACCEPTED_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
]);

export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  if (!signatureHeader || !secret) return false;
  const parts = signatureHeader.split(",").map((part) => part.trim());
  const timestampText = parts.find((part) => part.startsWith("t="))?.slice(2);
  const timestamp = Number(timestampText);
  if (!Number.isInteger(timestamp) || Math.abs(nowSeconds - timestamp) > 300) return false;
  const signatures = parts
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3))
    .filter((value) => /^[a-f0-9]{64}$/i.test(value));
  if (!signatures.length) return false;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest();
  return signatures.some((candidate) => {
    const supplied = Buffer.from(candidate, "hex");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}

/** Stripe Checkout settlement endpoint. Signature and session metadata are mandatory. */
export async function stripeWebhook(c: Context) {
  const secret = getEnv().STRIPE_WEBHOOK_SECRET;
  if (!secret) return c.json({ error: "stripe_webhook_not_configured" }, 503);

  const rawBody = await c.req.text();
  if (!verifyStripeSignature(rawBody, c.req.header("stripe-signature"), secret)) {
    return c.json({ error: "invalid_signature" }, 401);
  }

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }

  const eventId = typeof event.id === "string" ? event.id : "";
  const eventType = typeof event.type === "string" ? event.type : "";
  if (!eventId || !eventType) return c.json({ error: "invalid_event" }, 400);
  if (!ACCEPTED_EVENTS.has(eventType)) return c.json({ received: true, ignored: true });

  const data = event.data && typeof event.data === "object"
    ? event.data as Record<string, unknown>
    : {};
  const session = data.object && typeof data.object === "object"
    ? data.object as Record<string, unknown>
    : {};
  const metadata = session.metadata && typeof session.metadata === "object"
    ? session.metadata as Record<string, unknown>
    : {};
  const appointmentId = typeof metadata.appointment_id === "string" ? metadata.appointment_id : "";
  const tenantId = typeof metadata.tenant_id === "string" ? metadata.tenant_id : "";
  const sessionId = typeof session.id === "string" ? session.id : "";

  if (!appointmentId || !tenantId || !sessionId) {
    return c.json({ error: "missing_checkout_metadata" }, 400);
  }

  const tenants = listTenantIds();
  if (tenants.length !== 1 || tenants[0] !== tenantId) {
    return c.json({ error: "payment_tenant_routing_not_supported" }, 503);
  }

  try {
    const result = await runWithTenantAsync(tenantId, async () => {
      const applied = applyStripeCheckoutEvent({
        eventId,
        eventType,
        appointmentId,
        sessionId,
        paymentStatus: typeof session.payment_status === "string" ? session.payment_status : undefined,
        amountTotal: typeof session.amount_total === "number" ? session.amount_total : null,
        currency: typeof session.currency === "string" ? session.currency : null,
      });
      if (applied.ok && !applied.duplicate) {
        audit("payment.stripe_webhook", {
          event_id: eventId,
          event_type: eventType,
          appointment_id: appointmentId,
          deposit_status: applied.deposit_status,
        });
        if (applied.deposit_status === "paid") {
          await emitEvent("appointment.deposit_paid", { appointment_id: appointmentId });
        } else if (applied.deposit_status === "failed" || applied.deposit_status === "expired") {
          await emitEvent("appointment.deposit_failed", {
            appointment_id: appointmentId,
            deposit_status: applied.deposit_status,
          });
        }
      }
      return applied;
    });
    if (!result.ok) return c.json(result, 400);
    return c.json({ received: true, ...result });
  } catch (err) {
    logger.error("Stripe webhook processing failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return c.json({ error: "payment_processing_failed" }, 500);
  }
}
