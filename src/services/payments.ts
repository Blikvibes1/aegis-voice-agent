import { getEnv } from "../config/env.js";
import { setDepositInfo, findAppointmentById } from "../db/appointments.js";
import { audit } from "../db/audit.js";
import { loadBusiness } from "./business.js";
import { logger } from "../lib/logger.js";

/**
 * Create a deposit payment link.
 * Supports Stripe Payment Links via STRIPE_SECRET_KEY + price id in business config,
 * or a static PAYMENT_LINK_TEMPLATE with {appointment_id} placeholder.
 */
export async function createDepositLink(appointment_id: string): Promise<
  | { ok: true; url: string; mode: string; session_id?: string }
  | { ok: false; error: string }
> {
  const appt = findAppointmentById(appointment_id);
  if (!appt || !["booked", "confirmed"].includes(appt.status)) {
    return { ok: false, error: "not_found" };
  }
  const env = getEnv();
  const business = loadBusiness() as ReturnType<typeof loadBusiness> & {
    payments?: { deposit_amount_cents?: number; stripe_price_id?: string; currency?: string };
  };

  const depositRequired = Boolean(business.policy?.deposit_required || appt.deposit_required);
  if (appt.deposit_status === "paid") return { ok: false, error: "deposit_already_paid" };
  // A static link cannot prove settlement. Required deposits need both a
  // Stripe Checkout session and a verified webhook signing secret.
  if (depositRequired && (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET)) {
    return { ok: false, error: "payment_webhook_not_configured" };
  }
  if (appt.deposit_status === "pending" && appt.deposit_url) {
    if (depositRequired && !appt.deposit_session_id) {
      return { ok: false, error: "payment_session_not_verified" };
    }
    if (appt.deposit_session_id && !env.STRIPE_WEBHOOK_SECRET) {
      return { ok: false, error: "payment_webhook_not_configured" };
    }
    if (depositRequired && !appt.deposit_required) {
      setDepositInfo(appointment_id, "pending", appt.deposit_url, { required: true });
    }
    return {
      ok: true,
      url: appt.deposit_url,
      mode: "existing",
      session_id: appt.deposit_session_id ?? undefined,
    };
  }

  // Static template fallback is only informational for non-required deposits.
  if (!depositRequired && env.PAYMENT_LINK_TEMPLATE) {
    const url = env.PAYMENT_LINK_TEMPLATE.replace(
      "{appointment_id}",
      appointment_id
    ).replace("{phone}", encodeURIComponent(appt.contact_phone));
    setDepositInfo(appointment_id, "pending", url, { required: false });
    audit("payment.deposit_link", { appointment_id, mode: "template" });
    return { ok: true, url, mode: "template" };
  }

  if (env.STRIPE_SECRET_KEY) {
    if (!env.STRIPE_WEBHOOK_SECRET) {
      return { ok: false, error: "payment_webhook_not_configured" };
    }
    const amount =
      business.payments?.deposit_amount_cents ?? 5000;
    const currency = (business.payments?.currency ?? "usd").toLowerCase();
    if (!Number.isSafeInteger(amount) || amount <= 0 || !/^[a-z]{3}$/.test(currency)) {
      return { ok: false, error: "invalid_deposit_config" };
    }
    try {
      const params = new URLSearchParams();
      params.set("mode", "payment");
      params.set("success_url", `${env.PUBLIC_BASE_URL}/admin/dashboard?checkout=returned`);
      params.set("cancel_url", `${env.PUBLIC_BASE_URL}/admin/dashboard?checkout=canceled`);
      params.set(
        "line_items[0][price_data][currency]",
        currency
      );
      params.set(
        "line_items[0][price_data][product_data][name]",
        `Deposit — ${appt.service_id}`
      );
      params.set(
        "line_items[0][price_data][unit_amount]",
        String(amount)
      );
      params.set("line_items[0][quantity]", "1");
      params.set("client_reference_id", appointment_id);
      params.set("metadata[appointment_id]", appointment_id);
      params.set("metadata[tenant_id]", appt.tenant_id);
      params.set("payment_intent_data[metadata][appointment_id]", appointment_id);
      params.set("payment_intent_data[metadata][tenant_id]", appt.tenant_id);

      const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: params.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        logger.error("stripe session failed", {
          status: res.status,
        });
        return { ok: false, error: "stripe_error" };
      }
      const data = (await res.json()) as { id?: string; url?: string };
      if (!data.url || !data.id || !data.id.startsWith("cs_")) {
        return { ok: false, error: "stripe_no_url" };
      }
      let checkoutUrl: URL;
      try {
        checkoutUrl = new URL(data.url);
      } catch {
        return { ok: false, error: "stripe_no_url" };
      }
      if (checkoutUrl.protocol !== "https:" || checkoutUrl.hostname !== "checkout.stripe.com") {
        return { ok: false, error: "stripe_no_url" };
      }
      setDepositInfo(appointment_id, "pending", checkoutUrl.toString(), {
        session_id: data.id,
        amount_cents: amount,
        currency,
        required: depositRequired,
      });
      audit("payment.deposit_link", { appointment_id, mode: "stripe" });
      return { ok: true, url: checkoutUrl.toString(), mode: "stripe", session_id: data.id };
    } catch (err) {
      logger.error("stripe exception", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, error: "stripe_error" };
    }
  }

  return { ok: false, error: depositRequired ? "payment_webhook_not_configured" : "payments_not_configured" };
}
/** Expire an undisclosed Checkout session if a later booking step fails. */
export async function expireDepositSession(sessionId: string): Promise<boolean> {
  const secret = getEnv().STRIPE_SECRET_KEY;
  if (!secret || !sessionId) return false;
  try {
    const response = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(10_000),
      }
    );
    return response.ok;
  } catch {
    return false;
  }
}
