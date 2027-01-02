import { listUnpaidDepositAppointments } from "../db/appointments.js";
import { cancelAppointment } from "../services/calendar.js";
import { emitEvent } from "../services/events.js";
import { recordJobRun } from "../db/job-runs.js";
import { logger } from "../lib/logger.js";

/** Release appointments whose verified Stripe checkout failed or expired. */
export async function runUnpaidDepositCleanup(): Promise<{
  ok: true;
  canceled: number;
  failed: number;
}> {
  const due = listUnpaidDepositAppointments(100);
  let canceled = 0;
  let failed = 0;
  for (const appointment of due) {
    const result = await cancelAppointment({
      appointment_id: appointment.id,
      reason: `deposit_${appointment.deposit_status || "unpaid"}`,
    });
    if (!result.ok) {
      failed += 1;
      logger.warn("unpaid deposit appointment could not be released", {
        appointment_id: appointment.id,
        error: result.error,
      });
      continue;
    }
    await emitEvent("appointment.canceled", { appointment_id: appointment.id });
    canceled += 1;
  }
  recordJobRun("unpaid_deposit_cleanup", failed ? "partial" : "ok", { canceled, failed });
  logger.info("unpaid deposit cleanup complete", { canceled, failed });
  return { ok: true, canceled, failed };
}
