import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { createAppointment, findLatestBookedByPhone } from "../src/db/appointments.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { resetEnvCache } from "../src/config/env.js";
import { verifyTwilioSignature } from "../src/webhooks/twilio-voice.js";
import { resolveTenantContext } from "../src/middleware/tenant.js";
import { handleTool } from "../src/tools/handler.js";
import { adminRoutes } from "../src/admin/routes.js";
import {
  addToWaitlist,
  findOfferedWaitlistByPhone,
  markWaitlistOffered,
  markWaitlistBooked,
  resetWaitlistOffer,
  cancelWaitlist,
} from "../src/db/waitlist.js";

process.env.OPENAI_API_KEY = "test-key";
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.TWILIO_AUTH_TOKEN = "twilio-test-token";
resetEnvCache();

const url = "https://aegis.example/webhook/twilio/voice";
const params = { CallSid: "CA123", From: "+15551234567" };
const signed = url + Object.keys(params).sort().map((key) => key + params[key as keyof typeof params]).join("");
const signature = createHmac("sha1", "twilio-test-token")
  .update(signed, "utf8")
  .digest("base64");
assert.equal(verifyTwilioSignature(url, params, signature), true);
assert.equal(verifyTwilioSignature(url, params, "invalid"), false);

assert.deepEqual(
  resolveTenantContext(undefined, ["northline"], "northline"),
  { ok: true, tenantId: "northline" },
  "single-tenant deployments resolve to their configured tenant"
);
assert.deepEqual(
  resolveTenantContext(undefined, ["northline", "southridge"], "northline"),
  { ok: false, error: "tenant_context_required" },
  "multi-tenant requests without an authenticated tenant fail closed"
);
assert.deepEqual(
  resolveTenantContext("southridge", ["northline", "southridge"], "northline"),
  { ok: true, tenantId: "southridge" },
  "authenticated API-key tenant binding selects its own tenant"
);
assert.deepEqual(
  resolveTenantContext("unknown", ["northline", "southridge"], "northline"),
  { ok: false, error: "unknown_tenant" },
  "unknown tenant bindings are rejected"
);

const admin = adminRoutes();
const enqueueResponse = await admin.request("/outbound/campaigns/camp_test/enqueue", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ contact_phone: "+15551234567" }),
});
assert.equal(enqueueResponse.status, 501);
assert.equal(
  (await enqueueResponse.json() as { error: string }).error,
  "outbound_campaign_dispatch_not_supported"
);

const intakeBlocked = await handleTool("capture_intake", { reason_for_visit: "Sensitive health details" }, { trusted: true });
assert.deepEqual(intakeBlocked, { ok: false, error: "phi_storage_not_supported" }, "sensitive intake is never persisted without field-level encryption, even when PHI mode is off");

const invalidPhone = await handleTool("lookup_appointment", { phone: "not-a-phone" });
assert.equal((invalidPhone as { error: string }).error, "invalid_arguments");

const unverifiedLookup = await handleTool("lookup_appointment", { phone: "+15551234567" });
assert.equal((unverifiedLookup as { error: string }).error, "caller_identity_unverified");
const callerIdOnlyLookup = await handleTool(
  "lookup_appointment",
  { phone: "+15551234567" },
  { callerPhone: "+15551234567" }
);
assert.equal(
  (callerIdOnlyLookup as { error: string }).error,
  "caller_identity_unverified",
  "provider-authenticated caller ID alone must not authorize access to existing appointment records"
);

const unverifiedBooking = await handleTool("book_appointment", {
  service_id: "new_patient",
  start_iso: new Date(Date.now() + 86_400_000).toISOString(),
  contact: { name: "Test Caller", phone: "+15551234567", returning: false },
});
assert.equal((unverifiedBooking as { error: string }).error, "caller_identity_unverified");

setDefaultTenant("northline");
openMemoryDb();
const entry = addToWaitlist({
  contact_name: "Waitlist Test",
  contact_phone: "+15551234567",
  service_id: "new_patient",
});
assert.equal(markWaitlistOffered(entry.id), true);
assert.equal(markWaitlistOffered(entry.id), false, "one slot must not be offered twice");
assert.equal(findOfferedWaitlistByPhone("+15551234567")?.id, entry.id);
assert.equal(markWaitlistBooked(entry.id), true);
assert.equal(markWaitlistBooked(entry.id), false, "an offer can only be claimed once");
assert.equal(findOfferedWaitlistByPhone("+15551234567"), null);
assert.equal(
  (await import("../src/db/waitlist.js")).cancelWaitlist(entry.id),
  null,
  "a booked waitlist entry cannot be canceled as though it were still waiting"
);

const countryCollision = addToWaitlist({
  contact_name: "Country Collision",
  contact_phone: "+15559876543",
  service_id: "new_patient",
});
assert.equal(markWaitlistOffered(countryCollision.id), true);
assert.equal(
  findOfferedWaitlistByPhone("+4415559876543"),
  null,
  "waitlist claim lookup must not match a different country code with the same trailing digits"
);

const appointmentCollisionStart = new Date(Date.now() + 2 * 86_400_000);
const collisionAppointment = createAppointment({
  service_id: "new_patient",
  start_iso: appointmentCollisionStart.toISOString(),
  end_iso: new Date(appointmentCollisionStart.getTime() + 30 * 60_000).toISOString(),
  contact_name: "Country Collision",
  contact_phone: "+15559876543",
});
assert.deepEqual(
  await handleTool(
    "cancel_appointment",
    { appointment_id: collisionAppointment.id },
    { callerPhone: "+15559876543" }
  ),
  { ok: false, error: "not_found" },
  "caller ID alone must not authorize cancellation of an existing appointment"
);
assert.deepEqual(
  await handleTool(
    "cancel_appointment",
    { appointment_id: collisionAppointment.id },
    { callerPhone: "+15559876543", callerVerified: true }
  ).then((result) => ({ ok: (result as { ok: boolean }).ok })),
  { ok: true },
  "a separately verified caller can access their matching appointment"
);
assert.equal(
  findLatestBookedByPhone("+4415559876543"),
  null,
  "SMS appointment lookup must not match a different country code with the same trailing digits"
);

const retry = addToWaitlist({
  contact_name: "Waitlist Retry",
  contact_phone: "+15557654321",
  service_id: "new_patient",
});
assert.equal(markWaitlistOffered(retry.id), true);
resetWaitlistOffer(retry.id);
assert.equal(markWaitlistOffered(retry.id), true, "failed delivery can return to the active queue");
assert.equal(cancelWaitlist(retry.id)?.status, "canceled", "an offered entry can be canceled");
assert.equal(cancelWaitlist(retry.id), null, "a canceled entry cannot be canceled twice");

const active = addToWaitlist({
  contact_name: "Active Waitlist",
  contact_phone: "+15559876543",
  service_id: "new_patient",
});
assert.deepEqual(
  await handleTool("leave_waitlist", { waitlist_id: active.id }, { callerPhone: "+15559876543" }),
  { ok: false, error: "caller_identity_unverified" },
  "caller ID alone must not authorize waitlist record access"
);
assert.deepEqual(
  await handleTool("leave_waitlist", { waitlist_id: active.id }, { callerPhone: "+4415559876543", callerVerified: true }),
  { ok: false, error: "not_found" },
  "a verified caller with matching trailing digits but a different country code cannot cancel another caller’s waitlist entry"
);
assert.deepEqual(
  await handleTool("list_waitlist", {}, { callerPhone: "+15559876543" }),
  { ok: false, error: "forbidden" },
  "untrusted callers cannot enumerate the waitlist"
);
assert.deepEqual(
  await handleTool("create_ticket", { subject: "Callback", body: "Please call back" }),
  { ok: false, error: "caller_identity_unverified" },
  "unverified callers cannot create tickets"
);
assert.equal(cancelWaitlist(active.id)?.status, "canceled", "an active entry can be canceled");

const ticketResult = await handleTool(
  "create_ticket",
  { contact_phone: "+4415559876543", subject: "Callback", body: "Please call me" },
  { callerPhone: "+15559876543" }
);
assert.equal((ticketResult as { ticket: { contact_phone: string } }).ticket.contact_phone, "+15559876543", "ticket phone is bound to the provider-supplied caller number, not an LLM-invented number");

closeDb();
console.log("security.test.ts passed");
