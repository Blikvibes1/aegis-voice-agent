import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { saveSession, getSession } from "../src/db/sessions.js";
import { startTranscript, appendTranscript, getTranscript, listTranscripts } from "../src/db/transcripts.js";

process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.DATA_ENCRYPTION_KEYS = JSON.stringify({ test: Buffer.alloc(32, 1).toString("base64") });
process.env.DATA_ENCRYPTION_ACTIVE_KEY_ID = "test";
process.env.DATA_LOOKUP_KEY = Buffer.alloc(32, 2).toString("base64");
setDefaultTenant("northline");
const db = openMemoryDb();

const session = saveSession("sess_encryption_test", [{ role: "user", content: "Caller +15551234567" }], { caller: "Test User" });
assert.equal(session.messages.length, 1);
assert.equal((session.meta as { caller: string }).caller, "Test User");
let rawSession = db.prepare("SELECT messages, meta FROM sessions WHERE id = ?").get("sess_encryption_test") as { messages: string; meta: string };
assert.ok(rawSession.messages.startsWith("enc:v1:"));
assert.ok(rawSession.meta.startsWith("enc:v1:"));
saveSession("sess_encryption_test", [{ role: "assistant", content: "Hello" }], { intent: "booking" });
const mergedSession = getSession("sess_encryption_test")!;
assert.equal(mergedSession.messages.length, 1);
assert.equal((mergedSession.meta as { caller: string }).caller, "Test User");
assert.equal((mergedSession.meta as { intent: string }).intent, "booking");

const transcript = startTranscript({ session_id: "sess_encryption_test", from_number: "+15551234567", to_number: "+15550001111", consent_given: true });
let rawTranscript = db.prepare("SELECT from_number, to_number, transcript FROM call_transcripts WHERE id = ?").get(transcript.id) as { from_number: string; to_number: string; transcript: string };
assert.ok(rawTranscript.from_number.startsWith("enc:v1:"));
assert.ok(rawTranscript.to_number.startsWith("enc:v1:"));
assert.ok(rawTranscript.transcript.startsWith("enc:v1:"));
appendTranscript(transcript.id, "Caller asked about an appointment.", { summary: "Booking inquiry", recording_url: "https://recordings.example.test/private" });
rawTranscript = db.prepare("SELECT from_number, to_number, recording_url, transcript, summary FROM call_transcripts WHERE id = ?").get(transcript.id) as { from_number: string; to_number: string; recording_url: string; transcript: string; summary: string };
for (const value of Object.values(rawTranscript)) assert.ok(value.startsWith("enc:v1:"));
const decrypted = getTranscript(transcript.id)!;
assert.equal(decrypted.from_number, "+15551234567");
assert.equal(decrypted.transcript, "Caller asked about an appointment.");
assert.equal(decrypted.summary, "Booking inquiry");
assert.equal(decrypted.recording_url, "https://recordings.example.test/private");
assert.equal(listTranscripts().length, 1);

closeDb();
console.log("sensitive-records.test.ts passed");