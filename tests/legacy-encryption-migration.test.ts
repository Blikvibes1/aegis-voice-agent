import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createFieldEncryption } from "../src/security/field-encryption.js";

const directory = mkdtempSync(path.join(tmpdir(), "aegis-encryption-migration-"));
const databasePath = path.join(directory, "legacy.sqlite");
const database = new DatabaseSync(databasePath);
const schema = readFileSync(path.resolve("src/db/schema.sql"), "utf8");
database.exec(schema);
const now = new Date().toISOString();
const later = new Date(Date.now() + 86_400_000).toISOString();

database.prepare("INSERT INTO contacts (id, tenant_id, phone, phone_digits, name, email, email_lookup, tags, fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("ctc_migration", "northline", "+15550004444", "15550004444", "Legacy Contact", "legacy@example.test", "legacy@example.test", "[\"vip\"]", "{\"source\":\"legacy\"}", now, now);
database.prepare("INSERT INTO appointments (id, tenant_id, service_id, start_iso, end_iso, contact_id, contact_name, contact_phone, contact_email, notes, status, deposit_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("apt_migration", "northline", "service", later, new Date(Date.now() + 90_000_000).toISOString(), "ctc_migration", "Legacy Contact", "+15550004444", "legacy@example.test", "private appointment note", "booked", "https://pay.example.test/secret", now, now);
database.prepare("INSERT INTO waitlist (id, tenant_id, contact_id, contact_name, contact_phone, contact_email, service_id, notes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("wl_migration", "northline", "ctc_migration", "Legacy Contact", "+15550004444", "legacy@example.test", "service", "private waitlist note", "active", now, now);
database.prepare("INSERT INTO intake_records (id, tenant_id, contact_id, payer_name, member_id, reason_for_visit, allergies, raw_fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("int_migration", "northline", "ctc_migration", "Private Payer", "MEM-1", "private visit reason", "private allergy", "{\"field\":\"private\"}", now, now);
database.prepare("INSERT INTO tickets (id, tenant_id, contact_id, contact_phone, contact_name, subject, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("tkt_migration", "northline", "ctc_migration", "+15550004444", "Legacy Contact", "Private subject", "Private ticket body", now, now);
database.prepare("INSERT INTO crm_events (id, tenant_id, contact_id, outcome, summary, next_action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("evt_migration", "northline", "ctc_migration", "callback", "private CRM summary", "private next action", now);
database.prepare("INSERT INTO audit_log (id, tenant_id, action, actor, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)").run("aud_migration", "northline", "test.event", "private-actor", "{\"private\":true}", now);
database.prepare("INSERT INTO sessions (id, tenant_id, messages, meta, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("sess_migration", "northline", "[{\"content\":\"private session text\"}]", "{\"caller\":\"private\"}", now, now, later);
database.prepare("INSERT INTO call_transcripts (id, tenant_id, session_id, from_number, to_number, recording_url, transcript, summary, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("tr_migration", "northline", "sess_migration", "+15550004444", "+15550005555", "https://recording.example.test/private", "private transcript", "private summary", now, now);
database.prepare("INSERT INTO job_runs (id, tenant_id, job_name, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)").run("job_migration", "northline", "legacy_job", "ok", "{\"private\":\"job detail\"}", now);
database.prepare("INSERT INTO outbound_webhooks (id, tenant_id, event, target_url, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("owh_migration", "northline", "test.event", "https://hooks.example.test/secret", "{\"phone\":\"+15550004444\"}", "delivered", now);
database.prepare("INSERT INTO outbound_campaigns (id, tenant_id, name, script, target_filter, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("camp_migration", "northline", "Private campaign", "Private campaign script", "{\"phone\":\"+15550004444\"}", now, now);
database.prepare("INSERT INTO outbound_calls (id, tenant_id, campaign_id, contact_id, contact_phone, contact_name, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("ocall_migration", "northline", "camp_migration", "ctc_migration", "+15550004444", "Legacy Contact", "private call result", now, now);
database.close();

const key = Buffer.alloc(32, 1);
const lookupKey = Buffer.alloc(32, 2);
const env = { ...process.env, NODE_ENV: "test", TENANT_ID: "northline", DATABASE_PATH: databasePath, DATA_ENCRYPTION_KEYS: JSON.stringify({ test: key.toString("base64") }), DATA_ENCRYPTION_ACTIVE_KEY_ID: "test", DATA_LOOKUP_KEY: lookupKey.toString("base64") };
const run = (args: string[] = []) => spawnSync(process.execPath, ["--import", "tsx", "scripts/encrypt-legacy-contacts.ts", ...args], { cwd: process.cwd(), env, encoding: "utf8" });

try {
  const dryRun = run();
  assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout);
  assert.match(dryRun.stdout, /"contacts":\{"scanned":1,"rows_needing_migration":1\}/);
  const afterDryRun = new DatabaseSync(databasePath);
  const dryContact = afterDryRun.prepare("SELECT phone, phone_digits FROM contacts WHERE id = ?").get("ctc_migration") as { phone: string; phone_digits: string };
  assert.equal(dryContact.phone, "+15550004444", "dry-run must not rewrite data rows");
  assert.equal(dryContact.phone_digits, "15550004444", "startup migration must not mutate the contact index during encrypted dry-run");
  afterDryRun.close();

  const refusedApply = run(["--apply"]);
  assert.notEqual(refusedApply.status, 0);
  assert.match(refusedApply.stderr, /refusing_to_apply_without_--backup-confirmed/);
  const applied = run(["--apply", "--backup-confirmed"]);
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  const migrated = new DatabaseSync(databasePath);
  let encryption = createFieldEncryption({ activeKeyId: "test", keys: { test: key }, lookupKey });
  let expectedKeyId = "test";
  const check = (table: string, column: string, id: string, aad: string) => {
    const row = migrated.prepare(`SELECT ${column} AS value FROM ${table} WHERE id = ?`).get(id) as { value: string };
    assert.ok(row.value.startsWith(`enc:v1:${expectedKeyId}:`), `${table}.${column} should use the active encryption key`);
    return encryption.decrypt(row.value, aad);
  };
  assert.equal(check("contacts", "phone", "ctc_migration", "contacts.phone:ctc_migration"), "+15550004444");
  assert.equal(check("contacts", "name", "ctc_migration", "contacts.name:ctc_migration"), "Legacy Contact");
  assert.equal(check("appointments", "notes", "apt_migration", "appointments.notes:apt_migration"), "private appointment note");
  assert.equal(check("waitlist", "notes", "wl_migration", "waitlist.notes:wl_migration"), "private waitlist note");
  assert.equal(check("intake_records", "payer_name", "int_migration", "intake_records.payer_name:int_migration"), "Private Payer");
  assert.equal(check("tickets", "body", "tkt_migration", "tickets.body:tkt_migration"), "Private ticket body");
  assert.equal(check("crm_events", "summary", "evt_migration", "crm_events.summary:evt_migration"), "private CRM summary");
  assert.equal(check("audit_log", "detail", "aud_migration", "audit_log.detail:aud_migration"), "{\"private\":true}");
  assert.equal(check("sessions", "messages", "sess_migration", "sessions.messages:sess_migration"), "[{\"content\":\"private session text\"}]");
  assert.equal(check("job_runs", "detail", "job_migration", "job_runs.detail:job_migration"), "{\"private\":\"job detail\"}");
  assert.equal(check("call_transcripts", "transcript", "tr_migration", "call_transcripts.transcript:tr_migration"), "private transcript");
  assert.equal(check("outbound_webhooks", "target_url", "owh_migration", "outbound_webhooks.target_url:owh_migration"), "https://hooks.example.test/secret");
  assert.equal(check("outbound_campaigns", "script", "camp_migration", "outbound_campaigns.script:camp_migration"), "Private campaign script");
  assert.equal(check("outbound_calls", "result", "ocall_migration", "outbound_calls.result:ocall_migration"), "private call result");
  assert.equal(check("job_runs", "detail", "job_migration", "job_runs.detail:job_migration"), "{\"private\":\"job detail\"}");
  const contactIndex = migrated.prepare("SELECT phone_digits, email_lookup FROM contacts WHERE id = ?").get("ctc_migration") as { phone_digits: string; email_lookup: string };
  assert.match(contactIndex.phone_digits, /^[a-f0-9]{64}$/);
  assert.match(contactIndex.email_lookup, /^[a-f0-9]{64}$/);
  assert.notEqual(contactIndex.phone_digits, "15550004444");
  const oldPhoneIndex = contactIndex.phone_digits;

  const newKey = Buffer.alloc(32, 3);
  const newLookupKey = Buffer.alloc(32, 4);
  env.DATA_ENCRYPTION_KEYS = JSON.stringify({ test: key.toString("base64"), test2: newKey.toString("base64") });
  env.DATA_ENCRYPTION_ACTIVE_KEY_ID = "test2";
  env.DATA_LOOKUP_KEY = newLookupKey.toString("base64");
  const rotateDryRun = run(["--rotate"]);
  assert.equal(rotateDryRun.status, 0, rotateDryRun.stderr || rotateDryRun.stdout);
  assert.match(rotateDryRun.stdout, /"contacts":\{"scanned":1,"rows_needing_migration":1\}/);
  const beforeRotation = migrated.prepare("SELECT phone FROM contacts WHERE id = ?").get("ctc_migration") as { phone: string };
  assert.ok(beforeRotation.phone.startsWith("enc:v1:test:"), "rotation dry-run must not rewrite ciphertext");
  const rotated = run(["--apply", "--backup-confirmed", "--rotate"]);
  assert.equal(rotated.status, 0, rotated.stderr || rotated.stdout);
  encryption = createFieldEncryption({ activeKeyId: "test2", keys: { test: key, test2: newKey }, lookupKey: newLookupKey });
  expectedKeyId = "test2";
  assert.equal(check("contacts", "phone", "ctc_migration", "contacts.phone:ctc_migration"), "+15550004444");
  assert.equal(check("appointments", "notes", "apt_migration", "appointments.notes:apt_migration"), "private appointment note");
  assert.equal(check("sessions", "messages", "sess_migration", "sessions.messages:sess_migration"), "[{\"content\":\"private session text\"}]");
  const rotatedContactIndex = migrated.prepare("SELECT phone_digits FROM contacts WHERE id = ?").get("ctc_migration") as { phone_digits: string };
  assert.match(rotatedContactIndex.phone_digits, /^[a-f0-9]{64}$/);
  assert.notEqual(rotatedContactIndex.phone_digits, oldPhoneIndex, "lookup index should rotate with its independent key");
  migrated.close();
  console.log("legacy-encryption-migration.test.ts passed");
} finally {
  rmSync(directory, { recursive: true, force: true });
}