import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb, getDb } from "../src/db/client.js";
import { resetEnvCache } from "../src/config/env.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { dispatchDueOutboundWebhooks, emitEvent } from "../src/services/events.js";
import { enqueueOutboundWebhook, listOutboundWebhooks } from "../src/db/webhooks-out.js";
import { runRetentionPurge } from "../src/services/compliance.js";

const keys = ["NODE_ENV", "TENANT_ID", "OUTBOUND_WEBHOOK_URL", "OUTBOUND_WEBHOOK_SECRET", "OUTBOUND_WEBHOOK_RETENTION_DAYS"];
const originalEnv = new Map(keys.map((key) => [key, process.env[key]]));
for (const key of keys) delete process.env[key];
process.env.NODE_ENV = "test";
process.env.TENANT_ID = "northline";
process.env.OUTBOUND_WEBHOOK_URL = "https://hooks.example.test/events";
process.env.OUTBOUND_WEBHOOK_SECRET = "outbound-test-secret";
process.env.OUTBOUND_WEBHOOK_RETENTION_DAYS = "90";
resetEnvCache();
setDefaultTenant("northline");
openMemoryDb();

const originalFetch = globalThis.fetch;
let calls = 0;
const eventIds: string[] = [];
globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  calls += 1;
  eventIds.push(new Headers(init?.headers).get("X-Aegis-Event-Id") || "");
  if (calls === 1) return new Response("temporary failure", { status: 503 });
  return new Response("ok", { status: 200 });
}) as typeof fetch;

try {
  await emitEvent("appointment.booked", { appointment_id: "appt-1" });
  let row = listOutboundWebhooks()[0];
  assert.equal(row.status, "retry", "failed delivery is retained for retry");
  assert.equal(row.attempts, 1);
  assert.equal(row.response_code, 503);
  assert.equal(row.last_error, "http_503");
  assert.ok(row.next_attempt_at, "retry is scheduled");
  assert.equal(eventIds[0], row.id, "delivery ID is sent to receivers for deduplication");

  getDb().prepare("UPDATE outbound_webhooks SET next_attempt_at = ? WHERE id = ?")
    .run("2000-01-01T00:00:00.000Z", row.id);
  await dispatchDueOutboundWebhooks();
  row = listOutboundWebhooks()[0];
  assert.equal(row.status, "delivered");
  assert.equal(row.attempts, 2);
  assert.ok(row.delivered_at);
  assert.equal(eventIds[1], row.id, "the same event ID is used on retry");

  const callsAfterSuccess = calls;
  await dispatchDueOutboundWebhooks();
  assert.equal(calls, callsAfterSuccess, "delivered events are never sent again");

  globalThis.fetch = (async () => new Response("bad request", { status: 400 })) as typeof fetch;
  const permanentId = enqueueOutboundWebhook({
    event: "appointment.canceled",
    target_url: "https://hooks.example.test/events",
    payload: { appointment_id: "appt-2" },
  });
  await dispatchDueOutboundWebhooks();
  const permanent = listOutboundWebhooks().find((item) => item.id === permanentId)!;
  assert.equal(permanent.status, "dead_letter", "permanent 4xx responses are not retried");
  assert.equal(permanent.attempts, 1);

  let concurrentCalls = 0;
  let releaseFetch!: () => void;
  let signalStarted!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  globalThis.fetch = (async () => {
    concurrentCalls += 1;
    signalStarted();
    await gate;
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  const concurrentId = enqueueOutboundWebhook({
    event: "ticket.created",
    target_url: "https://hooks.example.test/events",
    payload: { ticket_id: "ticket-1" },
  });
  const firstWorker = dispatchDueOutboundWebhooks();
  const secondWorker = dispatchDueOutboundWebhooks();
  await started;
  releaseFetch();
  await Promise.all([firstWorker, secondWorker]);
  assert.equal(concurrentCalls, 1, "atomic lease prevents two workers from sending the same row concurrently");
  assert.equal(listOutboundWebhooks().find((item) => item.id === concurrentId)?.status, "delivered");

  const pendingId = enqueueOutboundWebhook({
    event: "call.ended",
    target_url: "https://hooks.example.test/events",
    payload: { call_id: "call-pending" },
  });
  const old = "2000-01-01T00:00:00.000Z";
  getDb().prepare("UPDATE outbound_webhooks SET created_at = ? WHERE id IN (?, ?, ?)").run(old, row.id, permanentId, concurrentId);
  getDb().prepare("UPDATE outbound_webhooks SET created_at = ? WHERE id = ?").run(old, pendingId);
  const purge = runRetentionPurge();
  assert.equal(purge.outbound_webhooks, 3, "retention removes old delivered and dead-letter records");
  assert.equal(listOutboundWebhooks().length, 1, "queued deliveries are preserved regardless of age");
  assert.equal(listOutboundWebhooks()[0]?.id, pendingId);

  console.log("outbound-webhooks.test.ts passed");
} finally {
  globalThis.fetch = originalFetch;
  closeDb();
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}
