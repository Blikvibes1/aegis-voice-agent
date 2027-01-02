import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import * as calendar from "../src/services/calendar.js";
import { loadBusiness } from "../src/services/business.js";
import { getMetrics } from "../src/services/metrics.js";
import { zonedLocalToUtc } from "../src/lib/hours.js";

process.env.OPENAI_API_KEY = "test-key";
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
setDefaultTenant("northline");
openMemoryDb();

// Metrics test covers booking aggregation, not payment processing.
loadBusiness().policy.deposit_required = false;

const base = new Date();
base.setUTCDate(base.getUTCDate() + 14);
while (base.getUTCDay() !== 2) base.setUTCDate(base.getUTCDate() + 1);
const y = base.getUTCFullYear();
const m = base.getUTCMonth() + 1;
const d = base.getUTCDate();
const windowStart = zonedLocalToUtc("America/Chicago", y, m, d, 7, 0).toISOString();
const windowEnd = zonedLocalToUtc("America/Chicago", y, m, d, 18, 0).toISOString();

const avail = await calendar.checkAvailability({
  service_id: "follow_up",
  location_id: "main",
  window_start: windowStart,
  window_end: windowEnd,
  tz: "America/Chicago",
});
assert.equal(avail.ok, true);
if (avail.ok && avail.slots[0]) {
  await calendar.bookAppointment({
    service_id: "follow_up",
    location_id: "main",
    start_iso: avail.slots[0],
    contact: { name: "Metrics User", phone: "+15550001111", returning: true },
  });
}

const metrics = getMetrics(30);
assert.equal(metrics.tenant_id, "northline");
assert.ok(metrics.appointments.booked >= 1);
assert.ok(metrics.appointments.upcoming >= 1);
assert.equal(typeof metrics.rates.no_show_rate === "number" || metrics.rates.no_show_rate === null, true);

closeDb();
console.log("metrics.test.ts passed");
