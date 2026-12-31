import { getEnv } from "../config/env.js";
import { getDb, closeDb } from "../db/client.js";
import { setDefaultTenant, runWithTenantAsync } from "../lib/tenant.js";
import { listTenantIds } from "../services/business.js";
import { runReminders, runNoShowSweep } from "./reminders.js";
import { runReviewRequests } from "./reviews.js";
import { runRetentionPurge } from "../services/compliance.js";
import { dispatchDueOutboundWebhooks } from "../services/events.js";
import { logger } from "../lib/logger.js";

let tickRunning = false;

async function tick() {
  // setInterval does not wait for an async callback; skip a new cycle while
  // the previous tenant sweep is still running.
  if (tickRunning) {
    logger.warn("job tick skipped; previous tick still running");
    return;
  }
  tickRunning = true;
  try {
    for (const tid of listTenantIds()) {
      await runWithTenantAsync(tid, async () => {
        await dispatchDueOutboundWebhooks(20);
        await runReminders(24);
        await runNoShowSweep();
        await runReviewRequests();
        runRetentionPurge();
      });
    }
  } finally {
    tickRunning = false;
  }
}

async function main() {
  const env = getEnv();
  setDefaultTenant(env.TENANT_ID);
  getDb();
  logger.info("jobs worker started", { interval_ms: env.JOB_INTERVAL_MS });
  await tick();
  setInterval(() => {
    void tick().catch((err) =>
      logger.error("job tick failed", {
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }, env.JOB_INTERVAL_MS);
}

main().catch((err) => {
  console.error(err);
  closeDb();
  process.exit(1);
});
