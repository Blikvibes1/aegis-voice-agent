import type { Context, Next } from "hono";
import { runWithTenantAsync, setDefaultTenant, getTenantId } from "../lib/tenant.js";
import { getEnv } from "../config/env.js";
import { listTenantIds } from "../services/business.js";

/** Resolve tenant from header / query / env and run the rest of the request in that context. */
export async function tenantMiddleware(c: Context, next: Next) {
  const envDefault = getEnv().TENANT_ID || "northline";
  setDefaultTenant(envDefault);

  const header =
    c.req.header("x-tenant-id") ||
    c.req.query("tenant_id") ||
    envDefault;

  const allowed = listTenantIds();
  const tenantId =
    allowed.length === 0 || allowed.includes(header) ? header : envDefault;

  await runWithTenantAsync(tenantId, async () => {
    c.set("tenantId" as never, tenantId as never);
    await next();
  });
}

export function currentTenant(): string {
  return getTenantId();
}
