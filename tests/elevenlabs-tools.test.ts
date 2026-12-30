import { strict as assert } from "node:assert";
import { Hono } from "hono";
import { resetEnvCache } from "../src/config/env.js";
import { elevenLabsToolProxy } from "../src/webhooks/elevenlabs-tools.js";

const keys = ["NODE_ENV", "ELEVENLABS_TOOLS_API_KEY", "TENANT_ID"];
const originalEnv = new Map(keys.map((key) => [key, process.env[key]]));
const secret = "test-elevenlabs-tools-secret-0123456789";
for (const key of keys) delete process.env[key];
process.env.NODE_ENV = "test";
process.env.ELEVENLABS_TOOLS_API_KEY = secret;
process.env.TENANT_ID = "northline";
resetEnvCache();

try {
  const app = new Hono();
  app.post("/tools/:name", elevenLabsToolProxy);
  const body = { service_id: "consult", start_iso: "2026-12-31T10:00:00Z", contact: { name: "Test Caller", returning: false } };

  const denied = await app.request("/tools/book_appointment", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(denied.status, 401);

  const blocked = await app.request("/tools/lookup_appointment", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify({ phone: "+15555550123" }),
  });
  assert.equal(blocked.status, 403);

  const unverified = await app.request("/tools/book_appointment", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify(body),
  });
  assert.equal(unverified.status, 200);
  assert.deepEqual(await unverified.json(), { ok: false, error: "phi_storage_not_supported" });
} finally {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}

console.log("elevenlabs-tools.test.ts passed");
