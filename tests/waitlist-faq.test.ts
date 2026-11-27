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
setDefaultTenant("northline");
openMemoryDb();

const wl = joinWaitlist({
  contact_name: "Wait User",
  contact_phone: "+15550009999",
  service_id: "new_patient",
});
assert.equal(wl.ok, true);
assert.ok(wl.entry.id.startsWith("wl_"));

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

const ticket = createTicket({
  subject: "After hours callback",
  body: "Please call back about labs",
  contact_phone: "+15550009999",
  source: "voicemail",
});
assert.equal(listTickets({ status: "open" }).length, 1);
assert.ok(ticket.id.startsWith("tkt_"));

closeDb();
console.log("waitlist-faq.test.ts passed");
