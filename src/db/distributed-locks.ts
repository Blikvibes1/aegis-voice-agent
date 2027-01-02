import { randomUUID } from "node:crypto";
import { getDb, nowIso } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

export type DistributedLockOptions = {
  /** Maximum time to wait for an existing owner to release or expire. */
  waitMs?: number;
  /** Lease duration; renewed while the callback is running. */
  leaseMs?: number;
  /** Renewal cadence. Must be comfortably shorter than leaseMs. */
  heartbeatMs?: number;
};

function tryAcquire(tenantId: string, key: string, owner: string, leaseMs: number): boolean {
  const now = nowIso();
  const expiresAt = new Date(Date.now() + leaseMs).toISOString();
  const database = getDb();
  // Opportunistically remove abandoned keys from crashed processes. Active
  // leases are never touched, and the following UPSERT remains the atomic claim.
  database.prepare("DELETE FROM distributed_locks WHERE expires_at <= ?").run(now);
  const result = database.prepare(
    `INSERT INTO distributed_locks (tenant_id, lock_key, owner, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, lock_key) DO UPDATE SET
       owner = excluded.owner,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at
     WHERE distributed_locks.expires_at <= excluded.updated_at`
  ).run(tenantId, key, owner, expiresAt, now);
  return Number(result.changes) === 1;
}

function renew(tenantId: string, key: string, owner: string, leaseMs: number): boolean {
  const now = nowIso();
  const result = getDb().prepare(
    `UPDATE distributed_locks
       SET expires_at = ?, updated_at = ?
     WHERE tenant_id = ? AND lock_key = ? AND owner = ?`
  ).run(new Date(Date.now() + leaseMs).toISOString(), now, tenantId, key, owner);
  return Number(result.changes) === 1;
}

function release(tenantId: string, key: string, owner: string): void {
  getDb().prepare(
    "DELETE FROM distributed_locks WHERE tenant_id = ? AND lock_key = ? AND owner = ?"
  ).run(tenantId, key, owner);
}

/**
 * Execute a callback under a tenant-scoped SQLite lease shared by processes
 * using the same local database file. Expired leases are reclaimed after a
 * crash; active owners renew their lease while work is running.
 */
export async function withDistributedLock<T>(
  key: string,
  callback: () => Promise<T> | T,
  options: DistributedLockOptions = {}
): Promise<{ acquired: boolean; value?: T }> {
  const lockKey = key.trim();
  if (!lockKey || lockKey.length > 200) throw new Error("invalid_distributed_lock_key");
  const waitMs = Math.max(0, options.waitMs ?? 0);
  const leaseMs = Math.max(30_000, options.leaseMs ?? 120_000);
  const heartbeatMs = Math.max(5_000, Math.min(options.heartbeatMs ?? 20_000, Math.floor(leaseMs / 3)));
  const owner = randomUUID();
  const tenantId = getTenantId();
  const deadline = Date.now() + waitMs;

  let acquired = false;
  do {
    acquired = tryAcquire(tenantId, lockKey, owner, leaseMs);
    if (acquired) break;
    if (Date.now() >= deadline) return { acquired: false };
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
  } while (!acquired);

  let leaseLost = false;
  const heartbeat = setInterval(() => {
    try {
      if (!renew(tenantId, lockKey, owner, leaseMs)) leaseLost = true;
    } catch {
      leaseLost = true;
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    const value = await callback();
    if (leaseLost) throw new Error("distributed_lock_lease_lost");
    return { acquired: true, value };
  } finally {
    clearInterval(heartbeat);
    release(tenantId, lockKey, owner);
  }
}
