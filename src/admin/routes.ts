import { Hono, type Context } from "hono";
import { readFileSync } from "node:fs";
import path from "node:path";
import { listAppointments, cancelAppointment } from "../services/calendar.js";
import { findAppointmentById, markNoShow } from "../db/appointments.js";
import { listContacts } from "../db/contacts.js";
import { listAudit } from "../db/audit.js";
import {
  listTenantIds,
  loadBusiness,
  clearBusinessCache,
} from "../services/business.js";
import { getTenantId } from "../lib/tenant.js";
import { runReminders, runNoShowSweep } from "../jobs/reminders.js";
import { runReviewRequests } from "../jobs/reviews.js";
import { getMetrics } from "../services/metrics.js";
import { googleCalendarEnabled } from "../services/google-calendar.js";
import { externalCalendarEnabled } from "../services/calendar-adapters.js";
import { getEnv } from "../config/env.js";
import { listTickets, updateTicketStatus } from "../db/tickets.js";
import { listActiveWaitlist } from "../db/waitlist.js";
import { listTranscripts, getTranscript } from "../db/transcripts.js";
import { listFaq, upsertFaq, seedFaqFromConfig } from "../db/faq.js";
import { listOutboundWebhooks } from "../db/webhooks-out.js";
import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from "../db/api-keys.js";
import {
  createCampaign,
  listCampaigns,
  listQueuedCalls,
} from "../db/outbound.js";
import { getComplianceReport, runRetentionPurge } from "../services/compliance.js";
import { offerOpenSlot } from "../services/waitlist.js";
import { withDistributedLock } from "../db/distributed-locks.js";
import { runUnpaidDepositCleanup } from "../jobs/deposit-cleanup.js";

function boundedLimit(value: string | undefined, fallback = 50, maximum = 200): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.floor(parsed), 1), maximum);
}

export function adminRoutes(): Hono {
  const app = new Hono();

  app.get("/dashboard", (c) => {
    const htmlPath = path.resolve(process.cwd(), "src/admin/dashboard.html");
    const html = readFileSync(htmlPath, "utf8");
    return c.html(html);
  });

  app.get("/metrics", (c) => {
    const days = Number(c.req.query("days") || 30);
    const windowDays = Number.isFinite(days)
      ? Math.min(Math.max(days, 1), 365)
      : 30;
    return c.json(getMetrics(windowDays));
  });

  app.get("/integrations", (c) => {
    const env = getEnv();
    return c.json({
      google_calendar: {
        enabled: googleCalendarEnabled(),
        calendar_id_set: Boolean(env.GOOGLE_CALENDAR_ID),
      },
      external_calendar: externalCalendarEnabled(),
      ms_graph: Boolean(env.MS_GRAPH_TOKEN && env.MS_CALENDAR_ID),
      calendly: false,
      calendly_configured_but_not_supported: Boolean(env.CALENDLY_TOKEN),
      email: {
        resend: Boolean(env.RESEND_API_KEY && env.EMAIL_FROM),
        postmark: Boolean(env.POSTMARK_SERVER_TOKEN && env.EMAIL_FROM),
      },
      sms: {
        twilio: Boolean(
          env.TWILIO_ACCOUNT_SID &&
            env.TWILIO_AUTH_TOKEN &&
            env.TWILIO_FROM_NUMBER
        ),
      },
      payments: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
      payment_links_configured: Boolean(env.STRIPE_SECRET_KEY || env.PAYMENT_LINK_TEMPLATE),
      payment_webhook_reconciliation: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
      outbound_webhooks: Boolean(env.OUTBOUND_WEBHOOK_URL),
    });
  });

  app.get("/compliance", (c) => c.json(getComplianceReport()));

  app.get("/appointments", (c) => {
    const status = c.req.query("status") || undefined;
    const from = c.req.query("from") || undefined;
    const to = c.req.query("to") || undefined;
    const limit = boundedLimit(c.req.query("limit"));
    return c.json({
      tenant_id: getTenantId(),
      appointments: listAppointments({ status, from, to, limit }),
    });
  });

  app.get("/appointments/:id", (c) => {
    const appt = findAppointmentById(c.req.param("id"));
    if (!appt) return c.json({ error: "not_found" }, 404);
    return c.json({ appointment: appt });
  });

  app.post("/appointments/:id/cancel", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const reason =
      typeof (body as { reason?: string }).reason === "string"
        ? (body as { reason: string }).reason
        : "admin_cancel";
    const result = await cancelAppointment({
      appointment_id: c.req.param("id"),
      reason,
    });
    if (!result.ok) return c.json(result, 404);
    if (result.ok) {
      await offerOpenSlot({
        service_id: result.appointment.service_id,
        start_iso: result.appointment.start_iso,
        location_id: result.appointment.location_id ?? undefined,
      });
    }
    return c.json(result);
  });

  app.post("/appointments/:id/no-show", (c) => {
    try {
      const appt = markNoShow(c.req.param("id"));
      return c.json({ ok: true, appointment: appt });
    } catch {
      return c.json({ error: "not_found" }, 404);
    }
  });

  app.get("/contacts", (c) => {
    const limit = boundedLimit(c.req.query("limit"));
    return c.json({
      tenant_id: getTenantId(),
      contacts: listContacts(limit),
    });
  });

  app.get("/waitlist", (c) => {
    const service_id = c.req.query("service_id") || undefined;
    return c.json({ entries: listActiveWaitlist({ service_id }) });
  });

  app.get("/tickets", (c) => {
    const status = c.req.query("status") || undefined;
    const limit = boundedLimit(c.req.query("limit"));
    return c.json({ tickets: listTickets({ status, limit }) });
  });

  app.post("/tickets/:id/status", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const status = (body as { status?: string }).status;
    if (!status || !["open", "in_progress", "closed"].includes(status)) {
      return c.json({ error: "invalid_status" }, 400);
    }
    const ticket = updateTicketStatus(
      c.req.param("id"),
      status as "open" | "in_progress" | "closed"
    );
    if (!ticket) return c.json({ error: "not_found" }, 404);
    return c.json({ ticket });
  });

  app.get("/transcripts", (c) => {
    const limit = boundedLimit(c.req.query("limit"));
    return c.json({ transcripts: listTranscripts(limit) });
  });

  app.get("/transcripts/:id", (c) => {
    const t = getTranscript(c.req.param("id"));
    if (!t) return c.json({ error: "not_found" }, 404);
    return c.json({ transcript: t });
  });

  app.get("/faq", (c) => {
    const lang = c.req.query("language") || "en";
    return c.json({ entries: listFaq(lang) });
  });

  app.post("/faq", async (c) => {
    const body = await c.req.json();
    const entry = upsertFaq(body as Parameters<typeof upsertFaq>[0]);
    return c.json({ entry });
  });

  app.post("/faq/seed", async (c) => {
    const business = loadBusiness() as ReturnType<typeof loadBusiness> & {
      faq?: Array<{ question: string; answer: string; tags?: string[]; language?: string }>;
    };
    const n = seedFaqFromConfig(business.faq || []);
    return c.json({ ok: true, seeded: n });
  });

  app.get("/webhooks/outbound", (c) => {
    return c.json({ events: listOutboundWebhooks(50) });
  });

  app.get("/api-keys", (c) => c.json({ keys: listApiKeys() }));

  app.post("/api-keys", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const role = (body as { role?: string }).role || "readonly";
    if (!["admin", "operator", "readonly"].includes(role)) {
      return c.json({ error: "invalid_role" }, 400);
    }
    const { record, secret } = createApiKey({
      role: role as "admin" | "operator" | "readonly",
      label: (body as { label?: string }).label,
    });
    return c.json({
      key: {
        id: record.id,
        role: record.role,
        prefix: record.key_prefix,
        label: record.label,
      },
      secret,
      warning: "Store the secret now; it will not be shown again.",
    });
  });

  app.post("/api-keys/:id/revoke", (c) => {
    const ok = revokeApiKey(c.req.param("id"));
    return c.json({ ok });
  });

  app.get("/outbound/campaigns", (c) =>
    c.json({ campaigns: listCampaigns() })
  );

  app.post("/outbound/campaigns", async (c) => {
    const body = await c.req.json();
    const camp = createCampaign(
      body as { name: string; script: string; target_filter?: Record<string, unknown> }
    );
    return c.json({ campaign: camp });
  });

  app.post("/outbound/campaigns/:id/enqueue", (c) => {
    // Queue records have no dispatcher/provider dialer in this build. Do not
    // create a queued item that will never be delivered or imply a call started.
    return c.json({ error: "outbound_campaign_dispatch_not_supported" }, 501);
  });

  app.get("/outbound/queue", (c) =>
    c.json({ calls: listQueuedCalls(50) })
  );

  app.get("/audit", (c) => {
    const limit = boundedLimit(c.req.query("limit"));
    const action = c.req.query("action") || undefined;
    return c.json({
      tenant_id: getTenantId(),
      events: listAudit({ limit, action }),
    });
  });

  app.get("/tenants", (c) => {
    return c.json({ tenants: listTenantIds(), current: getTenantId() });
  });

  app.get("/business", (c) => {
    return c.json({ tenant_id: getTenantId(), business: loadBusiness() });
  });

  app.post("/business/reload", (c) => {
    clearBusinessCache();
    return c.json({ ok: true, business: loadBusiness(true) });
  });

  async function runManualJob<T>(c: Context, name: string, callback: () => Promise<T> | T) {
    const result = await withDistributedLock(`job:${name}`, callback, {
      waitMs: 0,
      leaseMs: 180_000,
      heartbeatMs: 30_000,
    });
    if (!result.acquired) return c.json({ ok: false, error: "job_already_running" }, 409);
    return c.json(result.value);
  }

  app.post("/jobs/reminders", async (c) => runManualJob(c, "reminders", () => runReminders(24)));
  app.post("/jobs/no-shows", async (c) => runManualJob(c, "no-show-sweep", () => runNoShowSweep()));
  app.post("/jobs/reviews", async (c) => runManualJob(c, "review-requests", () => runReviewRequests()));
  app.post("/jobs/retention", async (c) => runManualJob(c, "retention-purge", () => runRetentionPurge()));
  app.post("/jobs/deposit-cleanup", async (c) => runManualJob(c, "unpaid-deposit-cleanup", () => runUnpaidDepositCleanup()));

  return app;
}
