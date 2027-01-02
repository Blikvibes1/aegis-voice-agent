import { timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { getEnv } from "../config/env.js";
import { logger } from "../lib/logger.js";

function secretMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Authenticated streaming bridge from ElevenLabs Custom LLM to local Ollama. */
export async function elevenLabsLlmProxy(c: Context) {
  const env = getEnv();
  if (env.LLM_PROVIDER !== "ollama") return c.json({ error: "local_ollama_gateway_disabled" }, 503);

  const secret = env.ELEVENLABS_LLM_API_KEY;
  if (!secret) return c.json({ error: "elevenlabs_llm_gateway_not_configured" }, 503);

  const authorization = c.req.header("authorization") || "";
  const provided = authorization.match(/^Bearer\s+(.+)$/i)?.[1] || "";
  if (!provided || !secretMatches(provided, secret)) return c.json({ error: "unauthorized" }, 401);

  const raw = await c.req.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return c.json({ error: "invalid_body" }, 400);

  const payload = raw as Record<string, unknown>;
  if (
    payload.model !== env.LLM_MODEL ||
    !Array.isArray(payload.messages) ||
    payload.messages.length === 0 ||
    payload.messages.length > 100 ||
    (payload.tools !== undefined && !Array.isArray(payload.tools))
  ) return c.json({ error: "invalid_model_request" }, 400);

  const upstreamUrl = env.LLM_BASE_URL.replace(/\/+$/, "") + "/chat/completions";
  const upstreamPayload: Record<string, unknown> = {
    ...payload,
    model: env.LLM_MODEL,
    stream: true,
    max_tokens: env.OPENAI_MAX_TOKENS,
    max_completion_tokens: env.OPENAI_MAX_TOKENS,
  };
  delete upstreamPayload.elevenlabs_extra_body;
  if (typeof upstreamPayload.user_id === "string") {
    upstreamPayload.user = upstreamPayload.user_id;
    delete upstreamPayload.user_id;
  }

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "Authorization": "Bearer ollama",
      },
      body: JSON.stringify(upstreamPayload),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    logger.warn("ElevenLabs local model upstream unavailable", {
      error: err instanceof Error ? err.message : String(err),
    });
    return c.json({ error: "model_upstream_unavailable" }, 502);
  }

  const contentType = upstream.headers.get("content-type") || "";
  if (!upstream.ok || !upstream.body || !contentType.includes("text/event-stream")) {
    logger.error("ElevenLabs local model returned an invalid streaming response", {
      status: upstream.status,
      content_type: contentType,
    });
    return c.json({ error: "model_upstream_error" }, 502);
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "Vary": "Authorization",
    },
  });
}
