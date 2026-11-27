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
  const phi = Boolean(business.compliance?.phi);
  const recording = Boolean(business.compliance?.recording_notice);
  const recommendations: string[] = [];

  if (phi && env.NODE_ENV === "production" && !env.ENCRYPTION_KEY) {
    recommendations.push(
      "Set ENCRYPTION_KEY for field-level encryption of sensitive columns in production PHI mode."
    );
  }
  if (phi && !env.BA_CONTACT_EMAIL) {
    recommendations.push(
      "Set BA_CONTACT_EMAIL for business-associate inquiries."
    );
  }
  if (phi) {
    recommendations.push(
      "Execute a BAA with your LLM provider and hosting vendor before handling PHI in production."
    );
  }

  return {
    phi_mode: phi,
    recording_notice_required: recording,
    encryption_at_rest:
      env.ENCRYPTION_KEY || env.DATABASE_PATH.includes(":memory:")
        ? env.ENCRYPTION_KEY
          ? "app-level-key-configured"
          : "memory"
        : "filesystem-dependent",
    audit_retention_days: env.AUDIT_RETENTION_DAYS ?? 365,
    transcript_retention_days: env.TRANSCRIPT_RETENTION_DAYS ?? 90,
    recommendations,
    ok: recommendations.filter((r) => r.startsWith("Set ")).length === 0,
  };
}

/** Purge old transcripts and audit rows per retention policy */
export function runRetentionPurge(): {
  transcripts: number;
  audit: number;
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

  const result = {
    transcripts: Number(t.changes) || 0,
    audit: Number(a.changes) || 0,
  };
  if (result.transcripts || result.audit) {
    logger.info("retention purge", { ...result, at: nowIso() });
  }
  return result;
}

export function recordingConsentPrompt(language: "en" | "es" = "en"): string {
  if (language === "es") {
    return "Esta llamada puede ser grabada para control de calidad y para su expediente. ¿Continúa de acuerdo?";
  }
  return "This call may be recorded for quality assurance and your record. Do you agree to continue?";
}
