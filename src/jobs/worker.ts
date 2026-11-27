import { getEnv } from "../config/env.js";
import { getDb, closeDb } from "../db/client.js";
import { setDefaultTenant, runWithTenantAsync } from "../lib/tenant.js";
import { listTenantIds } from "../services/business.js";
import { runReminders, runNoShowSweep } from "./reminders.js";
import { runReviewRequests } from "./reviews.js";
import { runRetentionPurge } from "../services/compliance.js";
import { logger } from "../lib/logger.js";

async function tick() {
  for (const tid of listTenantIds()) {
    await runWithTenantAsync(tid, async () => {
      await runReminders(24);
      await runNoShowSweep();
      await runReviewRequests();
      runRetentionPurge();
    });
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
