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
  | { ok: true; url: string; mode: string }
  | { ok: false; error: string }
> {
  const appt = findAppointmentById(appointment_id);
  if (!appt) return { ok: false, error: "not_found" };

  const env = getEnv();
  const business = loadBusiness() as ReturnType<typeof loadBusiness> & {
    payments?: { deposit_amount_cents?: number; stripe_price_id?: string; currency?: string };
  };

  // Static template fallback
  if (env.PAYMENT_LINK_TEMPLATE) {
    const url = env.PAYMENT_LINK_TEMPLATE.replace(
      "{appointment_id}",
      appointment_id
    ).replace("{phone}", encodeURIComponent(appt.contact_phone));
    setDepositInfo(appointment_id, "pending", url);
    audit("payment.deposit_link", { appointment_id, mode: "template" });
    return { ok: true, url, mode: "template" };
  }

  if (env.STRIPE_SECRET_KEY) {
    const amount =
      business.payments?.deposit_amount_cents ?? 5000;
    const currency = business.payments?.currency ?? "usd";
    try {
      const params = new URLSearchParams();
      params.set("mode", "payment");
      params.set("success_url", `${env.PUBLIC_BASE_URL}/admin/dashboard?paid=1`);
      params.set("cancel_url", `${env.PUBLIC_BASE_URL}/admin/dashboard?paid=0`);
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
      params.set("metadata[appointment_id]", appointment_id);
      params.set("metadata[tenant_id]", appt.tenant_id);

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
          body: await res.text(),
        });
        return { ok: false, error: "stripe_error" };
      }
      const data = (await res.json()) as { url?: string };
      if (!data.url) return { ok: false, error: "stripe_no_url" };
      setDepositInfo(appointment_id, "pending", data.url);
      audit("payment.deposit_link", { appointment_id, mode: "stripe" });
      return { ok: true, url: data.url, mode: "stripe" };
    } catch (err) {
      logger.error("stripe exception", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, error: "stripe_error" };
    }
  }

  return { ok: false, error: "payments_not_configured" };
}
