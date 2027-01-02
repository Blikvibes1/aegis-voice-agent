import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { openMemoryDb, closeDb, getDb } from "../src/db/client.js";
import { resetEnvCache } from "../src/config/env.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { createAppointment, findAppointmentById, setDepositInfo } from "../src/db/appointments.js";
import { stripeWebhook, verifyStripeSignature } from "../src/webhooks/stripe.js";
import { cancelAppointment } from "../src/services/calendar.js";
import { runUnpaidDepositCleanup } from "../src/jobs/deposit-cleanup.js";
import { runRetentionPurge } from "../src/services/compliance.js";

const secret = "stripe-webhook-test-secret-32-characters";
const keys = ["NODE_ENV", "TENANT_ID", "STRIPE_WEBHOOK_SECRET", "OUTBOUND_WEBHOOK_URL"];
const original = new Map(keys.map((key) => [key, process.env[key]]));
for (const key of keys) delete process.env[key];
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.STRIPE_WEBHOOK_SECRET = secret;
resetEnvCache();
setDefaultTenant("northline");
openMemoryDb();

function signedHeader(raw: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

let appointmentSequence = 0;
function createPendingDeposit(sessionId: string) {
  const hour = 10 + appointmentSequence++;
  const startIso = `2030-01-02T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const endIso = new Date(new Date(startIso).getTime() + 30 * 60_000).toISOString();
  const appointment = createAppointment({
    service_id: "test_service",
    start_iso: startIso,
    end_iso: endIso,
    contact_name: "Test Caller",
    contact_phone: "+15550001111",
  });
  setDepositInfo(appointment.id, "pending", `https://checkout.example.test/${sessionId}`, {
    session_id: sessionId,
    amount_cents: 5000,
    currency: "usd",
    required: true,
  });
  return appointment.id;
}

function eventBody(input: {
  id: string;
  type: string;
  appointmentId: string;
  sessionId: string;
  paymentStatus?: string;
  amountTotal?: number;
  currency?: string;
  tenantId?: string;
}): string {
  return JSON.stringify({
    id: input.id,
    type: input.type,
    data: {
      object: {
        id: input.sessionId,
        payment_status: input.paymentStatus ?? "paid",
        amount_total: input.amountTotal ?? 5000,
        currency: input.currency ?? "usd",
        metadata: { appointment_id: input.appointmentId, tenant_id: input.tenantId ?? "northline" },
      },
    },
  });
}

try {
  const app = new Hono();
  app.post("/webhook/stripe", stripeWebhook);

  const stale = Math.floor(Date.now() / 1000) - 600;
  const sample = "{}";
  assert.equal(verifyStripeSignature(sample, signedHeader(sample), secret), true);
  assert.equal(verifyStripeSignature(sample, signedHeader(sample, stale), secret), false,
    "stale Stripe signatures are rejected");
  assert.equal(verifyStripeSignature(sample, "t=1,v1=bad", secret), false);

  const paidId = createPendingDeposit("cs_paid_1");
  const paidBody = eventBody({
    id: "evt_paid_1",
    type: "checkout.session.completed",
    appointmentId: paidId,
    sessionId: "cs_paid_1",
  });
  const invalid = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": "invalid" },
    body: paidBody,
  });
  assert.equal(invalid.status, 401);

  const paid = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(paidBody) },
    body: paidBody,
  });
  assert.equal(paid.status, 200);
  assert.equal(findAppointmentById(paidId)?.deposit_status, "paid");
  assert.ok(findAppointmentById(paidId)?.deposit_paid_at);
  const paidCancel = await cancelAppointment({ appointment_id: paidId, reason: "caller_request" });
  assert.equal(paidCancel.ok, false, "paid deposit cannot be canceled without refund support");
  assert.equal((paidCancel as { error: string }).error, "deposit_refund_not_supported");

  const replay = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(paidBody) },
    body: paidBody,
  });
  const replayBody = await replay.json() as { duplicate?: boolean };
  assert.equal(replay.status, 200);
  assert.equal(replayBody.duplicate, true, "Stripe event replay is idempotent");

  const mismatchId = createPendingDeposit("cs_amount_mismatch");
  const mismatchBody = eventBody({
    id: "evt_amount_mismatch",
    type: "checkout.session.completed",
    appointmentId: mismatchId,
    sessionId: "cs_amount_mismatch",
    amountTotal: 4999,
  });
  const mismatch = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(mismatchBody) },
    body: mismatchBody,
  });
  assert.equal(mismatch.status, 400);
  assert.equal(findAppointmentById(mismatchId)?.deposit_status, "pending",
    "incorrect amount cannot settle a deposit");

  const wrongSession = eventBody({
    id: "evt_wrong_session",
    type: "checkout.session.completed",
    appointmentId: mismatchId,
    sessionId: "cs_attacker",
  });
  const wrongSessionResponse = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(wrongSession) },
    body: wrongSession,
  });
  assert.equal(wrongSessionResponse.status, 400);
  assert.equal(findAppointmentById(mismatchId)?.deposit_status, "pending");

  const wrongTenantBody = eventBody({
    id: "evt_wrong_tenant",
    type: "checkout.session.completed",
    appointmentId: mismatchId,
    sessionId: "cs_amount_mismatch",
    tenantId: "unconfigured-tenant",
  });
  const wrongTenant = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(wrongTenantBody) },
    body: wrongTenantBody,
  });
  assert.equal(wrongTenant.status, 503, "unconfigured payment tenant routing fails closed");

  const expiredId = createPendingDeposit("cs_expired_1");
  const expiredBody = eventBody({
    id: "evt_expired_1",
    type: "checkout.session.expired",
    appointmentId: expiredId,
    sessionId: "cs_expired_1",
    paymentStatus: "unpaid",
  });
  const expired = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(expiredBody) },
    body: expiredBody,
  });
  assert.equal(expired.status, 200);
  assert.equal(findAppointmentById(expiredId)?.deposit_status, "expired");
  const cleanup = await runUnpaidDepositCleanup();
  assert.equal(cleanup.canceled, 1, "expired unpaid booking is released by maintenance");
  assert.equal(findAppointmentById(expiredId)?.status, "canceled");

  const unpaidId = createPendingDeposit("cs_async_1");
  const unpaidBody = eventBody({
    id: "evt_checkout_unpaid",
    type: "checkout.session.completed",
    appointmentId: unpaidId,
    sessionId: "cs_async_1",
    paymentStatus: "unpaid",
  });
  const unpaid = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(unpaidBody) },
    body: unpaidBody,
  });
  assert.equal(unpaid.status, 200);
  assert.equal(findAppointmentById(unpaidId)?.deposit_status, "pending",
    "checkout completion without payment is not settlement");

  const asyncPaidBody = eventBody({
    id: "evt_async_paid",
    type: "checkout.session.async_payment_succeeded",
    appointmentId: unpaidId,
    sessionId: "cs_async_1",
  });
  const asyncPaid = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(asyncPaidBody) },
    body: asyncPaidBody,
  });
  assert.equal(asyncPaid.status, 200);
  assert.equal(findAppointmentById(unpaidId)?.deposit_status, "paid",
    "asynchronous payment success settles a previously unpaid checkout");

  const failedId = createPendingDeposit("cs_failed_1");
  const failedBody = eventBody({
    id: "evt_failed_1",
    type: "checkout.session.async_payment_failed",
    appointmentId: failedId,
    sessionId: "cs_failed_1",
    paymentStatus: "unpaid",
  });
  const failed = await app.request("http://localhost/webhook/stripe", {
    method: "POST",
    headers: { "stripe-signature": signedHeader(failedBody) },
    body: failedBody,
  });
  assert.equal(failed.status, 200);
  assert.equal(findAppointmentById(failedId)?.deposit_status, "failed");
  const failedCleanup = await runUnpaidDepositCleanup();
  assert.equal(failedCleanup.canceled, 1);
  assert.equal(findAppointmentById(failedId)?.status, "canceled");

  getDb().prepare("UPDATE payment_webhook_events SET processed_at = ?").run("2000-01-01T00:00:00.000Z");
  const retention = runRetentionPurge();
  assert.equal(retention.payment_webhook_events, 7, "processed Stripe event IDs follow audit retention");

  console.log("stripe-webhook.test.ts passed");
} finally {
  closeDb();
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}
