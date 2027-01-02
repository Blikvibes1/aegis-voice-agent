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
  let env;
  try {
    env = getEnv();
    add("env_parse", true, `NODE_ENV=${env.NODE_ENV}`);
  } catch (err) {
    add("env_parse", false, err instanceof Error ? err.message : String(err));
    printAndExit();
    return;
  }

  const llmConfigured = Boolean(env.LLM_MODEL && env.LLM_BASE_URL);
  add(
    "llm_provider_configured",
    llmConfigured,
    llmConfigured
      ? `local Ollama configured · model=${env.LLM_MODEL} · endpoint=${env.LLM_BASE_URL}; server reachability is not tested here`
      : "BLOCKED: local model endpoint or model name is missing"
  );

  add(
    "api_keys_production",
    env.NODE_ENV !== "production" || Boolean(env.API_KEYS?.trim()),
    env.NODE_ENV === "production"
      ? env.API_KEYS
        ? "set"
        : "REQUIRED in production"
      : "skipped (not production)"
  );

  let baseUrlOk = true;
  try {
    const baseUrl = new URL(env.PUBLIC_BASE_URL);
    baseUrlOk = env.NODE_ENV !== "production" || baseUrl.protocol === "https:";
  } catch {
    baseUrlOk = false;
  }
  add(
    "public_base_url_https",
    baseUrlOk,
    env.NODE_ENV === "production" ? env.PUBLIC_BASE_URL : "not required outside production"
  );

  setDefaultTenant(env.TENANT_ID);
  try {
    getDb().prepare("SELECT 1").get();
    add("database", true, resolvePath(env.DATABASE_PATH));
  } catch (err) {
    add("database", false, err instanceof Error ? err.message : String(err));
  }

  try {
    const row = getDb().prepare("SELECT COUNT(*) AS count FROM intake_records").get() as { count: number };
    const storedIntakeCount = Number(row?.count ?? 0);
    add(
      "legacy_intake_data_secured",
      storedIntakeCount === 0,
      storedIntakeCount
        ? `BLOCKED: ${storedIntakeCount} existing intake record(s) may contain plaintext sensitive data; secure migration or authorized purge is required`
        : "no existing intake records"
    );
  } catch (err) {
    add("legacy_intake_data_secured", false, err instanceof Error ? err.message : String(err));
  }

  const tenants = listTenantIds();
  add("tenants", tenants.length > 0, tenants.join(", ") || "none");
  add(
    "multi_tenant_provider_routing",
    tenants.length <= 1,
    tenants.length > 1
      ? `BLOCKED: ${tenants.length} tenants are configured, but provider webhook-to-tenant routing is not implemented; unbound webhooks are rejected safely`
      : "single-tenant routing does not require provider tenant mapping"
  );

  let business: ReturnType<typeof loadBusiness> | undefined;
  try {
    business = loadBusiness();
    add(
      "business_config",
      Boolean(business.business?.name && business.services?.length),
      `${business.business.name} · tz=${business.business.timezone} · services=${business.services.length}`
    );
    add(
      "business_hours",
      Boolean(business.business.hours && Object.keys(business.business.hours).length),
      JSON.stringify(business.business.hours)
    );

    const voiceId = business.agent?.voice_id?.trim() ?? "";
    const voiceConfigured = Boolean(voiceId && !/^(replace_me|default|placeholder)$/i.test(voiceId));
    add(
      "voice_configured",
      voiceConfigured,
      voiceConfigured ? "voice ID configured" : "BLOCKED: agent voice_id is missing or still a placeholder"
    );

    const transferTargets = (business.staff ?? []).filter((member) => member.transferable).length;
    const elevenLabsTransferReady = Boolean(
      env.ELEVENLABS_AGENT_ID && env.ELEVENLABS_LLM_API_KEY && env.ELEVENLABS_TRANSFER_CONFIGURED
    );
    add(
      "call_transfer_supported",
      transferTargets === 0 || elevenLabsTransferReady,
      transferTargets
        ? elevenLabsTransferReady
          ? "ElevenLabs native transfer is declared configured; complete and retain a successful live transfer test before release"
          : `BLOCKED: ${transferTargets} staff transfer target(s) exist; configure and test ElevenLabs native transfer, then set ELEVENLABS_TRANSFER_CONFIGURED=true`
        : "no call transfer targets configured"
    );

    const healthcareVertical = /health|clinic|medical|dental|therapy|physio|hospital|doctor/i.test(
      business.business.vertical || ""
    );
    const phiEnabled = Boolean(business.compliance?.phi) || healthcareVertical;
    add(
      "phi_storage_supported",
      !phiEnabled,
      phiEnabled
        ? "BLOCKED: PHI/healthcare use is not released; mapped fields in 13 tables have application-level encryption, but production legacy migration, backup/restore verification, retention, consent, residual export/log paths and provider processing are not verified"
        : "PHI mode disabled for a non-healthcare vertical"
    );

    add(
      "intake_storage_supported",
      false,
      "BLOCKED: intake fields have application-level encryption, but sensitive writes remain disabled until production legacy migration, protected retention, consent and residual data-path reviews are verified"
    );

    const recordingRequired = Boolean(business.compliance?.recording_notice);
    add(
      "recording_consent_enforced",
      !recordingRequired,
      recordingRequired
        ? "BLOCKED for ElevenLabs/other providers: Twilio inbound AEGIS calls now require DTMF consent before speech processing, but AEGIS cannot configure or verify ElevenLabs platform recording. Keep provider recording disabled until its native consent flow is separately configured and live-tested."
        : "recording notice not required"
    );

    const depositRequired = Boolean(business.policy?.deposit_required);
    const paymentsConfigured = Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);
    add(
      "required_deposit_payments",
      !depositRequired || paymentsConfigured,
      depositRequired
        ? paymentsConfigured
          ? "Stripe Checkout and webhook signing secret are configured; complete a real settlement test before release"
          : "BLOCKED: required deposits need STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET; static payment-link templates cannot verify settlement"
        : "deposit not required"
    );
    add(
      "payment_webhook_reconciliation",
      !depositRequired || paymentsConfigured,
      depositRequired
        ? paymentsConfigured
          ? "signed, idempotent Stripe Checkout webhook is implemented; verify a real paid, failed and expired session in staging"
          : "BLOCKED: no verified Stripe webhook signing configuration"
        : "deposit reconciliation not required"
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
    googleCalendarEnabled() ? "configured" : "optional integration not configured; local calendar only"
  );
  const elevenLabsGatewayConfigured = Boolean(env.ELEVENLABS_AGENT_ID && env.ELEVENLABS_LLM_API_KEY && env.ELEVENLABS_TOOLS_API_KEY);
  add(
    "elevenlabs_llm_gateway",
    elevenLabsGatewayConfigured,
    elevenLabsGatewayConfigured
      ? `ElevenLabs agent ${env.ELEVENLABS_AGENT_ID} has a dedicated authenticated custom-LLM gateway key configured`
      : "BLOCKED: configure ELEVENLABS_AGENT_ID plus separate 32+ character ELEVENLABS_LLM_API_KEY and ELEVENLABS_TOOLS_API_KEY secrets"
  );

  const signedWebhookProviderConfigured = Boolean(
    env.VAPI_WEBHOOK_SECRET || env.RETELL_API_KEY || env.TWILIO_AUTH_TOKEN || elevenLabsGatewayConfigured
  );
  add(
    "telephony_webhook_security",
    signedWebhookProviderConfigured,
    signedWebhookProviderConfigured
      ? elevenLabsGatewayConfigured
        ? "authenticated ElevenLabs custom-LLM gateway is configured; telephony/SIP connection must still be verified in ElevenLabs"
        : "at least one provider webhook signing secret is configured"
      : "BLOCKED: configure the ElevenLabs custom-LLM gateway or a signed Vapi, Retell, or Twilio webhook"
  );

  add(
    "sms_twilio",
    true,
    env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER
      ? "configured"
      : "optional integration not configured"
  );
  add(
    "email",
    true,
    env.EMAIL_FROM && (env.RESEND_API_KEY || env.POSTMARK_SERVER_TOKEN)
      ? "configured"
      : "optional integration not configured"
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
      : "\nAll required checks passed; optional integrations are informational."
  );
  closeDb();
  const requiredFail = checks.some(
    (c) =>
      !c.ok &&
      [
        "env_parse",
        "llm_provider_configured",
        "api_keys_production",
        "public_base_url_https",
        "database",
        "legacy_intake_data_secured",
        "telephony_webhook_security",
        "elevenlabs_llm_gateway",
        "tenants",
        "multi_tenant_provider_routing",
        "business_config",
        "business_hours",
        "voice_configured",
        "call_transfer_supported",
        "phi_storage_supported",
        "intake_storage_supported",
        "recording_consent_enforced",
        "required_deposit_payments",
        "payment_webhook_reconciliation",
        "prompts_dir",
      ].includes(c.name)
  );
  process.exit(requiredFail ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
