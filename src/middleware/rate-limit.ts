import type { Context, Next } from "hono";
import { createHash, timingSafeEqual } from "node:crypto";
import { getEnv } from "../config/env.js";
import { getDb, nowIso } from "../db/client.js";
import { getTenantId } from "../lib/tenant.js";

function clientKey(c: Context, elevenLabsKey: string | undefined, elevenLabsToolsKey: string | undefined): string {
  if (c.req.path.startsWith("/elevenlabs/tools/")) {
    const token = (c.req.header("authorization") || "").replace(/^Bearer\s+/i, "");
    if (elevenLabsToolsKey && token) {
      const providedHash = createHash("sha256").update(token).digest();
      const expectedHash = createHash("sha256").update(elevenLabsToolsKey).digest();
      if (timingSafeEqual(providedHash, expectedHash)) return `elevenlabs-tools:${expectedHash.toString("hex")}`;
    }
    return "public";
  }
  if (c.req.path === "/elevenlabs/v1/chat/completions") {
    const token = (c.req.header("authorization") || "").replace(/^Bearer\s+/i, "");
    if (elevenLabsKey && token) {
      const providedHash = createHash("sha256").update(token).digest();
      const expectedHash = createHash("sha256").update(elevenLabsKey).digest();
      if (timingSafeEqual(providedHash, expectedHash)) return `elevenlabs:${expectedHash.toString("hex")}`;
    }
    return "public";
  }
  const auth = c.get("auth");
  if (auth?.key_id) return `key:${auth.key_id}`;
  // All unauthenticated, provider-signed webhooks share a bucket. Do not
  // let callers rotate arbitrary X-Api-Key/X-Forwarded-For values to evade it.
  return "public";
}

type RateLimitBucket = { count: number; resetAt: number };

function consumeBucket(key: string, now: number, windowMs: number): RateLimitBucket {
  const database = getDb();
  database.exec("BEGIN IMMEDIATE;");
  try {
    const current = database.prepare(
      "SELECT count, reset_at FROM rate_limit_buckets WHERE bucket_key = ?"
    ).get(key) as { count: number; reset_at: number } | undefined;
    const reset = !current || current.reset_at <= now;
    const count = reset ? 1 : current.count + 1;
    const resetAt = reset ? now + windowMs : current.reset_at;
    database.prepare(
      `INSERT INTO rate_limit_buckets (bucket_key, count, reset_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = excluded.count,
         reset_at = excluded.reset_at,
         updated_at = excluded.updated_at`
    ).run(key, count, resetAt, nowIso());
    database.exec("COMMIT;");
    return { count, resetAt };
  } catch (err) {
    database.exec("ROLLBACK;");
    throw err;
  }
}

export async function rateLimit(c: Context, next: Next) {
  const env = getEnv();
  const identity = clientKey(c, env.ELEVENLABS_LLM_API_KEY, env.ELEVENLABS_TOOLS_API_KEY);
  const key = `${getTenantId()}:${identity}`;
  let bucket: RateLimitBucket;
  try {
    bucket = consumeBucket(key, Date.now(), env.RATE_LIMIT_WINDOW_MS);
  } catch {
    // Do not silently fall back to process-local counters when the shared
    // limiter is unavailable; that would make limits bypassable across workers.
    return c.json({ error: "rate_limit_unavailable" }, 503);
  }

  c.header("X-RateLimit-Limit", String(env.RATE_LIMIT_MAX));
  c.header(
    "X-RateLimit-Remaining",
    String(Math.max(0, env.RATE_LIMIT_MAX - bucket.count))
  );
  c.header("X-RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));

  if (bucket.count > env.RATE_LIMIT_MAX) {
    return c.json({ error: "rate_limit_exceeded" }, 429);
  }

  return next();
}

/** Remove expired shared counters; safe to call from every server process. */
export function sweepRateLimitBuckets(): void {
  getDb().prepare("DELETE FROM rate_limit_buckets WHERE reset_at <= ?").run(Date.now());
}
