import {
  listDueReminders,
  markReminderSent,
  listStaleBooked,
  markNoShow,
} from "../db/appointments.js";
import { sendConfirmation } from "../services/messaging.js";
import { loadBusiness } from "../services/business.js";
import { audit } from "../db/audit.js";
import { getDb, nowIso, newId } from "../db/client.js";
import { getTenantId } from "../lib/tenant.js";
import { logger } from "../lib/logger.js";

function recordJob(
  jobName: string,
  status: string,
  detail: Record<string, unknown>
): void {
  getDb()
    .prepare(
      `INSERT INTO job_runs (id, tenant_id, job_name, status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      newId("job"),
      getTenantId(),
      jobName,
      status,
      JSON.stringify(detail),
      nowIso()
    );
}

/**
 * Send reminders for appointments starting within the next N hours
 * (default 24h) that have not been reminded yet.
 */
export async function runReminders(hoursAhead = 24): Promise<{
  ok: true;
  sent: number;
  failed: number;
  skipped: number;
}> {
  const now = Date.now();
  const fromIso = new Date(now).toISOString();
  const toIso = new Date(now + hoursAhead * 3600_000).toISOString();
  const due = listDueReminders(fromIso, toIso);
  const business = loadBusiness();

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const appt of due) {
    if (!appt.contact_phone) {
      skipped += 1;
      continue;
    }
    const result = await sendConfirmation({
      appointment_id: appt.id,
      channel: "both",
    });
    if (result.ok) {
      markReminderSent(appt.id);
      audit("job.reminder_sent", {
        appointment_id: appt.id,
        start_iso: appt.start_iso,
        business: business.business.name,
      });
      sent += 1;
    } else {
      failed += 1;
      logger.warn("reminder failed", {
        appointment_id: appt.id,
        error: result.error,
      });
    }
  }

  const summary = { sent, failed, skipped, window_to: toIso };
  recordJob("reminders", "ok", summary);
  logger.info("reminders job complete", summary);
  return { ok: true, ...summary };
}

/**
 * Mark booked appointments whose end time has passed as no_show.
 */
export async function runNoShowSweep(): Promise<{
  ok: true;
  marked: number;
}> {
  const stale = listStaleBooked(new Date().toISOString());
  let marked = 0;
  for (const appt of stale) {
    markNoShow(appt.id);
    audit("job.no_show", { appointment_id: appt.id });
    marked += 1;
  }
  recordJob("no_show_sweep", "ok", { marked });
  logger.info("no-show sweep complete", { marked });
  return { ok: true, marked };
}
