import {
  findAppointmentById,
  markConfirmSent,
} from "../db/appointments.js";
import { getEnv } from "../config/env.js";
import { findContactByPhone } from "../db/contacts.js";
import { audit } from "../db/audit.js";
import { logger } from "../lib/logger.js";
import { loadBusiness } from "./business.js";

function confirmationBody(startIso: string, businessName: string): string {
  const when = new Date(startIso).toLocaleString("en-US", {
    dateStyle: "full",
    timeStyle: "short",
  });
  return `Your appointment at ${businessName} is confirmed for ${when}. Reply YES to confirm, NO to cancel, HELP for help, STOP to opt out.`;
}

export async function sendSmsRaw(
  to: string,
  body: string,
  meta?: Record<string, unknown>
): Promise<{ ok: true; mode: string } | { ok: false; error: string; mode: string }> {
  const contact = findContactByPhone(to);
  if (contact?.tags.includes("opted_out")) {
    return { ok: false, error: "sms_opted_out", mode: "blocked" };
  }
  const env = getEnv();
  const auditDetails = meta?.kind === "caller_verification"
    ? { ...meta, recipient_redacted: true }
    : { to, ...meta };
  if (
    !env.TWILIO_ACCOUNT_SID ||
    !env.TWILIO_AUTH_TOKEN ||
    !env.TWILIO_FROM_NUMBER
  ) {
    audit("messaging.sms_not_sent", { ...auditDetails, reason: "provider_not_configured" });
    return { ok: false, error: "sms_not_configured", mode: "audit_only" };
  }

  try {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`;
    const auth = Buffer.from(
      `${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`
    ).toString("base64");
    const form = new URLSearchParams({
      To: to,
      From: env.TWILIO_FROM_NUMBER,
      Body: body,
    });
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // Provider error bodies can echo destination numbers or message content.
      // Keep only the HTTP status in application logs.
      logger.error("twilio send failed", { status: res.status });
      return { ok: false, error: "sms_provider_error", mode: "twilio" };
    }
    audit("messaging.sms_sent", auditDetails);
    return { ok: true, mode: "twilio" };
  } catch (err) {
    logger.error("twilio exception", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: "sms_provider_error", mode: "twilio" };
  }
}

async function sendEmail(
  to: string,
  subject: string,
  text: string,
  appointmentId: string
): Promise<{ ok: true; mode: string } | { ok: false; error: string }> {
  const env = getEnv();
  const from = env.EMAIL_FROM;
  if (!from) return { ok: false, error: "email_not_configured" };

  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ from, to: [to], subject, text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        logger.error("resend failed", {
          status: res.status,
          body: await res.text(),
        });
        return { ok: false, error: "email_provider_error" };
      }
      audit("messaging.email_sent", {
        appointment_id: appointmentId,
        to,
        provider: "resend",
      });
      return { ok: true, mode: "resend" };
    } catch (err) {
      logger.error("resend exception", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, error: "email_provider_error" };
    }
  }

  if (env.POSTMARK_SERVER_TOKEN) {
    try {
      const res = await fetch("https://api.postmarkapp.com/email", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Postmark-Server-Token": env.POSTMARK_SERVER_TOKEN,
        },
        body: JSON.stringify({
          From: from,
          To: to,
          Subject: subject,
          TextBody: text,
          MessageStream: "outbound",
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        logger.error("postmark failed", {
          status: res.status,
          body: await res.text(),
        });
        return { ok: false, error: "email_provider_error" };
      }
      audit("messaging.email_sent", {
        appointment_id: appointmentId,
        to,
        provider: "postmark",
      });
      return { ok: true, mode: "postmark" };
    } catch (err) {
      logger.error("postmark exception", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, error: "email_provider_error" };
    }
  }

  return { ok: false, error: "email_not_configured" };
}

type ConfirmResult =
  | {
      ok: true;
      sent: boolean;
      channel: string;
      to: string | null | undefined;
      mode: string;
      channels?: Array<{ channel: string; mode: string; to: string }>;
    }
  | { ok: false; error: string };

async function confirmSms(
  apptId: string,
  phone: string,
  body: string
): Promise<ConfirmResult> {
  const result = await sendSmsRaw(phone, body, { appointment_id: apptId });
  if (!result.ok) return { ok: false, error: result.error };
  markConfirmSent(apptId);
  return {
    ok: true,
    sent: true,
    channel: "sms",
    to: phone,
    mode: result.mode,
  };
}

async function confirmEmail(
  apptId: string,
  email: string,
  subject: string,
  body: string
): Promise<ConfirmResult> {
  const result = await sendEmail(email, subject, body, apptId);
  if (result.ok) {
    return {
      ok: true,
      sent: true,
      channel: "email",
      to: email,
      mode: result.mode,
    };
  }
  return { ok: false, error: result.error };
}

export async function sendConfirmation(params: {
  appointment_id: string;
  channel: "sms" | "email" | "both";
}): Promise<ConfirmResult> {
  const appt = findAppointmentById(params.appointment_id);
  if (!appt) return { ok: false, error: "not_found" };

  const business = loadBusiness();
  const name = business.business.name;
  const body = confirmationBody(appt.start_iso, name);
  const subject = `Appointment confirmed — ${name}`;

  if (params.channel === "sms") {
    if (!appt.contact_phone) return { ok: false, error: "no_phone" };
    return confirmSms(appt.id, appt.contact_phone, body);
  }

  if (params.channel === "email") {
    if (!appt.contact_email) return { ok: false, error: "no_email" };
    return confirmEmail(appt.id, appt.contact_email, subject, body);
  }

  const channels: Array<{ channel: string; mode: string; to: string }> = [];
  if (appt.contact_phone) {
    const r = await confirmSms(appt.id, appt.contact_phone, body);
    if (r.ok && r.to) {
      channels.push({ channel: "sms", mode: r.mode, to: r.to });
    }
  }
  if (appt.contact_email) {
    const r = await confirmEmail(appt.id, appt.contact_email, subject, body);
    if (r.ok && r.to) {
      channels.push({ channel: "email", mode: r.mode, to: r.to });
    }
  }
  if (channels.length === 0) {
    return { ok: false, error: "no_contact_channel" };
  }
  return {
    ok: true,
    sent: true,
    channel: "both",
    to: channels.map((c) => c.to).join(","),
    mode: channels.map((c) => c.mode).join("+"),
    channels,
  };
}

export async function sendReviewRequest(appointment_id: string): Promise<
  | { ok: true; mode: string }
  | { ok: false; error: string }
> {
  const appt = findAppointmentById(appointment_id);
  if (!appt) return { ok: false, error: "not_found" };
  const business = loadBusiness() as ReturnType<typeof loadBusiness> & {
    reviews?: { url?: string; sms_template?: string };
  };
  const name = business.business.name;
  const reviewUrl =
    business.reviews?.url || getEnv().REVIEW_URL || business.business.website;
  const body =
    business.reviews?.sms_template ||
    `Thanks for visiting ${name}! If you have 30 seconds, leave a review: ${reviewUrl}`;
  if (!appt.contact_phone) return { ok: false, error: "no_phone" };
  const result = await sendSmsRaw(appt.contact_phone, body, {
    appointment_id,
    kind: "review",
  });
  return result.ok
    ? { ok: true, mode: result.mode }
    : { ok: false, error: result.error };
}
