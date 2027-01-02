import { timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { getEnv } from "../config/env.js";
import { handleTool } from "../tools/handler.js";
import { loadBusiness } from "../services/business.js";
import {
  isCallerVerified,
  requestCallerOtp,
  verifyCallerOtp,
} from "../services/caller-verification.js";

const ALLOWED_TOOLS = new Set([
  "list_services",
  "check_availability",
  "search_faq",
  "list_locations",
  "book_appointment",
  "request_caller_verification",
  "verify_caller_verification",
  "lookup_appointment",
  "reschedule_appointment",
  "cancel_appointment",
  "leave_waitlist",
]);

const SAFE_TOOL_ERRORS = new Set([
  "caller_identity_unverified",
  "otp_not_configured",
  "otp_rate_limited",
  "otp_delivery_failed",
  "invalid_phone",
  "invalid_session",
  "unknown_service",
  "invalid_start",
  "start_in_past",
  "deposit_verification_not_supported",
  "deposit_refund_not_supported",
  "deposit_already_paid",
  "deposit_not_paid",
  "payment_webhook_not_configured",
  "payment_session_not_verified",
  "payment_session_expire_failed",
  "payment_state_conflict",
  "location_required",
  "unknown_location",
  "unknown_provider",
  "provider_unavailable",
  "outside_business_hours",
  "slot_taken",
  "calendar_unavailable",
  "calendar_sync_failed",
  "not_found",
  "invalid_arguments",
  "invalid_deposit_config",
]);

function safeAppointment(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  const appointment = value as Record<string, unknown>;
  return {
    id: appointment.id,
    service_id: appointment.service_id,
    start_iso: appointment.start_iso,
    end_iso: appointment.end_iso,
    status: appointment.status,
    deposit_status: appointment.deposit_status ?? null,
    deposit_required: Boolean(appointment.deposit_required),
    location_id: appointment.location_id,
    provider_id: appointment.provider_id,
    contact_name: appointment.contact_name,
  };
}

function sanitizeToolResult(name: string, result: unknown): unknown {
  if (!result || typeof result !== "object") return { ok: false, error: "request_failed" };
  const value = result as Record<string, unknown>;
  if (value.ok === false) {
    const error = typeof value.error === "string" && SAFE_TOOL_ERRORS.has(value.error)
      ? value.error
      : "request_failed";
    return { ok: false, error };
  }
  if (name === "book_appointment" && value.ok === true && value.appointment) {
    return {
      ok: true,
      appointment: safeAppointment(value.appointment),
      ...(typeof value.payment_url === "string" ? { payment_url: value.payment_url } : {}),
      ...(typeof value.deposit_status === "string" ? { deposit_status: value.deposit_status } : {}),
    };
  }
  if (name === "lookup_appointment" && Array.isArray(value.appointments)) {
    return { ok: true, appointments: value.appointments.map(safeAppointment) };
  }
  if (["reschedule_appointment", "cancel_appointment"].includes(name) && value.ok === true) {
    return { ok: true, appointment: safeAppointment(value.appointment) };
  }
  if (name === "leave_waitlist" && value.ok === true) {
    const entry = value.entry && typeof value.entry === "object"
      ? value.entry as Record<string, unknown>
      : {};
    return {
      ok: true,
      entry: {
        id: entry.id,
        service_id: entry.service_id,
        status: entry.status,
        preferred_window_start: entry.preferred_window_start,
        preferred_window_end: entry.preferred_window_end,
      },
    };
  }
  return result;
}

function secretMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function requiredString(value: unknown, maxLength = 128): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength
    ? value
    : null;
}

/** Dedicated ElevenLabs webhook-tool bridge. Sensitive actions require a live session OTP. */
export async function elevenLabsToolProxy(c: Context) {
  const secret = getEnv().ELEVENLABS_TOOLS_API_KEY;
  if (!secret) return c.json({ error: "elevenlabs_tools_gateway_not_configured" }, 503);

  const authorization = c.req.header("authorization") || "";
  const provided = authorization.match(/^Bearer\s+(.+)$/i)?.[1] || "";
  if (!provided || !secretMatches(provided, secret)) return c.json({ error: "unauthorized" }, 401);

  const name = c.req.param("name") || "";
  if (!ALLOWED_TOOLS.has(name)) return c.json({ error: "tool_not_exposed" }, 403);

  const raw = await c.req.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return c.json({ error: "invalid_body" }, 400);
  const body = { ...(raw as Record<string, unknown>) };

  // These values must be bound to ElevenLabs system dynamic variables, not
  // described as model-filled parameters in the webhook tool definition.
  const callerPhone = requiredString(body.caller_phone, 32);
  const sessionId = requiredString(body.conversation_id, 128);
  delete body.caller_phone;
  delete body.conversation_id;

  if (name === "request_caller_verification" || name === "verify_caller_verification") {
    if (!callerPhone || !sessionId) {
      return c.json({ ok: false, error: "caller_identity_unverified" }, 200);
    }
    if (name === "request_caller_verification") {
      const result = await requestCallerOtp({ sessionId, phone: callerPhone });
      return c.json(result);
    }
    const code = requiredString(body.code, 6);
    delete body.code;
    if (!code || !/^\d{6}$/.test(code)) {
      return c.json({ ok: false, error: "invalid_arguments" }, 200);
    }
    const verified = verifyCallerOtp({ sessionId, phone: callerPhone, code });
    return c.json({ ok: verified, error: verified ? undefined : "caller_identity_unverified" });
  }

  const callerVerified = Boolean(callerPhone && sessionId && isCallerVerified(sessionId, callerPhone));
  const protectedTools = new Set([
    "lookup_appointment",
    "reschedule_appointment",
    "cancel_appointment",
    "leave_waitlist",
  ]);
  if (protectedTools.has(name) && !callerVerified) {
    return c.json({ ok: false, error: "caller_identity_unverified" }, 200);
  }
  if (name === "lookup_appointment" && callerPhone) {
    // Always bind lookup to the verified platform caller, never a model-supplied number.
    body.phone = callerPhone;
  }

  if (name === "book_appointment") {
    const business = loadBusiness();
    const healthcareVertical = /health|clinic|medical|dental|therapy|physio|hospital|doctor/i.test(
      business.business.vertical || ""
    );
    if (Boolean(business.compliance?.phi) || healthcareVertical) {
      return c.json({ ok: false, error: "phi_storage_not_supported" }, 200);
    }
    if (!callerPhone) {
      return c.json({ ok: false, error: "caller_identity_unverified" }, 200);
    }
    const contact = body.contact;
    if (!contact || typeof contact !== "object" || Array.isArray(contact)) {
      return c.json({ error: "invalid_body" }, 400);
    }
    body.contact = { ...(contact as Record<string, unknown>), phone: callerPhone };
  }

  const result = await handleTool(name, body, {
    callerPhone: callerPhone || undefined,
    callerVerified,
  });
  return c.json(sanitizeToolResult(name, result));
}
