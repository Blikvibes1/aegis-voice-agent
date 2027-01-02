import { strict as assert } from "node:assert";
import { Hono } from "hono";
import { openMemoryDb, closeDb, getDb } from "../src/db/client.js";
import { resetEnvCache } from "../src/config/env.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { rateLimit, sweepRateLimitBuckets } from "../src/middleware/rate-limit.js";

const keys = ["NODE_ENV", "TENANT_ID", "RATE_LIMIT_MAX", "RATE_LIMIT_WINDOW_MS"];
const original = new Map(keys.map((key) => [key, process.env[key]]));
for (const key of keys) delete process.env[key];
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.RATE_LIMIT_MAX = "2";
process.env.RATE_LIMIT_WINDOW_MS = "60000";
resetEnvCache();
setDefaultTenant("northline");
openMemoryDb();

try {
  const app = new Hono();
  app.use("*", rateLimit);
  app.get("/", (c) => c.text("ok"));

  assert.equal((await app.request("http://localhost/")).status, 200);
  assert.equal((await app.request("http://localhost/")).status, 200);
  const limited = await app.request("http://localhost/");
  assert.equal(limited.status, 429, "shared counter blocks requests beyond configured limit");
  assert.equal(limited.headers.get("X-RateLimit-Remaining"), "0");

  setDefaultTenant("other-tenant");
  assert.equal((await app.request("http://localhost/")).status, 200, "tenant buckets are isolated");
  setDefaultTenant("burst-tenant");
  const burst = await Promise.all(Array.from({ length: 5 }, () => app.request("http://localhost/")));
  assert.equal(burst.filter((response) => response.status === 200).length, 2,
    "atomic shared counters admit only the configured number of concurrent requests");
  assert.equal(burst.filter((response) => response.status === 429).length, 3);
  setDefaultTenant("northline");

  getDb().prepare("UPDATE rate_limit_buckets SET reset_at = 1 WHERE bucket_key = ?")
    .run("northline:public");
  assert.equal((await app.request("http://localhost/")).status, 200, "expired window starts a fresh bucket");
  const reset = getDb().prepare("SELECT count FROM rate_limit_buckets WHERE bucket_key = ?")
    .get("northline:public") as { count: number };
  assert.equal(reset.count, 1);

  sweepRateLimitBuckets();
  const remaining = getDb().prepare("SELECT COUNT(*) AS count FROM rate_limit_buckets WHERE reset_at <= ?")
    .get(Date.now()) as { count: number };
  assert.equal(remaining.count, 0, "expired counters are cleaned up");

  console.log("rate-limit.test.ts passed");
} finally {
  closeDb();
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}
