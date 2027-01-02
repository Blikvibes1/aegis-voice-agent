/**
 * HIPAA-oriented compliance helpers (operational packaging, not a certification).
 * Enables retention policies, access logging expectations, and config checks.
 */
import { getEnv } from "../config/env.js";
import { getDb, nowIso } from "../db/client.js";
import { getTenantId } from "../lib/tenant.js";
import { loadBusiness } from "./business.js";
import { logger } from "../lib/logger.js";

export type ComplianceReport = {
  phi_mode: boolean;
  recording_notice_required: boolean;
  encryption_at_rest: string;
  audit_retention_days: number;
  transcript_retention_days: number;
  recommendations: string[];
  ok: boolean;
};

export function getComplianceReport(): ComplianceReport {
  const env = getEnv();
  const business = loadBusiness();
  const healthcareVertical = /health|clinic|medical|dental|therapy|physio|hospital|doctor/i.test(
    business.business.vertical || ""
  );
  const phi = Boolean(business.compliance?.phi) || healthcareVertical;
  const recording = Boolean(business.compliance?.recording_notice);
  const encryptionConfigured = Boolean(
    env.DATA_ENCRYPTION_KEYS && env.DATA_ENCRYPTION_ACTIVE_KEY_ID && env.DATA_LOOKUP_KEY
  );
  const recommendations: string[] = [
    "Sensitive intake writes remain disabled until legacy migration, protected retention and consent controls are verified.",
  ];

  if (phi) {
    recommendations.push(
      "Field-level encryption is partial; legacy migration and restore verification must be completed and independently confirmed. Remaining data paths, exports, logs, encrypted backups and provider processing must be verified before PHI handling."
    );
    recommendations.push(
      "Execute a BAA with the LLM provider and hosting vendor before any PHI processing."
    );
    recommendations.push(
      "The current retention purge does not delete intake and contact records; define and implement PHI-specific retention before production use."
    );
  }
  if (recording) {
    recommendations.push(
      "Twilio inbound calls now require explicit DTMF consent before AEGIS processes caller speech. AEGIS cannot control ElevenLabs' platform recording setting: disable ElevenLabs recording unless a separate provider-side consent flow is configured and live-tested. Do not assume the Twilio gate protects other providers."
    );
  }
  if (phi && !env.BA_CONTACT_EMAIL) {
    recommendations.push("Set BA_CONTACT_EMAIL for business-associate inquiries.");
  }

  return {
    phi_mode: phi,
    recording_notice_required: recording,
    encryption_at_rest: phi
      ? encryptionConfigured
        ? "partial_field_level"
        : "not_configured"
      : encryptionConfigured
        ? "partial_field_level"
        : env.DATABASE_PATH.includes(":memory:")
          ? "memory"
          : "filesystem-dependent",
    audit_retention_days: env.AUDIT_RETENTION_DAYS ?? 365,
    transcript_retention_days: env.TRANSCRIPT_RETENTION_DAYS ?? 90,
    recommendations,
    ok: recommendations.length === 0,
  };
}

/** Purge old transcripts and audit rows per retention policy */
export function runRetentionPurge(): {
  transcripts: number;
  audit: number;
  outbound_webhooks: number;
  payment_webhook_events: number;
} {
  const env = getEnv();
  const tenant = getTenantId();
  const transcriptDays = env.TRANSCRIPT_RETENTION_DAYS ?? 90;
  const auditDays = env.AUDIT_RETENTION_DAYS ?? 365;
  const tCut = new Date(
    Date.now() - transcriptDays * 24 * 3600_000
  ).toISOString();
  const aCut = new Date(Date.now() - auditDays * 24 * 3600_000).toISOString();

  const t = getDb()
    .prepare(
      `DELETE FROM call_transcripts WHERE tenant_id = ? AND created_at < ?`
    )
    .run(tenant, tCut);
  const a = getDb()
    .prepare(`DELETE FROM audit_log WHERE tenant_id = ? AND created_at < ?`)
    .run(tenant, aCut);
  const webhookCutoff = new Date(
    Date.now() - (env.OUTBOUND_WEBHOOK_RETENTION_DAYS ?? 90) * 24 * 3600_000
  ).toISOString();
  const w = getDb()
    .prepare(
      `DELETE FROM outbound_webhooks WHERE tenant_id = ? AND status IN (?, ?, ?, ?) AND created_at < ?`
    )
    .run(tenant, "delivered", "dead_letter", "failed", "error", webhookCutoff);
  const p = getDb()
    .prepare(
      `DELETE FROM payment_webhook_events
        WHERE tenant_id = ? AND status IN (?, ?, ?) AND processed_at < ?`
    )
    .run(tenant, "processed", "ignored", "rejected", aCut);

  const result = {
    transcripts: Number(t.changes) || 0,
    audit: Number(a.changes) || 0,
    outbound_webhooks: Number(w.changes) || 0,
    payment_webhook_events: Number(p.changes) || 0,
  };
  if (result.transcripts || result.audit || result.outbound_webhooks || result.payment_webhook_events) {
    logger.info("retention purge", { ...result, at: nowIso() });
  }
  return result;
}

export function recordingConsentPrompt(language: "en" | "es" = "en"): string {
  if (language === "es") {
    return "Esta llamada puede ser grabada para control de calidad y para su expediente. Presione 1 para aceptar y continuar. Presione 2 para rechazar.";
  }
  return "This call may be recorded for quality assurance and your record. Press 1 to agree and continue. Press 2 to decline.";
}
