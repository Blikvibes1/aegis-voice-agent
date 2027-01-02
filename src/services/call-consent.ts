import { getDb, newId, nowIso } from "../db/client.js";
import { getTenantId } from "../lib/tenant.js";

export type CallConsentStatus = "pending" | "granted" | "denied" | "expired";

export type CallConsent = {
  status: CallConsentStatus;
  provider: string;
  notice_version: string;
  decided_at: string | null;
  expires_at: string;
};

const NOTICE_VERSION = "recording-notice-v1";
const CONSENT_TTL_MS = 24 * 60 * 60_000;

/** Create a pending consent decision once for this tenant/provider call. */
export function beginCallConsent(input: {
  sessionId: string;
  provider: string;
}): CallConsent {
  const sessionId = input.sessionId.trim();
  const provider = input.provider.trim().toLowerCase();
  if (!sessionId || sessionId.length > 128 || !/^[a-z0-9_-]{2,32}$/.test(provider)) {
    throw new Error("invalid_call_consent_context");
  }
  const now = nowIso();
  const expiresAt = new Date(Date.now() + CONSENT_TTL_MS).toISOString();
  getDb().prepare(
    `INSERT OR IGNORE INTO call_consents
      (id, tenant_id, session_id, provider, status, notice_version, decided_at, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', ?, NULL, ?, ?, ?)`
  ).run(newId("consent"), getTenantId(), sessionId, provider, NOTICE_VERSION, expiresAt, now, now);
  return getCallConsent(sessionId, provider)!;
}

/** Only a pending, unexpired call may receive a one-way consent decision. */
export function decideCallConsent(input: {
  sessionId: string;
  provider: string;
  accepted: boolean;
}): boolean {
  const now = nowIso();
  const result = getDb().prepare(
    `UPDATE call_consents
       SET status = ?, decided_at = ?, updated_at = ?
     WHERE tenant_id = ? AND session_id = ? AND provider = ?
       AND status = 'pending' AND expires_at > ?`
  ).run(
    input.accepted ? "granted" : "denied",
    now,
    now,
    getTenantId(),
    input.sessionId,
    input.provider.trim().toLowerCase(),
    now
  );
  return Number(result.changes) === 1;
}

export function getCallConsent(sessionId: string, provider: string): CallConsent | null {
  const row = getDb().prepare(
    `SELECT status, provider, notice_version, decided_at, expires_at
       FROM call_consents
      WHERE tenant_id = ? AND session_id = ? AND provider = ?`
  ).get(getTenantId(), sessionId, provider.trim().toLowerCase()) as
    | Omit<CallConsent, "status"> & { status: "pending" | "granted" | "denied" }
    | undefined;
  if (!row) return null;
  const status: CallConsentStatus = Date.parse(row.expires_at) <= Date.now()
    ? "expired"
    : row.status;
  return { ...row, status };
}

export function hasCallRecordingConsent(sessionId: string, provider: string): boolean {
  return getCallConsent(sessionId, provider)?.status === "granted";
}

export function purgeExpiredCallConsents(): number {
  const result = getDb().prepare(
    "DELETE FROM call_consents WHERE tenant_id = ? AND expires_at <= ?"
  ).run(getTenantId(), nowIso());
  return Number(result.changes) || 0;
}
