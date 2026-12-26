import type { Context, Next } from "hono";
import { runWithTenantAsync, setDefaultTenant, getTenantId } from "../lib/tenant.js";
import { getEnv } from "../config/env.js";
import { listTenantIds } from "../services/business.js";

/** Resolve tenant from header / query / env and run the rest of the request in that context. */
export async function tenantMiddleware(c: Context, next: Next) {
  const envDefault = getEnv().TENANT_ID || "northline";
  setDefaultTenant(envDefault);

  // Tenant selection is bound to the authenticated API key. Never trust
  // caller-controlled tenant headers or query parameters.
  const authenticatedTenant = c.get("tenantId" as never) as string | undefined;
  const allowed = listTenantIds();
  const tenantId =
    authenticatedTenant && (allowed.length === 0 || allowed.includes(authenticatedTenant))
      ? authenticatedTenant
      : envDefault;

  await runWithTenantAsync(tenantId, async () => {
    c.set("tenantId" as never, tenantId as never);
    await next();
  });
}

export function currentTenant(): string {
  return getTenantId();
}
