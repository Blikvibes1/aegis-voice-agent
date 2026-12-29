/**
 * Retell AI webhook adapter.
 * Handles agent request bootstrap, tool calls, and conversation turns.
 */
import type { Context } from "hono";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getEnv } from "../config/env.js";
import { runSessionTurn, getSystemPrompt } from "../agent/runtime.js";
import { toolDefinitions } from "../tools/schemas.js";
import { handleTool } from "../tools/handler.js";
import { loadBusiness } from "../services/business.js";
import { logger } from "../lib/logger.js";

function verifyRetellSignature(
  rawBody: string,
  signature: string | undefined
): boolean {
  const secret = getEnv().RETELL_API_KEY;
  if (!secret) {
    return getEnv().NODE_ENV !== "production";
  }
  if (!signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(signature.replace(/^sha256=/, ""));
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export async function retellWebhook(c: Context) {
  const rawBody = await c.req.text();
  const signature =
    c.req.header("x-retell-signature") || c.req.header("x-signature");

  if (!verifyRetellSignature(rawBody, signature)) {
    logger.warn("retell signature rejected");
    return c.json({ error: "invalid_signature" }, 401);
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }

  const event = String(body.event || body.type || "");
  const call = (body.call as Record<string, unknown>) || {};
  const callerPhone = String(call.from_number || call.caller_number || body.from_number || "");
  const callId = String(call.call_id || call.id || body.call_id || "");
  if (!callId) return c.json({ error: "missing_call_id" }, 400);

  if (event === "call_started" || event === "agent_request") {
    const system = await getSystemPrompt();
    const business = loadBusiness();
    return c.json({
      response_id: body.response_id,
      content: business.business.greeting,
      system_prompt: system,
      tools: toolDefinitions.map((t) => t.function),
    });
  }

  if (event === "tool_call_invocation" || event === "function_call") {
    const name = String(
      body.name ||
        (body.tool as Record<string, unknown>)?.name ||
        body.function_name ||
        ""
    );
    let args: unknown = body.args || body.arguments || body.parameters || {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    const result = await handleTool(name, args, { callerPhone: callerPhone || undefined });
    return c.json({
      response_id: body.response_id,
      tool_call_id: body.tool_call_id,
      content: JSON.stringify(result),
    });
  }

  if (
    event === "call_analyzed" ||
    event === "call_ended" ||
    event === "call_ended_post"
  ) {
    return c.json({ ok: true });
  }

  // Transcript / response request
  const transcript = String(
    body.transcript ||
      body.content ||
      (body.utterance as Record<string, unknown>)?.content ||
      ""
  ).trim();

  if (!transcript) {
    return c.json({ ok: true });
  }

  try {
    const result = await runSessionTurn(callId, transcript, { callerPhone: callerPhone || undefined });
    return c.json({
      response_id: body.response_id,
      content: result.assistantText,
      ended: result.ended,
      transfer: result.transfer ?? null,
    });
  } catch (err) {
    logger.error("retell turn failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return c.json({ error: "internal_error" }, 500);
  }
}
