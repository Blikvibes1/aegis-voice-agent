import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { getDb } from "../src/db/client.js";
import { randomBytes } from "node:crypto";
import * as crm from "../src/services/crm.js";

process.env.OPENAI_API_KEY = "test-key";
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.DATA_ENCRYPTION_ACTIVE_KEY_ID = "test-k1";
process.env.DATA_ENCRYPTION_KEYS = JSON.stringify({ "test-k1": randomBytes(32).toString("base64") });
process.env.DATA_LOOKUP_KEY = randomBytes(32).toString("base64");
setDefaultTenant("northline");
openMemoryDb();

const created = crm.upsertContactService({
  phone: "+1 (555) 111-2222",
  name: "Jordan Lee",
  email: "jordan@example.com",
  tags: ["lead"],
  fields: { source: "web" },
});
assert.ok(created.contact.id);
assert.equal("phone_digits" in created.contact, false);

const found = crm.findContact({ phone: "+1 (555) 111-2222" });
assert.ok(found.contact);
assert.equal(found.contact!.name, "Jordan Lee");
const stored = getDb().prepare("SELECT phone, phone_digits, name, email, email_lookup, tags, fields FROM contacts WHERE id = ?").get(created.contact.id) as Record<string, string>;
assert.match(stored.phone, /^enc:v1:test-k1:/);
assert.match(stored.name, /^enc:v1:test-k1:/);
assert.match(stored.email!, /^enc:v1:test-k1:/);
assert.match(stored.tags, /^enc:v1:test-k1:/);
assert.match(stored.fields, /^enc:v1:test-k1:/);
assert.notEqual(stored.phone_digits, "15551112222");
assert.notEqual(stored.email_lookup, "jordan@example.com");
const foundByEmail = crm.findContact({ email: "JORDAN@example.com" });
assert.equal(foundByEmail.contact?.id, created.contact.id);

const scored = crm.scoreLead({
  contact_id: created.contact.id,
  answers: { insurance: "BlueCross", goal: "new patient" },
  intent: "book appointment",
});
assert.equal(scored.ok, true);
if (scored.ok) {
  assert.ok(scored.score >= 70);
}

const updated = crm.updateCrm({
  contact_id: created.contact.id,
  outcome: "qualified_unbooked",
  summary: "Interested, will call back",
});
assert.equal(updated.ok, true);

const again = crm.upsertContactService({
  phone: "+1 555-111-2222",
  name: "Jordan L.",
  tags: ["vip"],
});
assert.equal(again.contact.id, created.contact.id);
assert.ok(again.contact.tags.includes("vip"));
assert.ok(again.contact.tags.includes("lead"));

const foreign = crm.upsertContactService({
  phone: "+44 1555 1112222",
  name: "Different Country",
});
assert.notEqual(foreign.contact.id, created.contact.id, "different country codes must not merge contacts with the same trailing digits");

closeDb();
console.log("contacts.test.ts passed");
