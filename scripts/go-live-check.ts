/**
 * Pre-flight checks for production deploy.
 * Usage: npm run go-live-check
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { getEnv, resolvePath } from "../src/config/env.js";
import { getDb, closeDb } from "../src/db/client.js";
import { loadBusiness, listTenantIds } from "../src/services/business.js";
import { googleCalendarEnabled } from "../src/services/google-calendar.js";
import { setDefaultTenant } from "../src/lib/tenant.js";

type Check = { name: string; ok: boolean; detail: string };

const checks: Check[] = [];

function add(name: string, ok: boolean, detail: string) {
  checks.push({ name, ok, detail });
}

async function main() {
  process.env.OPENAI_API_KEY =
    process.env.OPENAI_API_KEY || "go-live-placeholder";

  let env;
  try {
    env = getEnv();
    add("env_parse", true, `NODE_ENV=${env.NODE_ENV}`);
  } catch (err) {
    add("env_parse", false, err instanceof Error ? err.message : String(err));
    printAndExit();
    return;
  }

  const key = env.OPENAI_API_KEY || "";
  const keyOk =
    key.length > 20 &&
    !key.includes("placeholder") &&
    (key.startsWith("sk-") || key.startsWith("sk-proj-"));
  add("openai_key", keyOk, keyOk ? "set" : "missing or invalid shape");

  add(
    "api_keys_production",
    env.NODE_ENV !== "production" || Boolean(env.API_KEYS?.trim()),
    env.NODE_ENV === "production"
      ? env.API_KEYS
        ? "set"
        : "REQUIRED in production"
      : "skipped (not production)"
  );

  add(
    "public_base_url_https",
    env.NODE_ENV !== "production" ||
      env.PUBLIC_BASE_URL.startsWith("https://"),
    env.PUBLIC_BASE_URL
  );

  setDefaultTenant(env.TENANT_ID);
  try {
    getDb().prepare("SELECT 1").get();
    add("database", true, resolvePath(env.DATABASE_PATH));
  } catch (err) {
    add("database", false, err instanceof Error ? err.message : String(err));
  }

  const tenants = listTenantIds();
  add("tenants", tenants.length > 0, tenants.join(", ") || "none");

  try {
    const b = loadBusiness();
    add(
      "business_config",
      Boolean(b.business?.name && b.services?.length),
      `${b.business.name} · tz=${b.business.timezone} · services=${b.services.length}`
    );
    add(
      "business_hours",
      Boolean(b.business.hours && Object.keys(b.business.hours).length),
      JSON.stringify(b.business.hours)
    );
  } catch (err) {
    add(
      "business_config",
      false,
      err instanceof Error ? err.message : String(err)
    );
  }

  add(
    "google_calendar",
    true,
    googleCalendarEnabled() ? "enabled" : "disabled (local calendar only)"
  );
  add(
    "sms_twilio",
    true,
    env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER
      ? "configured"
      : "not configured"
  );
  add(
    "email",
    true,
    env.EMAIL_FROM && (env.RESEND_API_KEY || env.POSTMARK_SERVER_TOKEN)
      ? "configured"
      : "not configured"
  );

  const promptsDir = path.resolve(process.cwd(), "prompts");
  add("prompts_dir", existsSync(promptsDir), promptsDir);

  printAndExit();
}

function printAndExit() {
  console.log("AEGIS go-live check\n");
  let failed = 0;
  for (const c of checks) {
    const mark = c.ok ? "OK  " : "FAIL";
    if (!c.ok) failed += 1;
    console.log(`[${mark}] ${c.name}: ${c.detail}`);
  }
  console.log(
    failed
      ? `\n${failed} required check(s) failed.`
      : "\nAll required checks passed (integration warnings are informational)."
  );
  closeDb();
  // Only hard-fail on required checks (openai, api keys, db, business)
  const requiredFail = checks.some(
    (c) =>
      !c.ok &&
      ["env_parse", "openai_key", "api_keys_production", "database", "business_config"].includes(
        c.name
      )
  );
  process.exit(requiredFail ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
