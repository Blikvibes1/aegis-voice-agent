import { withDistributedLock } from "../db/distributed-locks.js";
import { purgeExpiredCallerVerifications } from "../services/caller-verification.js";
import { purgeExpiredCallConsents } from "../services/call-consent.js";
import { dispatchDueOutboundWebhooks } from "../services/events.js";
import { runRetentionPurge } from "../services/compliance.js";
import { runReminders, runNoShowSweep } from "./reminders.js";
import { runReviewRequests } from "./reviews.js";
import { runUnpaidDepositCleanup } from "./deposit-cleanup.js";
import { logger } from "../lib/logger.js";

async function runLockedJob(name: string, callback: () => Promise<unknown> | unknown): Promise<void> {
  const result = await withDistributedLock(`job:${name}`, callback, {
    waitMs: 0,
    leaseMs: 180_000,
    heartbeatMs: 30_000,
  });
  if (!result.acquired) logger.info("scheduled job skipped; another process owns its lease", { job: name });
}

/** Shared maintenance entry point for server and standalone worker processes. */
export async function runTenantMaintenance(): Promise<void> {
  purgeExpiredCallerVerifications();
  purgeExpiredCallConsents();

  // The outbox has its own per-delivery atomic lease, so multiple workers can
  // safely drain different due rows without a tenant-wide maintenance lock.
  await dispatchDueOutboundWebhooks(20);

  await runLockedJob("reminders", () => runReminders(24));
  await runLockedJob("no-show-sweep", () => runNoShowSweep());
  await runLockedJob("review-requests", () => runReviewRequests());
  await runLockedJob("retention-purge", () => runRetentionPurge());
  await runLockedJob("unpaid-deposit-cleanup", () => runUnpaidDepositCleanup());
}
