import type { Context, Next } from "hono";
import { apiKeySet, getEnv } from "../config/env.js";
import { lookupApiKey } from "../db/api-keys.js";

function isPublic(path: string): boolean {
  if (path === "/" || path === "/health" || path === "/ready") return true;
  if ([
    "/webhook/vapi",
    "/webhook/retell",
    "/webhook/twilio/voice",
    "/webhook/twilio/gather",
    "/webhook/twilio/sms",
  ].includes(path)) return true;
  // HTML shells — data still requires API key via X-Api-Key from the page
  if (path === "/admin/dashboard" || path === "/app" || path === "/app/") return true;
  return false;
}

export type AuthContext = {
  role: "admin" | "operator" | "readonly" | "legacy";
  key_id?: string;
};

declare module "hono" {
  interface ContextVariableMap {
    auth: AuthContext;
  }
}

export async function requireApiKey(c: Context, next: Next) {
  if (c.req.method === "OPTIONS") return next();
  if (isPublic(c.req.path)) return next();

  const header =
    c.req.header("x-api-key") ||
    c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ||
    "";

  try {
    const dbKey = lookupApiKey(header);
    if (dbKey) {
      c.set("auth", { role: dbKey.role, key_id: dbKey.id });
      if (dbKey.tenant_id) c.set("tenantId" as never, dbKey.tenant_id as never);
      if (dbKey.role === "readonly" && c.req.method !== "GET") {
        return c.json({ error: "readonly_key" }, 403);
      }
      if (
        dbKey.role === "operator" &&
        c.req.path.startsWith("/admin/api-keys")
      ) {
        return c.json({ error: "forbidden" }, 403);
      }
      return next();
    }
  } catch {
    /* db may be unavailable briefly */
  }

  const keys = apiKeySet();
  const env = getEnv();
  if (env.NODE_ENV !== "production" && keys.size === 0) {
    c.set("auth", { role: "admin" });
    return next();
  }
  if (!header || !keys.has(header)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  c.set("auth", { role: "legacy" });
  return next();
}
