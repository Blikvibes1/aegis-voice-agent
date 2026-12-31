import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { getDb, newId, nowIso } from "../db/client.js";
import { getTenantId } from "../lib/tenant.js";
import { getEnv } from "../config/env.js";
import { sendSmsRaw } from "./messaging.js";

const OTP_TTL_MS = 5 * 60_000;
const OTP_WINDOW_MS = 15 * 60_000;
const MAX_REQUESTS_PER_PHONE = 3;
const MAX_ATTEMPTS = 5;
const VERIFIED_TTL_MS = 15 * 60_000;

type OtpResult =
  | { ok: true; expires_at: string }
  | { ok: false; error: "otp_not_configured" | "otp_rate_limited" | "otp_delivery_failed" | "invalid_phone" | "invalid_session" };

function secret(): string {
  const value = getEnv().CALLER_OTP_SECRET;
  if (!value) throw new Error("caller_otp_not_configured");
  return value;
}

function digest(purpose: string, value: string): string {
  return createHmac("sha256", secret()).update(purpose).update("\0").update(value).digest("hex");
}

function normalizePhone(phone: string): string {
  return phone.replace(/[^0-9]/g, "");
}

function safeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Starts a five-minute OTP challenge bound to the current tenant, voice
 * session, and complete international phone number. Twilio delivery is only
 * attempted when the existing SMS provider is explicitly configured.
 */
export async function requestCallerOtp(input: {
  sessionId: string;
  phone: string;
}): Promise<OtpResult> {
  const phone = normalizePhone(input.phone);
  if (phone.length < 7 || phone.length > 15) return { ok: false, error: "invalid_phone" };
  if (!input.sessionId || input.sessionId.length > 128) return { ok: false, error: "invalid_session" };

  try {
    secret();
  } catch {
    return { ok: false, error: "otp_not_configured" };
  }

  const tenant = getTenantId();
  const phoneLookup = digest("phone", `${tenant}:${phone}`);
  const db = getDb();
  const now = Date.now();
  const nowText = new Date(now).toISOString();
  const cutoff = new Date(now - OTP_WINDOW_MS).toISOString();
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = new Date(now + OTP_TTL_MS).toISOString();
  const id = newId("otp");
  const codeHash = digest("code", `${tenant}:${input.sessionId}:${phone}:${code}`);

  // The count, invalidation and insert must share one write lock. Otherwise
  // two app processes can both observe two recent sends and each create a
  // third/fourth challenge, bypassing the per-phone throttle.
  db.exec("BEGIN IMMEDIATE;");
  try {
    const requests = db.prepare(
      "SELECT COUNT(*) AS count FROM caller_verifications WHERE tenant_id = ? AND phone_lookup = ? AND created_at >= ?"
    ).get(tenant, phoneLookup, cutoff) as { count: number };
    if (Number(requests.count) >= MAX_REQUESTS_PER_PHONE) {
      db.exec("COMMIT;");
      return { ok: false, error: "otp_rate_limited" };
    }
    db.prepare(
      "UPDATE caller_verifications SET consumed_at = ? WHERE tenant_id = ? AND session_id = ? AND phone_lookup = ? AND consumed_at IS NULL"
    ).run(nowText, tenant, input.sessionId, phoneLookup);
    db.prepare(
      "INSERT INTO caller_verifications (id, tenant_id, session_id, phone_lookup, code_hash, attempts, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)"
    ).run(id, tenant, input.sessionId, phoneLookup, codeHash, expiresAt, nowText);
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = new Date(now + OTP_TTL_MS).toISOString();
  const id = newId("otp");
  const codeHash = digest("code", `${tenant}:${input.sessionId}:${phone}:${code}`);

  db.exec("BEGIN IMMEDIATE;");
  try {
    db.prepare(
      "UPDATE caller_verifications SET consumed_at = ? WHERE tenant_id = ? AND session_id = ? AND phone_lookup = ? AND consumed_at IS NULL"
    ).run(nowText, tenant, input.sessionId, phoneLookup);
    db.prepare(
      "INSERT INTO caller_verifications (id, tenant_id, session_id, phone_lookup, code_hash, attempts, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)"
    ).run(id, tenant, input.sessionId, phoneLookup, codeHash, expiresAt, nowText);
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const sent = await sendSmsRaw(
    input.phone,
    `Your AEGIS verification code is ${code}. It expires in 5 minutes. Do not share this code.`,
    { kind: "caller_verification" }
  );
  if (!sent.ok) {
    db.prepare("UPDATE caller_verifications SET consumed_at = ? WHERE id = ? AND tenant_id = ?")
      .run(nowIso(), id, tenant);
    return { ok: false, error: "otp_delivery_failed" };
  }
  return { ok: true, expires_at: expiresAt };
}

/** Consumes the challenge exactly once after a constant-time digest comparison. */
export function verifyCallerOtp(input: {
  sessionId: string;
  phone: string;
  code: string;
}): boolean {
  const phone = normalizePhone(input.phone);
  if (phone.length < 7 || phone.length > 15 || !input.sessionId || !/^\d{6}$/.test(input.code)) return false;

  try {
    const tenant = getTenantId();
    const phoneLookup = digest("phone", `${tenant}:${phone}`);
    const db = getDb();
    db.exec("BEGIN IMMEDIATE;");
    try {
      const row = db.prepare(
        "SELECT id, code_hash, attempts, expires_at FROM caller_verifications WHERE tenant_id = ? AND session_id = ? AND phone_lookup = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1"
      ).get(tenant, input.sessionId, phoneLookup) as
        | { id: string; code_hash: string; attempts: number; expires_at: string }
        | undefined;
      if (!row || row.attempts >= MAX_ATTEMPTS || row.expires_at <= nowIso()) {
        db.exec("COMMIT;");
        return false;
      }

      const expected = digest("code", `${tenant}:${input.sessionId}:${phone}:${input.code}`);
      const matches = safeEqualHex(row.code_hash, expected);
      if (!matches) {
        db.prepare("UPDATE caller_verifications SET attempts = attempts + 1 WHERE id = ? AND attempts < ?")
          .run(row.id, MAX_ATTEMPTS);
        db.exec("COMMIT;");
        return false;
      }

      const verifiedAt = nowIso();
      const verifiedUntil = new Date(Date.now() + VERIFIED_TTL_MS).toISOString();
      const consumed = db.prepare(
        "UPDATE caller_verifications SET consumed_at = ?, attempts = attempts + 1, verified_at = ?, verified_expires_at = ? WHERE id = ? AND consumed_at IS NULL AND attempts < ?"
      ).run(verifiedAt, verifiedAt, verifiedUntil, row.id, MAX_ATTEMPTS);
      db.exec("COMMIT;");
      return Number(consumed.changes) === 1;
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  } catch {
    return false;
  }
}


/** Returns true only while this exact tenant/session/phone has a live OTP verification. */
export function isCallerVerified(sessionId: string, phoneInput: string): boolean {
  const phone = normalizePhone(phoneInput);
  if (!sessionId || sessionId.length > 128 || phone.length < 7 || phone.length > 15) return false;
  try {
    const tenant = getTenantId();
    const phoneLookup = digest("phone", `${tenant}:${phone}`);
    const row = getDb().prepare(
      "SELECT 1 AS verified FROM caller_verifications WHERE tenant_id = ? AND session_id = ? AND phone_lookup = ? AND verified_at IS NOT NULL AND verified_expires_at > ? ORDER BY verified_at DESC LIMIT 1"
    ).get(tenant, sessionId, phoneLookup, nowIso()) as { verified: number } | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}
