import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb, getDb } from "../src/db/client.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { withDistributedLock } from "../src/db/distributed-locks.js";

process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
setDefaultTenant("northline");
openMemoryDb();

try {
  let releaseFirst!: () => void;
  let markStarted!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });

  const first = withDistributedLock("session:call-1", async () => {
    markStarted();
    await gate;
    return "first";
  }, { leaseMs: 30_000, heartbeatMs: 5_000 });
  await started;

  const overlapping = await withDistributedLock("session:call-1", () => "second");
  assert.equal(overlapping.acquired, false, "a second process cannot acquire a live lease");

  setDefaultTenant("another-tenant");
  const otherTenant = await withDistributedLock("session:call-1", () => "tenant-two");
  assert.equal(otherTenant.acquired, true, "identical lock keys are isolated by tenant");

  setDefaultTenant("northline");
  releaseFirst();
  const firstResult = await first;
  assert.equal(firstResult.acquired, true);
  assert.equal(firstResult.value, "first");

  const afterRelease = await withDistributedLock("session:call-1", () => "after-release");
  assert.equal(afterRelease.acquired, true, "lock is released after callback completion");

  getDb().prepare(
    "INSERT INTO distributed_locks (tenant_id, lock_key, owner, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)"
  ).run("northline", "job:crashed-worker", "dead-process", "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
  const recovered = await withDistributedLock("job:crashed-worker", () => "recovered");
  assert.equal(recovered.acquired, true, "expired process leases can be reclaimed");

  const row = getDb().prepare(
    "SELECT owner FROM distributed_locks WHERE tenant_id = ? AND lock_key = ?"
  ).get("northline", "job:crashed-worker");
  assert.equal(row, undefined, "completed lock is released");

  console.log("distributed-locks.test.ts passed");
} finally {
  closeDb();
}
