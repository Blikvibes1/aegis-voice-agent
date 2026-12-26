import { strict as assert } from "node:assert";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { setDefaultTenant } from "../src/lib/tenant.js";
import { handleTool } from "../src/tools/handler.js";

process.env.OPENAI_API_KEY = "test-key";
process.env.NODE_ENV = "test";
process.env.BUSINESS_CONFIG_PATH = "./config/business.yaml";
process.env.TENANT_ID = "northline";
setDefaultTenant("northline");
openMemoryDb();

const services = await handleTool("list_services", {});
assert.ok(
  Array.isArray((services as { services: unknown[] }).services) &&
    (services as { services: unknown[] }).services.length >= 1
);

const bad = await handleTool("book_appointment", { service_id: "x" });
assert.equal((bad as { ok: boolean }).ok, false);

const end = await handleTool("end_call", { reason: "done" });
assert.equal((end as { ended: boolean }).ended, true);

const transfer = await handleTool("transfer_call", {
  staff_id: "alex",
  summary: "Caller needs clinical question answered",
});
assert.equal((transfer as { ok: boolean }).ok, false);
assert.equal((transfer as { error: string }).error, "provider_handoff_not_implemented");

const unknownStaff = await handleTool("transfer_call", {
  staff_id: "nobody",
  summary: "test",
});
assert.equal((unknownStaff as { ok: boolean }).ok, false);

closeDb();
console.log("tools.test.ts passed");
