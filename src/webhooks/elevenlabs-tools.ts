import { timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { getEnv } from "../config/env.js";
import { handleTool } from "../tools/handler.js";

const ALLOWED_TOOLS = new Set([
  "list_services",
  "check_availability",
  "search_faq",
  "list_locations",
  "book_appointment",
]);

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
  return c.json(result);
}
