import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { joinWaitlist, listWaitlist, leaveWaitlist } from "../src/services/waitlist.js";
import { upsertFaq, searchFaq } from "../src/db/faq.js";
import { saveIntake } from "../src/db/intake.js";
import { createTicket, listTickets } from "../src/db/tickets.js";

process.env.OPENAI_API_KEY = "test-key";
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.DATA_ENCRYPTION_KEYS = JSON.stringify({ test: Buffer.alloc(32, 1).toString("base64") });
process.env.DATA_ENCRYPTION_ACTIVE_KEY_ID = "test";
process.env.DATA_LOOKUP_KEY = Buffer.alloc(32, 2).toString("base64");
setDefaultTenant("northline");
const testDb = openMemoryDb();

const wl = joinWaitlist({
  contact_name: "Wait User",
  contact_phone: "+15550009999",
  service_id: "new_patient",
});
assert.equal(wl.ok, true);
assert.ok(wl.entry.id.startsWith("wl_"));
const rawWaitlist = testDb.prepare("SELECT contact_name, contact_phone, contact_phone_lookup FROM waitlist WHERE id = ?").get(wl.entry.id) as { contact_name: string; contact_phone: string; contact_phone_lookup: string };
assert.ok(rawWaitlist.contact_name.startsWith("enc:v1:"));
assert.ok(rawWaitlist.contact_phone.startsWith("enc:v1:"));
assert.match(rawWaitlist.contact_phone_lookup, /^[a-f0-9]{64}$/);
assert.equal("contact_phone_lookup" in wl.entry, false);

const listed = listWaitlist("new_patient");
assert.equal(listed.entries.length, 1);

const left = leaveWaitlist(wl.entry.id);
assert.equal(left.ok, true);

upsertFaq({
  question: "Do you take walk-ins?",
  answer: "Limited same-day openings; call early.",
  tags: ["walkin"],
  language: "en",
});
const hits = searchFaq("walk in same day");
assert.ok(hits.length >= 1);

const intake = saveIntake({
  payer_name: "Acme Health",
  member_id: "M123",
  reason_for_visit: "checkup",
  consent_recorded: true,
});
assert.ok(intake.id.startsWith("int_"));
assert.equal(intake.payer_name, "Acme Health");
assert.equal(intake.member_id, "M123");
const rawIntake = testDb.prepare("SELECT payer_name, member_id, group_number, reason_for_visit, allergies, medications, raw_fields FROM intake_records WHERE id = ?").get(intake.id) as Record<string, string | null>;
for (const value of Object.values(rawIntake)) if (value !== null) assert.ok(value.startsWith("enc:v1:"));

const ticket = createTicket({
  subject: "After hours callback",
  body: "Please call back about labs",
  contact_phone: "+15550009999",
  source: "voicemail",
});
assert.equal(listTickets({ status: "open" }).length, 1);
assert.ok(ticket.id.startsWith("tkt_"));
assert.equal(ticket.subject, "After hours callback");
const rawTicket = testDb.prepare("SELECT contact_phone, contact_name, subject, body FROM tickets WHERE id = ?").get(ticket.id) as { contact_phone: string | null; contact_name: string | null; subject: string; body: string };
assert.ok(rawTicket.contact_phone?.startsWith("enc:v1:"));
assert.ok(rawTicket.contact_name === null || rawTicket.contact_name.startsWith("enc:v1:"));
assert.ok(rawTicket.subject.startsWith("enc:v1:"));
assert.ok(rawTicket.body.startsWith("enc:v1:"));

closeDb();
console.log("waitlist-faq.test.ts passed");
