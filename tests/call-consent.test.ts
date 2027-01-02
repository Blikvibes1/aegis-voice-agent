import { strict as assert } from "node:assert";
import { Hono } from "hono";
import { openMemoryDb, closeDb, getDb } from "../src/db/client.js";
import { resetEnvCache } from "../src/config/env.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import {
  beginCallConsent,
  decideCallConsent,
  getCallConsent,
  hasCallRecordingConsent,
  purgeExpiredCallConsents,
} from "../src/services/call-consent.js";
import { twilioVoiceInbound, twilioGather } from "../src/webhooks/twilio-voice.js";

const keys = ["NODE_ENV", "TENANT_ID", "PUBLIC_BASE_URL", "TWILIO_AUTH_TOKEN"];
const original = new Map(keys.map((key) => [key, process.env[key]]));
for (const key of keys) delete process.env[key];
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.PUBLIC_BASE_URL = "http://localhost:3000";
resetEnvCache();
setDefaultTenant("northline");
openMemoryDb();

try {
  const pending = beginCallConsent({ sessionId: "service-call-1", provider: "twilio" });
  assert.equal(pending.status, "pending");
  assert.equal(decideCallConsent({ sessionId: "service-call-1", provider: "twilio", accepted: true }), true);
  assert.equal(hasCallRecordingConsent("service-call-1", "twilio"), true);
  assert.equal(decideCallConsent({ sessionId: "service-call-1", provider: "twilio", accepted: false }), false,
    "a granted decision cannot be reversed or replayed");
  assert.equal(getCallConsent("service-call-1", "vapi"), null, "consent is provider scoped");

  setDefaultTenant("other-tenant");
  assert.equal(getCallConsent("service-call-1", "twilio"), null, "consent is tenant scoped");
  setDefaultTenant("northline");

  const denied = beginCallConsent({ sessionId: "service-call-2", provider: "twilio" });
  assert.equal(denied.status, "pending");
  assert.equal(decideCallConsent({ sessionId: "service-call-2", provider: "twilio", accepted: false }), true);
  assert.equal(getCallConsent("service-call-2", "twilio")?.status, "denied");
  assert.equal(decideCallConsent({ sessionId: "service-call-2", provider: "twilio", accepted: true }), false,
    "declined consent cannot later be changed to granted");

  beginCallConsent({ sessionId: "service-call-expired", provider: "twilio" });
  getDb().prepare("UPDATE call_consents SET expires_at = ? WHERE session_id = ?")
    .run("2000-01-01T00:00:00.000Z", "service-call-expired");
  assert.equal(getCallConsent("service-call-expired", "twilio")?.status, "expired");
  assert.equal(decideCallConsent({ sessionId: "service-call-expired", provider: "twilio", accepted: true }), false);
  assert.equal(purgeExpiredCallConsents(), 1);

  const app = new Hono();
  app.post("/voice", twilioVoiceInbound);
  app.post("/gather", twilioGather);

  const voice = await app.request("http://localhost/voice", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "CallSid=CA_CONSENT_OK&From=%2B15550001111",
  });
  const voiceXml = await voice.text();
  assert.equal(voice.status, 200);
  assert.ok(voiceXml.includes('input="dtmf"'), "Twilio asks for keypad consent before speech processing");
  assert.ok(voiceXml.includes("Press 1 to agree and continue"));
  assert.ok(voiceXml.includes("Press 2 to decline"));

  const prematureSpeech = await app.request("http://localhost/gather", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "CallSid=CA_CONSENT_OK&From=%2B15550001111&SpeechResult=Please%20book%20me",
  });
  const prematureXml = await prematureSpeech.text();
  assert.ok(prematureXml.includes('input="dtmf"'), "speech is not sent to the agent before consent");

  const accepted = await app.request("http://localhost/gather", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "CallSid=CA_CONSENT_OK&From=%2B15550001111&Digits=1",
  });
  const acceptedXml = await accepted.text();
  assert.ok(acceptedXml.includes('input="speech"'), "speech interaction begins only after acceptance");
  assert.equal(getCallConsent("CA_CONSENT_OK", "twilio")?.status, "granted");

  const deniedVoice = await app.request("http://localhost/voice", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "CallSid=CA_CONSENT_NO&From=%2B15550002222",
  });
  assert.ok((await deniedVoice.text()).includes('input="dtmf"'));
  const deniedReply = await app.request("http://localhost/gather", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "CallSid=CA_CONSENT_NO&From=%2B15550002222&Digits=2",
  });
  assert.ok((await deniedReply.text()).includes("<Hangup/>"));
  assert.equal(getCallConsent("CA_CONSENT_NO", "twilio")?.status, "denied");

  const deniedFollowUp = await app.request("http://localhost/gather", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "CallSid=CA_CONSENT_NO&From=%2B15550002222&SpeechResult=Book%20an%20appointment",
  });
  assert.ok((await deniedFollowUp.text()).includes("<Hangup/>"), "a declined call cannot proceed");

  console.log("call-consent.test.ts passed");
} finally {
  closeDb();
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}
