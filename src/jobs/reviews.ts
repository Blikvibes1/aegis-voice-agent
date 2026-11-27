import {
  listDueReviews,
  markReviewSent,
} from "../db/appointments.js";
import { sendReviewRequest } from "../services/messaging.js";
import { emitEvent } from "../services/events.js";
import { audit } from "../db/audit.js";
import { getDb, nowIso, newId } from "../db/client.js";
import { getTenantId } from "../lib/tenant.js";
import { logger } from "../lib/logger.js";

export async function runReviewRequests(): Promise<{
  ok: true;
  sent: number;
  failed: number;
}> {
  // Appointments that ended between 20h and 48h ago
  const now = Date.now();
  const before = new Date(now - 20 * 3600_000).toISOString();
  const after = new Date(now - 48 * 3600_000).toISOString();
  const due = listDueReviews(before, after);
  let sent = 0;
  let failed = 0;
  for (const appt of due) {
    const result = await sendReviewRequest(appt.id);
    if (result.ok) {
      markReviewSent(appt.id);
      await emitEvent("review.requested", { appointment_id: appt.id });
      audit("job.review_sent", { appointment_id: appt.id });
      sent += 1;
    } else {
      failed += 1;
    }
  }
  getDb()
    .prepare(
      `INSERT INTO job_runs (id, tenant_id, job_name, status, detail, created_at)
       VALUES (?, ?, 'reviews', 'ok', ?, ?)`
    )
    .run(
      newId("job"),
      getTenantId(),
      JSON.stringify({ sent, failed }),
      nowIso()
    );
  logger.info("review job complete", { sent, failed });
  return { ok: true, sent, failed };
}
