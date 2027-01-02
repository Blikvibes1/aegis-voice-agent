import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb, getDb } from "../src/db/client.js";
import { listAudit } from "../src/db/audit.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { resetEnvCache } from "../src/config/env.js";
import { isCallerVerified, purgeExpiredCallerVerifications, requestCallerOtp, verifyCallerOtp } from "../src/services/caller-verification.js";

process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.CALLER_OTP_SECRET = "caller-otp-test-secret-with-at-least-32-bytes";
process.env.TWILIO_ACCOUNT_SID = "AC123";
process.env.TWILIO_AUTH_TOKEN = "twilio-test-token";
process.env.TWILIO_FROM_NUMBER = "+15550000000";
resetEnvCache();
setDefaultTenant("northline");
openMemoryDb();

const originalFetch = globalThis.fetch;
let lastBody = "";
globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  lastBody = String(init?.body || "");
  return new Response(JSON.stringify({ sid: "SM_TEST" }), { status: 201 });
}) as typeof fetch;

try {
  const first = await requestCallerOtp({ sessionId: "call-A", phone: "+15551234567" });
  assert.equal(first.ok, true, "configured SMS should deliver an OTP challenge");
  const smsAudit = listAudit({ action: "messaging.sms_sent" })[0]?.detail as string;
  assert.equal(smsAudit.includes("15551234567"), false, "OTP destination phone is not written to audit details");
  assert.equal(smsAudit.includes("recipient_redacted"), true, "OTP delivery audit retains only a redaction marker");
  const message = new URLSearchParams(lastBody).get("Body") || "";
  const code = message.match(/code is (\d{6})/)?.[1];
  assert.ok(code, "SMS contains a six-digit one-time code");

  const stored = getDb().prepare(
    "SELECT code_hash, session_id, phone_lookup FROM caller_verifications WHERE session_id = ?"
  ).get("call-A") as { code_hash: string; session_id: string; phone_lookup: string };
  assert.equal(stored.session_id, "call-A");
  assert.equal(stored.code_hash.includes(code!), false, "raw OTP is never stored");
  assert.equal(stored.phone_lookup.includes("15551234567"), false, "raw phone is never stored");

  assert.equal(verifyCallerOtp({ sessionId: "call-B", phone: "+15551234567", code: code! }), false,
    "OTP cannot be replayed across voice sessions");
  assert.equal(verifyCallerOtp({ sessionId: "call-A", phone: "+4415551234567", code: code! }), false,
    "OTP cannot be replayed against a different international phone number");
  const wrongCode = code === "000000" ? "000001" : "000000";
  assert.equal(verifyCallerOtp({ sessionId: "call-A", phone: "+15551234567", code: wrongCode }), false,
    "incorrect OTP is rejected");
  assert.equal(isCallerVerified("call-A", "+15551234567"), false, "a challenge is not verification until the code is correct");
  assert.equal(verifyCallerOtp({ sessionId: "call-A", phone: "+15551234567", code: code! }), true,
    "correct OTP verifies the matching session and phone");
  assert.equal(isCallerVerified("call-A", "+15551234567"), true, "successful OTP creates a live session-bound verification");
  assert.equal(isCallerVerified("call-B", "+15551234567"), false, "verification cannot cross voice sessions");
  assert.equal(isCallerVerified("call-A", "+4415551234567"), false, "verification cannot cross international phone numbers");
  setDefaultTenant("southridge");
  assert.equal(isCallerVerified("call-A", "+15551234567"), false, "verification cannot cross tenant boundaries");
  setDefaultTenant("northline");
  assert.equal(verifyCallerOtp({ sessionId: "call-A", phone: "+15551234567", code: code! }), false,
    "successful OTP is single-use");

  for (let i = 0; i < 3; i++) {
    assert.equal((await requestCallerOtp({ sessionId: `rate-${i}`, phone: "+15557654321" })).ok, true);
  }
  assert.deepEqual(
    await requestCallerOtp({ sessionId: "rate-4", phone: "+15557654321" }),
    { ok: false, error: "otp_rate_limited" },
    "a phone number is limited to three OTP sends per fifteen-minute window"
  );

  const locked = await requestCallerOtp({ sessionId: "attempt-lock", phone: "+15559876543" });
  assert.equal(locked.ok, true);
  const lockedCode = (new URLSearchParams(lastBody).get("Body") || "").match(/code is (\d{6})/)?.[1];
  assert.ok(lockedCode);
  for (let i = 0; i < 5; i++) {
    assert.equal(verifyCallerOtp({ sessionId: "attempt-lock", phone: "+15559876543", code: lockedCode === "999999" ? "999998" : "999999" }), false);
  }
  assert.equal(verifyCallerOtp({ sessionId: "attempt-lock", phone: "+15559876543", code: lockedCode! }), false,
    "five failed attempts permanently lock the challenge");

  const old = "2000-01-01T00:00:00.000Z";
  getDb().prepare("UPDATE caller_verifications SET created_at = ?, verified_expires_at = CASE WHEN verified_at IS NULL THEN NULL ELSE ? END").run(old, old);
  assert.ok(purgeExpiredCallerVerifications() >= 5, "expired challenges are purged after their throttle and verification windows");
  assert.equal(isCallerVerified("call-A", "+15551234567"), false, "purged verification cannot authorize later calls");

  console.log("caller-verification.test.ts passed");
} finally {
  globalThis.fetch = originalFetch;
  closeDb();
}
