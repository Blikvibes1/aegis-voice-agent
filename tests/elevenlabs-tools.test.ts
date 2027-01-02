import { strict as assert } from "node:assert";
import { Hono } from "hono";
import { resetEnvCache } from "../src/config/env.js";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { elevenLabsToolProxy } from "../src/webhooks/elevenlabs-tools.js";

const keys = ["NODE_ENV", "ELEVENLABS_TOOLS_API_KEY", "TENANT_ID", "CALLER_OTP_SECRET", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"];
const originalEnv = new Map(keys.map((key) => [key, process.env[key]]));
const secret = "test-elevenlabs-tools-secret-0123456789";
for (const key of keys) delete process.env[key];
process.env.NODE_ENV = "test";
process.env.ELEVENLABS_TOOLS_API_KEY = secret;
process.env.TENANT_ID = "northline";
process.env.CALLER_OTP_SECRET = "elevenlabs-otp-test-secret-at-least-32-characters";
process.env.TWILIO_ACCOUNT_SID = "AC123";
process.env.TWILIO_AUTH_TOKEN = "twilio-test-token";
process.env.TWILIO_FROM_NUMBER = "+15550000000";
resetEnvCache();
setDefaultTenant("northline");
openMemoryDb();

const originalFetch = globalThis.fetch;
let smsBody = "";
globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  smsBody = String(init?.body || "");
  return new Response(JSON.stringify({ sid: "SM_TEST" }), { status: 201 });
}) as typeof fetch;

try {
  const app = new Hono();
  app.post("/tools/:name", elevenLabsToolProxy);
  const body = { service_id: "consult", start_iso: "2026-12-31T10:00:00Z", contact: { name: "Test Caller", returning: false } };

  const denied = await app.request("/tools/book_appointment", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(denied.status, 401);

  const blocked = await app.request("/tools/lookup_appointment", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify({ phone: "+15555550123" }),
  });
  assert.equal(blocked.status, 200);
  assert.deepEqual(await blocked.json(), { ok: false, error: "caller_identity_unverified" });

  const unverified = await app.request("/tools/book_appointment", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify(body),
  });
  assert.equal(unverified.status, 200);
  assert.deepEqual(await unverified.json(), { ok: false, error: "phi_storage_not_supported" });

  const caller = "+15555550123";
  const conversation = "conv-otp-test-001";
  const authHeaders = { "Content-Type": "application/json", Authorization: "Bearer " + secret };
  const requestOtp = await app.request("/tools/request_caller_verification", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ caller_phone: caller, conversation_id: conversation }),
  });
  assert.equal(requestOtp.status, 200);
  assert.equal((await requestOtp.json() as { ok: boolean }).ok, true, "OTP request is bound to ElevenLabs conversation and caller variables");
  const sms = new URLSearchParams(smsBody).get("Body") || "";
  const code = sms.match(/code is (\d{6})/)?.[1];
  assert.ok(code, "mocked SMS contains the OTP for the integration test");

  const deniedLookup = await app.request("/tools/lookup_appointment", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ caller_phone: caller, conversation_id: "other-conversation", phone: caller }),
  });
  assert.deepEqual(await deniedLookup.json(), { ok: false, error: "caller_identity_unverified" });

  const verify = await app.request("/tools/verify_caller_verification", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ caller_phone: caller, conversation_id: conversation, code }),
  });
  assert.deepEqual(await verify.json(), { ok: true });

  const allowedLookup = await app.request("/tools/lookup_appointment", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ caller_phone: caller, conversation_id: conversation, phone: "+44155550123" }),
  });
  const lookup = await allowedLookup.json() as { ok: boolean; appointments?: unknown[] };
  assert.equal(lookup.ok, true, "successful OTP unlocks only the matching caller and conversation");
  assert.deepEqual(lookup.appointments, [], "caller-supplied phone is overridden by the verified platform caller number");

  const crossSessionLookup = await app.request("/tools/lookup_appointment", {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ caller_phone: caller, conversation_id: "other-conversation", phone: caller }),
  });
  assert.deepEqual(await crossSessionLookup.json(), { ok: false, error: "caller_identity_unverified" });
} finally {
  globalThis.fetch = originalFetch;
  closeDb();
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}

console.log("elevenlabs-tools.test.ts passed");
