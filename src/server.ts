import { serve } from "@hono/node-server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import type { Context, Next } from "hono";

import { getEnv, corsOrigins } from "./config/env.js";
import { logger } from "./lib/logger.js";
import { getDb, closeDb } from "./db/client.js";
import { purgeExpiredSessions } from "./db/sessions.js";
import { composePrompts } from "./lib/compose-prompts.js";
import {
  buildAgentConfig,
  runSessionTurn,
  resetSession,
  getSystemPrompt,
} from "./agent/runtime.js";
import { inboundCall } from "./webhooks/inbound.js";
import { vapiWebhook } from "./webhooks/vapi.js";
import { retellWebhook } from "./webhooks/retell.js";
import { twilioVoiceInbound, twilioGather } from "./webhooks/twilio-voice.js";
import { twilioSmsInbound } from "./webhooks/twilio-sms.js";
import { elevenLabsLlmProxy } from "./webhooks/elevenlabs-llm.js";
import { elevenLabsToolProxy } from "./webhooks/elevenlabs-tools.js";
import { handleTool } from "./tools/handler.js";
import { allToolDefinitions as toolDefinitions } from "./tools/schemas.js";
import { requireApiKey } from "./middleware/auth.js";
import { rateLimit, sweepRateLimitBuckets } from "./middleware/rate-limit.js";
import { tenantMiddleware } from "./middleware/tenant.js";
import { loadBusiness, listTenantIds } from "./services/business.js";
import { adminRoutes } from "./admin/routes.js";
import { setDefaultTenant, runWithTenantAsync } from "./lib/tenant.js";
import { runReminders, runNoShowSweep } from "./jobs/reminders.js";
import { runReviewRequests } from "./jobs/reviews.js";
import { runRetentionPurge } from "./services/compliance.js";
import { purgeExpiredCallerVerifications } from "./services/caller-verification.js";
import { dispatchDueOutboundWebhooks } from "./services/events.js";
import { purgeExpiredCallConsents } from "./services/call-consent.js";

const MAX_BODY = 64 * 1024;

const chatBodySchema = z.object({
  session_id: z.string().min(1).max(128).optional(),
  message: z.string().min(1).max(4000),
});

const resetSessionBodySchema = z.object({
  session_id: z.string().min(1).max(128).optional(),
}).strict();

async function requireAdminRole(c: Context, next: Next) {
  const role = c.get("auth")?.role;
  if (role !== "admin" && role !== "legacy") {
    return c.json({ error: "forbidden" }, 403);
  }
  return next();
}

async function requireAdminForMutation(c: Context, next: Next) {
  if (c.req.method === "GET" || c.req.method === "OPTIONS") return next();
  return requireAdminRole(c, next);
}

async function limitBody(c: Context, next: Next) {
  const maxBody = c.req.path === "/elevenlabs/v1/chat/completions" ? 1_048_576 : MAX_BODY;
  const len = Number(c.req.header("content-length") || 0);
  if (Number.isFinite(len) && len > maxBody) {
    return c.json({ error: "payload_too_large" }, 413);
  }

  // Content-Length is client-controlled and may be absent (chunked requests).
  // Inspect a clone so the downstream handler can still read the original body.
  if (c.req.raw.body) {
    const reader = c.req.raw.clone().body?.getReader();
    if (reader) {
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > maxBody) {
            await reader.cancel();
            return c.json({ error: "payload_too_large" }, 413);
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
  }
  return next();
}

export function createApp() {
  const app = new Hono();
  const env = getEnv();
  const origins = corsOrigins();

  app.use(
    "*",
    cors({
      origin: (origin) => {
        if (origins.length === 0) {
          return env.NODE_ENV === "production" ? "" : origin || "*";
        }
        return origins.includes(origin) ? origin : "";
      },
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "X-Api-Key",
        "X-Session-Id",
        "X-Tenant-Id",
      ],
      allowMethods: ["GET", "POST", "OPTIONS"],
    })
  );

  app.use("*", limitBody);
  app.use("*", requireApiKey);
  app.use("*", tenantMiddleware);
  app.use("*", rateLimit);

  // PHI, credential management, tenant configuration and outbound campaign
  // controls are restricted to administrator keys.
  // Operators may read operational records, but only administrators may
  // perform state-changing appointment and ticket actions.
  app.use("/admin/appointments/*", requireAdminForMutation);
  app.use("/admin/tickets/*", requireAdminForMutation);

  for (const route of [
    "/admin/integrations",
    "/admin/compliance",
    "/admin/transcripts",
    "/admin/transcripts/*",
    "/admin/audit",
    "/admin/tenants",
    "/admin/business",
    "/admin/business/*",
    "/admin/api-keys",
    "/admin/api-keys/*",
    "/admin/outbound/*",
    "/admin/jobs/*",
    "/admin/faq",
    "/admin/faq/*",
  ]) {
    app.use(route, requireAdminRole);
  }

  app.get("/", (c) =>
    c.json({
      name: "aegis-voice-agent",
      version: "2.4.1",
      status: "ok",
      links: {
        dashboard: "/admin/dashboard",
        chat: "/app",
        health: "/health",
        ready: "/ready",
      },
    })
  );

  app.get("/app", (c) => {
    const htmlPath = path.resolve(process.cwd(), "src/admin/chat.html");
    return c.html(readFileSync(htmlPath, "utf8"));
  });

  app.get("/health", (c) => {
    try {
      getDb().prepare("SELECT 1").get();
      return c.json({ ok: true, ts: new Date().toISOString(), db: "up" });
    } catch (err) {
      logger.error("health check failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ ok: false, db: "down" }, 503);
    }
  });

  app.get("/ready", async (c) => {
    try {
      getDb().prepare("SELECT 1").get();
      loadBusiness();
      const env = getEnv();

      if (env.LLM_PROVIDER === "ollama") {
        // Ollama exposes model inventory at /api/tags; readiness should not
        // claim success when the configured local model is absent or offline.
        const tagsUrl = new URL("/api/tags", env.LLM_BASE_URL);
        let response: Response;
        try {
          response = await fetch(tagsUrl, { signal: AbortSignal.timeout(3_000) });
        } catch {
          return c.json({ ok: false, reason: "local_model_server_unavailable" }, 503);
        }
        if (!response.ok) {
          return c.json({ ok: false, reason: "local_model_server_unavailable" }, 503);
        }
        const inventory = await response.json().catch(() => null) as
          | { models?: Array<{ name?: string }> }
          | null;
        const modelAvailable = Boolean(inventory?.models?.some((model) => model.name === env.LLM_MODEL));
        if (!modelAvailable) {
          return c.json({ ok: false, reason: "configured_local_model_not_pulled" }, 503);
        }
      }

      return c.json({ ok: true, llm_provider: env.LLM_PROVIDER, model: env.LLM_MODEL });
    } catch (err) {
      return c.json(
        {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        },
        503
      );
    }
  });

  app.get("/prompt", async (c) => {
    const force = c.req.query("refresh") === "1";
    const text = await getSystemPrompt(force);
    return c.text(text);
  });

  app.get("/config", async (c) => {
    const cfg = await buildAgentConfig();
    return c.json({
      model: cfg.model,
      temperature: cfg.temperature,
      maxOutputTokens: cfg.maxOutputTokens,
      tools: cfg.tools.map((t) => t.function.name),
      business: {
        name: cfg.business.business.name,
        timezone: cfg.business.business.timezone,
        hours: cfg.business.business.hours,
        agent: cfg.business.agent.spoken_name,
        services: cfg.business.services.map((s) => ({
          id: s.id,
          name: s.name,
          duration_min: s.duration_min,
        })),
      },
      system_chars: cfg.system.length,
    });
  });

  app.get("/tools", (c) =>
    c.json(
      toolDefinitions.map((t) => ({
        name: t.function.name,
        description: t.function.description,
      }))
    )
  );

  app.post("/chat", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = chatBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: "invalid_body", details: parsed.error.flatten() },
        400
      );
    }
    const { message } = parsed.data;
    const session_id = parsed.data.session_id || randomUUID();
    try {
      const auth = c.get("auth");
      const result = await runSessionTurn(session_id, message, { trusted: auth?.role === "admin" || auth?.role === "legacy" });
      return c.json({
        reply: result.assistantText,
        session_id,
        tools: result.toolTrace.map((t) => ({
          name: t.name,
          result: t.result,
        })),
        ended: result.ended,
        transfer: result.transfer ?? null,
      });
    } catch (err) {
      logger.error("chat failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ error: "internal_error" }, 500);
    }
  });

  app.post("/session/reset", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = resetSessionBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "invalid_body" }, 400);
    }
    const sessionId = parsed.data.session_id || randomUUID();
    resetSession(sessionId);
    return c.json({ ok: true, session_id: sessionId });
  });

  // Generic inbound calls are privileged server-to-server entry points.
  // Operators may read operational records but cannot use this route to
  // bypass caller-identity checks on state-changing tools.
  app.use("/webhook/inbound", requireAdminRole);
  app.post("/webhook/inbound", inboundCall);
  app.post("/webhook/vapi", vapiWebhook);
  app.post("/webhook/retell", retellWebhook);
  app.post("/webhook/twilio/voice", twilioVoiceInbound);
  app.post("/webhook/twilio/gather", twilioGather);
  app.post("/webhook/twilio/sms", twilioSmsInbound);
  app.post("/elevenlabs/v1/chat/completions", elevenLabsLlmProxy);
  app.post("/elevenlabs/tools/:name", elevenLabsToolProxy);

  app.post("/tools/:name", async (c) => {
    const name = c.req.param("name");
    const raw = await c.req.json().catch(() => ({}));
    if (raw === null || typeof raw !== "object") {
      return c.json({ error: "invalid_body" }, 400);
    }
    const auth = c.get("auth");
    const result = await handleTool(name, raw, { trusted: auth?.role === "admin" || auth?.role === "legacy" });
    return c.json(result);
  });

  app.route("/admin", adminRoutes());

  if (env.NODE_ENV !== "production") {
    app.get("/debug/store", (c) => {
      const db = getDb();
      const appointments = db
        .prepare(
          "SELECT * FROM appointments ORDER BY created_at DESC LIMIT 100"
        )
        .all();
      const contacts = db
        .prepare("SELECT * FROM contacts ORDER BY updated_at DESC LIMIT 100")
        .all();
      return c.json({ appointments, contacts });
    });
  }

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    logger.error("unhandled", { error: err.message, stack: err.stack });
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}

async function main() {
  const env = getEnv();
  setDefaultTenant(env.TENANT_ID);
  getDb();
  await composePrompts();
  loadBusiness();

  const app = createApp();

  const server = serve(
    { fetch: app.fetch, port: env.PORT, hostname: env.HOST },
    (info) => {
      logger.info("aegis listening", {
        host: info.address,
        port: info.port,
        env: env.NODE_ENV,
        tenant: env.TENANT_ID,
      });
    }
  );

  const jobInterval = env.JOB_INTERVAL_MS;
  let sweepRunning = false;
  const sweep = setInterval(() => {
    if (sweepRunning) return;
    sweepRunning = true;
    void (async () => {
      try {
        const n = purgeExpiredSessions();
        if (n > 0) logger.info("purged sessions", { count: n });
        sweepRateLimitBuckets();
        for (const tid of listTenantIds()) {
          await runWithTenantAsync(tid, async () => {
            purgeExpiredCallerVerifications();
            purgeExpiredCallConsents();
            await dispatchDueOutboundWebhooks(20);
            await runReminders(24);
            await runNoShowSweep();
            await runReviewRequests();
            runRetentionPurge();
          });
        }
      } catch (err) {
        logger.error("background tick failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        sweepRunning = false;
      }
    })();
  }, jobInterval);

  const shutdown = (signal: string) => {
    logger.info("shutting down", { signal });
    clearInterval(sweep);
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

const isDirectRun =
  process.argv[1] &&
  (import.meta.url === `file://${process.argv[1]}` ||
    process.argv[1].endsWith("server.ts") ||
    process.argv[1].endsWith("server.js"));

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
