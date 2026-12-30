/**
 * Vapi assistant-request / server-message style webhook.
 * Docs shape varies by product version; this handles the common
 * "message" envelope with transcript + call id.
 */
import type { Context } from "hono";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getEnv } from "../config/env.js";
import { runSessionTurn, getSystemPrompt } from "../agent/runtime.js";
import { toolDefinitions } from "../tools/schemas.js";
import { handleTool } from "../tools/handler.js";
import { loadBusiness } from "../services/business.js";
import { logger } from "../lib/logger.js";

function verifyVapiSignature(
  rawBody: string,
  signature: string | undefined
): boolean {
  const secret = getEnv().VAPI_WEBHOOK_SECRET;
  if (!secret) {
    // Secret not configured: allow in non-production only
    return getEnv().NODE_ENV !== "production";
  }
  if (!signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature.replace(/^sha256=/, ""));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function vapiWebhook(c: Context) {
  const rawBody = await c.req.text();
  const signature =
    c.req.header("x-vapi-signature") || c.req.header("x-signature");

  if (!verifyVapiSignature(rawBody, signature)) {
    logger.warn("vapi signature rejected");
    return c.json({ error: "invalid_signature" }, 401);
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }

  const message = (body.message as Record<string, unknown>) || body;
  const type = String(message.type || body.type || "");
  const callContext = (message.call as Record<string, unknown>) || (body.call as Record<string, unknown>) || {};
  const customer = (callContext.customer as Record<string, unknown>) || (message.customer as Record<string, unknown>) || {};
  const callerPhone = String(customer.number || customer.phone_number || callContext.from_number || callContext.phone_number || message.from_number || body.from_number || "");

  // Assistant config bootstrap
  if (type === "assistant-request" || type === "assistant.request") {
    if (getEnv().LLM_PROVIDER !== "openai-compatible") {
      return c.json({
        error: "vapi_hosted_model_not_configured",
        message: "This deployment uses local Ollama. Use the ElevenLabs custom-LLM integration or configure a reachable OpenAI-compatible provider for Vapi.",
      }, 501);
    }
    const system = await getSystemPrompt();
    const business = loadBusiness();
    return c.json({
      assistant: {
        name: business.agent.spoken_name,
        model: {
          provider: "openai",
          model: getEnv().LLM_MODEL,
          systemPrompt: system,
          tools: toolDefinitions.map((t) => ({
            type: "function",
            function: t.function,
          })),
        },
        voice: {
          provider: "11labs",
          voiceId: business.agent.voice_id || "default",
        },
        firstMessage: business.business.greeting,
      },
    });
  }

  // Tool call from Vapi
  if (type === "tool-calls" || type === "function-call") {
    const toolCallList =
      (message.toolCallList as Array<Record<string, unknown>>) ||
      (message.toolCalls as Array<Record<string, unknown>>) ||
      [];
    const results = [];
    for (const tc of toolCallList) {
      const fn = (tc.function as Record<string, unknown>) || tc;
      const name = String(fn.name || tc.name || "");
      let args: unknown = fn.arguments ?? tc.parameters ?? {};
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      const result = await handleTool(name, args, { callerPhone: callerPhone || undefined });
      results.push({
        toolCallId: tc.id || tc.toolCallId,
        result: JSON.stringify(result),
      });
    }
    return c.json({ results });
  }

  // End-of-turn transcript → reply
  const call = (message.call as Record<string, unknown>) || {};
  const callId = String(call.id || body.call_id || "");
  if (!callId) return c.json({ error: "missing_call_id" }, 400);
  const transcript = String(
    message.transcript ||
      message.content ||
      (message.artifact as Record<string, unknown>)?.transcript ||
      ""
  ).trim();

  if (!transcript) {
    return c.json({ ok: true });
  }

  try {
    const result = await runSessionTurn(callId, transcript, { callerPhone: callerPhone || undefined });
    return c.json({
      ok: true,
      message: result.assistantText,
      ended: result.ended,
      transfer: result.transfer ?? null,
    });
  } catch (err) {
    logger.error("vapi turn failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return c.json({ error: "internal_error" }, 500);
  }
}
