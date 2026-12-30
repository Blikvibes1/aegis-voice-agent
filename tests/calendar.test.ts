import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import * as calendar from "../src/services/calendar.js";
import { loadBusiness } from "../src/services/business.js";
import { findAppointmentById, findLatestBookedByPhone, setDepositInfo } from "../src/db/appointments.js";
import { zonedLocalToUtc, zonedParts } from "../src/lib/hours.js";

process.env.OPENAI_API_KEY = "test-key";
process.env.NODE_ENV = "test";
process.env.BUSINESS_CONFIG_PATH = "./config/business.yaml";
process.env.TENANT_ID = "northline";
process.env.DATA_ENCRYPTION_KEYS = JSON.stringify({ test: Buffer.alloc(32, 1).toString("base64") });
process.env.DATA_ENCRYPTION_ACTIVE_KEY_ID = "test";
process.env.DATA_LOOKUP_KEY = Buffer.alloc(32, 2).toString("base64");

setDefaultTenant("northline");
const testDb = openMemoryDb();

function nextWeekdayChicago(): { start: string; end: string } {
  const base = new Date();
  base.setUTCDate(base.getUTCDate() + 10);
  while (base.getUTCDay() !== 3) base.setUTCDate(base.getUTCDate() + 1);
  const y = base.getUTCFullYear();
  const m = base.getUTCMonth() + 1;
  const d = base.getUTCDate();
  const start = zonedLocalToUtc("America/Chicago", y, m, d, 7, 0);
  const end = zonedLocalToUtc("America/Chicago", y, m, d, 18, 0);
  if (start.getTime() < Date.now()) {
    const s2 = zonedLocalToUtc("America/Chicago", y, m, d + 7, 7, 0);
    const e2 = zonedLocalToUtc("America/Chicago", y, m, d + 7, 18, 0);
    return { start: s2.toISOString(), end: e2.toISOString() };
  }
  return { start: start.toISOString(), end: end.toISOString() };
}

const { start: windowStart, end: windowEnd } = nextWeekdayChicago();

const avail = await calendar.checkAvailability({
  service_id: "new_patient",
  location_id: "main",
  window_start: windowStart,
  window_end: windowEnd,
  tz: "America/Chicago",
});
assert.equal(avail.ok, true);

const mainAvail = await calendar.checkAvailability({
  service_id: "new_patient",
  location_id: "main",
  window_start: windowStart,
  window_end: windowEnd,
  tz: "UTC",
});
const westAvail = await calendar.checkAvailability({
  service_id: "new_patient",
  location_id: "west",
  window_start: windowStart,
  window_end: windowEnd,
  tz: "UTC",
});
assert.equal(mainAvail.ok, true);
assert.equal(westAvail.ok, true);
if (mainAvail.ok && westAvail.ok) {
  assert.equal(zonedParts(new Date(mainAvail.slots[0]!), "America/Chicago").hour, 8);
  assert.equal(zonedParts(new Date(westAvail.slots[0]!), "America/Chicago").hour, 9);
}
const invalidProvider = await calendar.checkAvailability({
  service_id: "new_patient",
  location_id: "main",
  provider_id: "jordan",
  window_start: windowStart,
  window_end: windowEnd,
  tz: "America/Chicago",
});
assert.equal(invalidProvider.ok, false);
if (!invalidProvider.ok) assert.equal(invalidProvider.error, "provider_unavailable");

if (avail.ok) {
  assert.ok(avail.slots.length > 0, "expected timezone-aware slots");
  assert.equal(avail.timezone, "America/Chicago");

  const slot = avail.slots[0]!;
  const business = loadBusiness();
  assert.equal(business.policy.deposit_required, true);
  const depositBlocked = await calendar.bookAppointment({
    service_id: "new_patient",
    start_iso: slot,
    location_id: "main",
    provider_id: "alex",
    contact: {
      name: "Deposit Guard Test",
      phone: "+15550000001",
      returning: false,
    },
  });
  assert.equal(depositBlocked.ok, false);
  if (!depositBlocked.ok) {
    assert.equal(depositBlocked.error, "deposit_verification_not_supported");
  }
  // This suite tests calendar mechanics independently after confirming that
  // production config fails closed when deposit settlement cannot be verified.
  business.policy.deposit_required = false;

  const booked = await calendar.bookAppointment({
    service_id: "new_patient",
    start_iso: slot,
    location_id: "main",
    provider_id: "alex",
    contact: {
      name: "Test User",
      phone: "+15551234567",
      email: "test@example.com",
      returning: false,
    },
  });
  assert.equal(booked.ok, true);
  if (booked.ok) {
    const again = await calendar.bookAppointment({
      service_id: "new_patient",
      start_iso: slot,
      location_id: "main",
      provider_id: "alex",
      contact: {
        name: "Other",
        phone: "+15559876543",
        returning: false,
      },
    });
    assert.equal(again.ok, false, "double book should fail");

    const found = calendar.lookupAppointment({ phone: "+15551234567" });
    assert.equal(found.appointments.length, 1);
    // The latest-booked helper must use the same tenant-scoped blind index
    // as inserts and ordinary lookups when field encryption is enabled.
    assert.equal(findLatestBookedByPhone("+15551234567")?.id, booked.appointment.id);
    const rawAppointment = testDb.prepare("SELECT contact_name, contact_phone, contact_email, contact_phone_lookup FROM appointments WHERE id = ?").get(booked.appointment.id) as { contact_name: string; contact_phone: string; contact_email: string; contact_phone_lookup: string };
    assert.ok(rawAppointment.contact_name.startsWith("enc:v1:"));
    assert.ok(rawAppointment.contact_phone.startsWith("enc:v1:"));
    assert.ok(rawAppointment.contact_email.startsWith("enc:v1:"));
    assert.match(rawAppointment.contact_phone_lookup, /^[a-f0-9]{64}$/);
    assert.equal("contact_phone_lookup" in booked.appointment, false);
    setDepositInfo(booked.appointment.id, "pending", "https://payments.example.test/secret-token");
    const rawDeposit = testDb.prepare("SELECT deposit_url FROM appointments WHERE id = ?").get(booked.appointment.id) as { deposit_url: string };
    assert.ok(rawDeposit.deposit_url.startsWith("enc:v1:"));
    assert.equal(findAppointmentById(booked.appointment.id)?.deposit_url, "https://payments.example.test/secret-token");

    const canceled = await calendar.cancelAppointment({
      appointment_id: booked.appointment.id,
    });
    assert.equal(canceled.ok, true);

    if (westAvail.ok) {
      const located = await calendar.bookAppointment({
        service_id: "new_patient",
        start_iso: westAvail.slots[0]!,
        location_id: "west",
        provider_id: "alex",
        contact: {
          name: "West Location Test",
          phone: "+15550001111",
          returning: false,
        },
      });
      assert.equal(located.ok, true);
      if (located.ok) {
        assert.equal(located.appointment.location_id, "west");
        assert.equal(located.appointment.provider_id, "alex");
      }
    }
  }
}

const unknown = await calendar.checkAvailability({
  service_id: "does_not_exist",
  window_start: windowStart,
  window_end: windowEnd,
  tz: "UTC",
});
assert.equal(unknown.ok, false);

closeDb();
console.log("calendar.test.ts passed");
