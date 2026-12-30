import { timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { getEnv } from "../config/env.js";
import { handleTool } from "../tools/handler.js";
import { loadBusiness } from "../services/business.js";

const ALLOWED_TOOLS = new Set([
  "list_services",
  "check_availability",
  "search_faq",
  "list_locations",
  "book_appointment",
]);

const SAFE_TOOL_ERRORS = new Set([
  "caller_identity_unverified",
  "unknown_service",
  "invalid_start",
  "start_in_past",
  "deposit_verification_not_supported",
  "location_required",
  "unknown_location",
  "unknown_provider",
  "provider_unavailable",
  "outside_business_hours",
  "slot_taken",
  "calendar_unavailable",
  "calendar_sync_failed",
  "invalid_arguments",
]);

function sanitizeToolResult(name: string, result: unknown): unknown {
  if (!result || typeof result !== "object") return { ok: false, error: "request_failed" };
  const value = result as Record<string, unknown>;
  if (value.ok === false) {
    const error = typeof value.error === "string" && SAFE_TOOL_ERRORS.has(value.error)
      ? value.error
      : "request_failed";
    return { ok: false, error };
  }
  if (name === "book_appointment" && value.ok === true && value.appointment && typeof value.appointment === "object") {
    const appointment = value.appointment as Record<string, unknown>;
    return {
      ok: true,
      appointment: {
        id: appointment.id,
        service_id: appointment.service_id,
        start_iso: appointment.start_iso,
        end_iso: appointment.end_iso,
        status: appointment.status,
        location_id: appointment.location_id,
        provider_id: appointment.provider_id,
        contact_name: appointment.contact_name,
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

/** Dedicated ElevenLabs webhook-tool bridge. Sensitive record access is not exposed. */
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

  // Bind this parameter to system__caller_id in ElevenLabs; never let the LLM invent it.
  const callerPhone = typeof body.caller_phone === "string" ? body.caller_phone : undefined;
  delete body.caller_phone;

  if (name === "book_appointment") {
    const business = loadBusiness();
    const healthcareVertical = /health|clinic|medical|dental|therapy|physio|hospital|doctor/i.test(
      business.business.vertical || ""
    );
    if (Boolean(business.compliance?.phi) || healthcareVertical) {
      return c.json({ ok: false, error: "phi_storage_not_supported" }, 200);
    }
    if (!callerPhone || callerPhone.replace(/\D/g, "").length < 7) {
      return c.json({ ok: false, error: "caller_identity_unverified" }, 200);
    }
    const contact = body.contact;
    if (!contact || typeof contact !== "object" || Array.isArray(contact)) {
      return c.json({ error: "invalid_body" }, 400);
    }
    body.contact = { ...(contact as Record<string, unknown>), phone: callerPhone };
  }

  const result = await handleTool(name, body, { callerPhone });
  return c.json(sanitizeToolResult(name, result));
}
