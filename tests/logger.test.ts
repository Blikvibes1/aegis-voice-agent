import { strict as assert } from "node:assert";
import { logger } from "../src/lib/logger.js";

let captured = "";
const originalWrite = process.stdout.write;
process.stdout.write = ((chunk: string | Uint8Array) => { captured += String(chunk); return true; }) as typeof process.stdout.write;
try {
  logger.info("contact +15551234567 and private@example.test event", {
    phone: "+15551234567",
    email: "private@example.test",
    error: "field_encryption_required_in_production",
    note: "Reach me at +15557654321 or second@example.test",
    nested: { patientName: "Private Patient", detail: "private clinical detail", safeId: "apt_123" },
    items: [{ allergies: ["peanuts"], status: "active" }],
  });
} finally {
  process.stdout.write = originalWrite;
}
const entry = JSON.parse(captured) as { msg: string; fields?: Record<string, unknown>; phone: string; email: string; error: string; note: string; nested: Record<string, string>; items: Array<Record<string, unknown>> };
assert.ok(entry.msg.includes("[redacted-phone]"));
assert.ok(entry.msg.includes("[redacted-email]"));
assert.equal(entry.phone, "[redacted]");
assert.equal(entry.email, "[redacted]");
assert.equal(entry.error, "field_encryption_required_in_production", "safe machine-readable error codes should remain useful");
assert.ok(entry.note.includes("[redacted-phone]"));
assert.ok(entry.note.includes("[redacted-email]"));
assert.equal(entry.nested.patientName, "[redacted]");
assert.equal(entry.nested.detail, "[redacted]");
assert.equal(entry.nested.safeId, "apt_123");
assert.deepEqual(entry.items[0]?.allergies, "[redacted]");
assert.equal(entry.items[0]?.status, "active");
console.log("logger.test.ts passed");