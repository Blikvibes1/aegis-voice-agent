import { getDb, nowIso } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

export type StripeCheckoutEventInput = {
  eventId: string;
  eventType: string;
  appointmentId: string;
  sessionId: string;
  paymentStatus?: string;
  amountTotal?: number | null;
  currency?: string | null;
};

export type StripeCheckoutEventResult =
  | { ok: true; duplicate: boolean; deposit_status: string }
  | { ok: false; error: "payment_session_mismatch" | "payment_amount_mismatch" | "payment_state_conflict" };

export function applyStripeCheckoutEvent(input: StripeCheckoutEventInput): StripeCheckoutEventResult {
  const database = getDb();
  const tenantId = getTenantId();
  const now = nowIso();
  database.exec("BEGIN IMMEDIATE;");
  try {
    const prior = database.prepare(
      "SELECT status FROM payment_webhook_events WHERE stripe_event_id = ?"
    ).get(input.eventId) as { status: string } | undefined;
    if (prior) {
      database.exec("COMMIT;");
      return { ok: true, duplicate: true, deposit_status: "unchanged" };
    }

    database.prepare(
      `INSERT INTO payment_webhook_events
        (stripe_event_id, tenant_id, event_type, status, received_at, processed_at, error_code)
       VALUES (?, ?, ?, 'processing', ?, NULL, NULL)`
    ).run(input.eventId, tenantId, input.eventType, now);

    const appointment = database.prepare(
      `SELECT deposit_session_id, deposit_amount_cents, deposit_currency, deposit_status
         FROM appointments WHERE id = ? AND tenant_id = ?`
    ).get(input.appointmentId, tenantId) as
      | {
          deposit_session_id: string | null;
          deposit_amount_cents: number | null;
          deposit_currency: string | null;
          deposit_status: string | null;
        }
      | undefined;

    if (!appointment || appointment.deposit_session_id !== input.sessionId) {
      database.prepare(
        "UPDATE payment_webhook_events SET status = 'rejected', processed_at = ?, error_code = ? WHERE stripe_event_id = ?"
      ).run(nowIso(), "payment_session_mismatch", input.eventId);
      database.exec("COMMIT;");
      return { ok: false, error: "payment_session_mismatch" };
    }

    let nextStatus: string | null = null;
    if (
      input.eventType === "checkout.session.completed" ||
      input.eventType === "checkout.session.async_payment_succeeded"
    ) {
      if (input.paymentStatus !== "paid") {
        database.prepare(
          "UPDATE payment_webhook_events SET status = 'ignored', processed_at = ?, error_code = ? WHERE stripe_event_id = ?"
        ).run(nowIso(), "payment_not_paid", input.eventId);
        database.exec("COMMIT;");
        return { ok: true, duplicate: false, deposit_status: appointment.deposit_status ?? "pending" };
      }
      if (
        typeof input.amountTotal !== "number" ||
        input.amountTotal !== appointment.deposit_amount_cents ||
        !input.currency ||
        input.currency.toLowerCase() !== appointment.deposit_currency?.toLowerCase()
      ) {
        database.prepare(
          "UPDATE payment_webhook_events SET status = 'rejected', processed_at = ?, error_code = ? WHERE stripe_event_id = ?"
        ).run(nowIso(), "payment_amount_mismatch", input.eventId);
        database.exec("COMMIT;");
        return { ok: false, error: "payment_amount_mismatch" };
      }
      nextStatus = "paid";
    } else if (input.eventType === "checkout.session.async_payment_failed") {
      nextStatus = "failed";
    } else if (input.eventType === "checkout.session.expired") {
      nextStatus = "expired";
    } else {
      database.prepare(
        "UPDATE payment_webhook_events SET status = 'ignored', processed_at = ? WHERE stripe_event_id = ?"
      ).run(nowIso(), input.eventId);
      database.exec("COMMIT;");
      return { ok: true, duplicate: false, deposit_status: appointment.deposit_status ?? "pending" };
    }

    if (appointment.deposit_status === "paid" || appointment.deposit_status === nextStatus) {
      database.prepare(
        "UPDATE payment_webhook_events SET status = 'processed', processed_at = ? WHERE stripe_event_id = ?"
      ).run(nowIso(), input.eventId);
      database.exec("COMMIT;");
      return {
        ok: true,
        duplicate: false,
        deposit_status: appointment.deposit_status,
      };
    }

    if (appointment.deposit_status !== "pending") {
      database.prepare(
        "UPDATE payment_webhook_events SET status = 'rejected', processed_at = ?, error_code = ? WHERE stripe_event_id = ?"
      ).run(nowIso(), "payment_state_conflict", input.eventId);
      database.exec("COMMIT;");
      return { ok: false, error: "payment_state_conflict" };
    }

    database.prepare(
      `UPDATE appointments
          SET deposit_status = ?,
              deposit_paid_at = CASE WHEN ? = 'paid' THEN ? ELSE deposit_paid_at END,
              updated_at = ?
        WHERE id = ? AND tenant_id = ? AND deposit_session_id = ? AND deposit_status = 'pending'`
    ).run(nextStatus, nextStatus, nowIso(), nowIso(), input.appointmentId, tenantId, input.sessionId);

    database.prepare(
      "UPDATE payment_webhook_events SET status = 'processed', processed_at = ? WHERE stripe_event_id = ?"
    ).run(nowIso(), input.eventId);
    database.exec("COMMIT;");
    return { ok: true, duplicate: false, deposit_status: nextStatus };
  } catch (err) {
    database.exec("ROLLBACK;");
    throw err;
  }
}
