/**
 * Handle inbound SMS replies: YES/NO confirm, STOP opt-out, waitlist claim.
 */
import {
  findLatestBookedByPhone,
  markConfirmed,
} from "../db/appointments.js";
import { cancelAppointment } from "./calendar.js";
import { findOfferedWaitlistByPhone, markWaitlistBooked } from "../db/waitlist.js";
import { upsertContact } from "../db/contacts.js";
import { audit } from "../db/audit.js";
import { emitEvent } from "./events.js";
import { loadBusiness } from "./business.js";
import { logger } from "../lib/logger.js";
import { offerOpenSlot } from "./waitlist.js";

function normalizeBody(body: string): string {
  return body.trim().toUpperCase().replace(/[^\w\s]/g, "");
}

export async function handleInboundSms(params: {
  from: string;
  body: string;
}): Promise<{ reply: string; action: string }> {
  const text = normalizeBody(params.body);
  const business = loadBusiness();
  const name = business.business.name;

  if (["STOP", "STOP ALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"].includes(text)) {
    upsertContact({
      phone: params.from,
      name: "SMS Contact",
      tags: ["opted_out"],
    });
    audit("messaging.opt_out", { phone: params.from });
    return {
      reply: "You are unsubscribed. No more messages from us.",
      action: "opt_out",
    };
  }

  if (text === "HELP") {
    return {
      reply: `${name}: Reply YES to confirm an appointment, NO to cancel, STOP to opt out.`,
      action: "help",
    };
  }

  if (text === "YES" || text === "Y" || text === "CONFIRM") {
    const appt = findLatestBookedByPhone(params.from);
    if (!appt) {
      // Waitlist offer claim
      const wl = findOfferedWaitlistByPhone(params.from);
      if (wl && markWaitlistBooked(wl.id)) {
        audit("waitlist.claimed_sms", { waitlist_id: wl.id });
        return {
          reply: name + ": Thanks — we received your YES. Our team will finalize your slot shortly.",
          action: "waitlist_claim",
        };
      }
      return {
        reply: `${name}: No upcoming appointment found to confirm.`,
        action: "none",
      };
    }
    if (appt.deposit_required && appt.deposit_status !== "paid") {
      const awaitingPayment = appt.deposit_status === "pending";
      return {
        reply: awaitingPayment && appt.deposit_url
          ? `${name}: Your appointment is waiting for deposit payment. Complete it here: ${appt.deposit_url}`
          : `${name}: Your deposit payment is ${appt.deposit_status}. Please contact our team for an updated payment link.`,
        action: awaitingPayment ? "deposit_pending" : "deposit_action_required",
      };
    }
    markConfirmed(appt.id);
    audit("appointment.confirmed_sms", { appointment_id: appt.id });
    await emitEvent("appointment.confirmed", { appointment_id: appt.id });
    return {
      reply: `${name}: You're confirmed for ${appt.start_iso}. See you then!`,
      action: "confirmed",
    };
  }

  if (text === "NO" || text === "N" || text === "CANCEL") {
    const appt = findLatestBookedByPhone(params.from);
    if (!appt) {
      return {
        reply: `${name}: No upcoming appointment found to cancel.`,
        action: "none",
      };
    }
    if (appt.deposit_status === "paid") {
      return {
        reply: `${name}: This appointment has a paid deposit. Please contact our team to arrange cancellation and refund.`,
        action: "refund_contact_required",
      };
    }
    const canceled = await cancelAppointment({ appointment_id: appt.id, reason: "sms_no" });
    if (!canceled.ok) {
      return {
        reply: `${name}: We could not cancel the appointment automatically. Please contact our team.`,
        action: "cancel_failed",
      };
    }
    await offerOpenSlot({
      service_id: appt.service_id,
      start_iso: appt.start_iso,
      location_id: appt.location_id ?? undefined,
    });
    audit("appointment.canceled_sms", { appointment_id: appt.id });
    await emitEvent("appointment.canceled", {
      appointment_id: appt.id,
      reason: "sms_no",
    });
    return {
      reply: `${name}: Your appointment was canceled. Call us to reschedule anytime.`,
      action: "canceled",
    };
  }

  logger.info("inbound sms unhandled", { body_length: params.body.length });
  return {
    reply: `${name}: Reply YES, NO, HELP, or STOP.`,
    action: "unknown",
  };
}
