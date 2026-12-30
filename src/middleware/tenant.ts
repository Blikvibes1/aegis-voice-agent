import type { Context, Next } from "hono";
import { runWithTenantAsync, setDefaultTenant, getTenantId } from "../lib/tenant.js";
import { getEnv } from "../config/env.js";
import { listTenantIds } from "../services/business.js";

export type TenantResolution =
  | { ok: true; tenantId: string }
  | { ok: false; error: "tenant_context_required" | "unknown_tenant" };

/**
 * Resolve tenant context only from an authenticated API-key binding.
 * In multi-tenant deployments an unbound request must fail closed rather
 * than silently execute against the default tenant.
 */
export function resolveTenantContext(
  authenticatedTenant: string | undefined,
  allowedTenants: string[],
  envDefault: string
): TenantResolution {
  if (authenticatedTenant) {
    if (allowedTenants.length > 0 && !allowedTenants.includes(authenticatedTenant)) {
      return { ok: false, error: "unknown_tenant" };
    }
    return { ok: true, tenantId: authenticatedTenant };
  }

  if (allowedTenants.length > 1) {
    return { ok: false, error: "tenant_context_required" };
  }

  // A single configured tenant is authoritative; do not let a stale
  // TENANT_ID silently select a different database tenant.
  return {
    ok: true,
    tenantId: allowedTenants[0] || envDefault,
  };
}

/** Resolve tenant from the authenticated API key, never caller headers/query. */
export async function tenantMiddleware(c: Context, next: Next) {
  const envDefault = getEnv().TENANT_ID || "northline";
  setDefaultTenant(envDefault);

  const authenticatedTenant = c.get("tenantId" as never) as string | undefined;
  const allowed = listTenantIds();
  const resolution = resolveTenantContext(authenticatedTenant, allowed, envDefault);

  // Liveness and static HTML shells do not access tenant records. Readiness
  // does load tenant-specific business configuration and must not bypass
  // the fail-closed rule in multi-tenant deployments.
  const tenantIndependentPaths = new Set([
    "/",
    "/health",
    "/admin/dashboard",
    "/app",
    "/app/",
    "/elevenlabs/v1/chat/completions",
  ]);
  if (!resolution.ok && !tenantIndependentPaths.has(c.req.path) && !c.req.path.startsWith("/elevenlabs/tools/")) {
    return c.json({ error: resolution.error }, 403);
  }

  const tenantId = resolution.ok ? resolution.tenantId : envDefault;
  await runWithTenantAsync(tenantId, async () => {
    c.set("tenantId" as never, tenantId as never);
    await next();
  });
}

export function currentTenant(): string {
  return getTenantId();
}
