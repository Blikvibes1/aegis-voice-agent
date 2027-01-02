import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb, getDb } from "../src/db/client.js";
import { resetEnvCache } from "../src/config/env.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { bookAppointment, cancelAppointment } from "../src/services/calendar.js";
import { createAppointment, setDepositInfo, markConfirmed } from "../src/db/appointments.js";
import { createDepositLink } from "../src/services/payments.js";

const keys = ["NODE_ENV", "TENANT_ID", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "PUBLIC_BASE_URL"];
const original = new Map(keys.map((key) => [key, process.env[key]]));
for (const key of keys) delete process.env[key];
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.STRIPE_SECRET_KEY = "sk_test_aegis";
process.env.PUBLIC_BASE_URL = "https://aegis.example.test";
resetEnvCache();
setDefaultTenant("northline");
openMemoryDb();

const originalFetch = globalThis.fetch;
let stripeRequests = 0;
let expireRequests = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const requestUrl = String(input);
  if (requestUrl.includes("/expire")) {
    expireRequests += 1;
    assert.equal(init?.method, "POST");
    return new Response(JSON.stringify({ id: "cs_test_aegis_001", status: "expired" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  stripeRequests += 1;
  assert.equal(requestUrl, "https://api.stripe.com/v1/checkout/sessions");
  assert.equal(init?.method, "POST");
  const params = new URLSearchParams(String(init?.body || ""));
  assert.equal(params.get("mode"), "payment");
  assert.equal(params.get("metadata[tenant_id]"), "northline");
  assert.ok(params.get("metadata[appointment_id]"));
  assert.equal(params.get("payment_intent_data[metadata][tenant_id]"), "northline");
  assert.equal(params.get("success_url")?.includes("checkout=returned"), true,
    "browser return is not labeled as payment proof");
  return new Response(JSON.stringify({
    id: "cs_test_aegis_001",
    url: "https://checkout.stripe.com/c/pay/session_001",
  }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

try {
  const before = getDb().prepare("SELECT COUNT(*) AS count FROM appointments").get() as { count: number };
  const blocked = await bookAppointment({
    service_id: "follow_up",
    start_iso: "2030-01-02T16:00:00.000Z",
    location_id: "main",
    provider_id: "alex",
    contact: { name: "Test Caller", phone: "+15550001111", returning: false },
  });
  assert.equal(blocked.ok, false, "required deposit booking fails closed without webhook secret");
  assert.equal((blocked as { error: string }).error, "payment_webhook_not_configured");
  const afterBlocked = getDb().prepare("SELECT COUNT(*) AS count FROM appointments").get() as { count: number };
  assert.equal(afterBlocked.count, before.count, "no appointment is inserted when settlement cannot be verified");
  assert.equal(stripeRequests, 0);

  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_aegis";
  resetEnvCache();
  const booked = await bookAppointment({
    service_id: "follow_up",
    start_iso: "2030-01-02T16:00:00.000Z",
    location_id: "main",
    provider_id: "alex",
    contact: { name: "Test Caller", phone: "+15550001111", returning: false },
  });
  assert.equal(booked.ok, true);
  const bookedSuccess = booked as Extract<Awaited<ReturnType<typeof bookAppointment>>, { ok: true }>;
  assert.equal(bookedSuccess.deposit_status, "pending");
  assert.equal(bookedSuccess.payment_url, "https://checkout.stripe.com/c/pay/session_001");
  assert.equal(bookedSuccess.appointment.deposit_status, "pending");
  assert.equal(bookedSuccess.appointment.deposit_required, true);
  assert.equal(bookedSuccess.appointment.deposit_session_id, "cs_test_aegis_001");
  assert.equal(bookedSuccess.appointment.deposit_amount_cents, 5000);
  assert.equal(bookedSuccess.appointment.deposit_currency, "usd");
  assert.throws(() => markConfirmed(bookedSuccess.appointment.id), /deposit_not_paid/,
    "mandatory deposit appointment cannot be confirmed before settlement");
  assert.equal(stripeRequests, 1);

  const optionalAppointment = createAppointment({
    service_id: "follow_up",
    start_iso: "2030-01-02T18:00:00.000Z",
    end_iso: "2030-01-02T18:30:00.000Z",
    contact_name: "Optional Deposit Caller",
    contact_phone: "+15550002222",
  });
  setDepositInfo(optionalAppointment.id, "pending", "https://example.test/optional", { required: false });
  assert.equal(markConfirmed(optionalAppointment.id).status, "confirmed",
    "optional deposits do not block appointment confirmation");

  const existing = await createDepositLink(bookedSuccess.appointment.id);
  assert.equal(existing.ok, true);
  const existingSuccess = existing as Extract<Awaited<ReturnType<typeof createDepositLink>>, { ok: true }>;
  assert.equal(existingSuccess.mode, "existing");
  assert.equal(existingSuccess.url, bookedSuccess.payment_url);
  assert.equal(stripeRequests, 1, "a pending appointment reuses its existing Checkout session");

  const canceled = await cancelAppointment({
    appointment_id: bookedSuccess.appointment.id,
    reason: "caller_request",
  });
  assert.equal(canceled.ok, true);
  assert.equal(expireRequests, 1, "pending Checkout session is expired before appointment cancellation");
  const canceledAppointment = getDb().prepare(
    "SELECT status, deposit_status FROM appointments WHERE id = ?"
  ).get(bookedSuccess.appointment.id) as { status: string; deposit_status: string };
  assert.equal(canceledAppointment.status, "canceled");
  assert.equal(canceledAppointment.deposit_status, "expired");
  const linkAfterCancel = await createDepositLink(bookedSuccess.appointment.id);
  assert.equal(linkAfterCancel.ok, false, "canceled appointment cannot receive a payment link");

  console.log("payments.test.ts passed");
} finally {
  globalThis.fetch = originalFetch;
  closeDb();
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}
