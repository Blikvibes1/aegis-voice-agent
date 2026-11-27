import { strict as assert } from "node:assert";
import {
  parseHoursConfig,
  generateOpenSlots,
  zonedLocalToUtc,
  zonedParts,
  isWithinBusinessHours,
} from "../src/lib/hours.js";

const hours = parseHoursConfig({
  "mon-fri": "08:00-17:00",
  sat: "09:00-13:00",
  sun: "closed",
});

assert.deepEqual(hours.mon, { open: "08:00", close: "17:00" });
assert.equal(hours.sun, "closed");
assert.deepEqual(hours.sat, { open: "09:00", close: "13:00" });

// Chicago noon on a known weekday should be ~18:00 UTC in winter or 17:00 in summer
const localNoon = zonedLocalToUtc("America/Chicago", 2026, 1, 14, 12, 0); // Wed
const parts = zonedParts(localNoon, "America/Chicago");
assert.equal(parts.hour, 12);
assert.equal(parts.weekdayKey, "wed");

const windowStart = zonedLocalToUtc("America/Chicago", 2026, 1, 14, 7, 0);
const windowEnd = zonedLocalToUtc("America/Chicago", 2026, 1, 14, 18, 0);
const slots = generateOpenSlots({
  timeZone: "America/Chicago",
  hours,
  windowStart,
  windowEnd,
  durationMin: 60,
  bufferMin: 0,
  intervalMin: 60,
  maxSlots: 20,
  now: zonedLocalToUtc("America/Chicago", 2026, 1, 13, 12, 0),
  isFree: () => true,
});

assert.ok(slots.length >= 5, `expected weekday slots, got ${slots.length}`);
// First slot should be 8am Chicago
const first = zonedParts(new Date(slots[0]!), "America/Chicago");
assert.equal(first.hour, 8);

const sundayStart = zonedLocalToUtc("America/Chicago", 2026, 1, 18, 8, 0);
const sundayEnd = zonedLocalToUtc("America/Chicago", 2026, 1, 18, 18, 0);
const sunSlots = generateOpenSlots({
  timeZone: "America/Chicago",
  hours,
  windowStart: sundayStart,
  windowEnd: sundayEnd,
  durationMin: 30,
  now: zonedLocalToUtc("America/Chicago", 2026, 1, 13, 12, 0),
  isFree: () => true,
});
assert.equal(sunSlots.length, 0, "Sunday should be closed");

const openInstant = zonedLocalToUtc("America/Chicago", 2026, 1, 14, 10, 0);
assert.equal(
  isWithinBusinessHours(openInstant, "America/Chicago", hours),
  true
);

console.log("hours.test.ts passed");
