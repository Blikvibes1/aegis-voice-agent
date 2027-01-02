import type { Context } from "hono";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { runSessionTurn } from "../agent/runtime.js";
import { deleteSession } from "../db/sessions.js";
import { loadBusiness } from "../services/business.js";
import { logger } from "../lib/logger.js";

const bodySchema = z.object({
  session_id: z.string().min(1).optional(),
  call_id: z.string().min(1).optional(),
  message: z.string().optional(),
  transcript: z.string().optional(),
  speech: z.string().optional(),
});

export async function inboundCall(c: Context) {
  const raw = await c.req.json().catch(() => ({}));
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ ok: false, error: "invalid_body" }, 400);
  }

  const body = parsed.data;
  const sessionId =
    body.session_id ||
    body.call_id ||
    c.req.header("x-session-id") ||
    randomUUID();

  const text = (body.message || body.transcript || body.speech || "").trim();
  const business = loadBusiness();

  if (!text) {
    return c.json({
      ok: true,
      agent: "aegis",
      reply: business.business.greeting,
      session_id: sessionId,
    });
  }

  try {
    const result = await runSessionTurn(sessionId, text, { trusted: true });
    logger.info("inbound turn", {
      session_id: sessionId,
      tools: result.toolTrace.map((t) => t.name),
      ended: result.ended,
    });
    return c.json({
      ok: true,
      agent: "aegis",
      reply: result.assistantText,
      session_id: sessionId,
      tools: result.toolTrace.map((t) => t.name),
      ended: result.ended,
      transfer: result.transfer ?? null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("inbound failed", { error: message, session_id: sessionId });
    return c.json({ ok: false, error: "internal_error" }, 500);
  }
}

export function resetSession(sessionId: string): void {
  deleteSession(sessionId);
}
