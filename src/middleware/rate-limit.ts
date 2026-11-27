import type { Context, Next } from "hono";
import { getEnv } from "../config/env.js";

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

function clientKey(c: Context): string {
  const apiKey =
    c.req.header("x-api-key") ||
    (c.req.header("authorization") || "").replace(/^Bearer\s+/i, "");
  if (apiKey) return `k:${apiKey.slice(0, 16)}`;
  const fwd = c.req.header("x-forwarded-for");
  if (fwd) return `ip:${fwd.split(",")[0]!.trim()}`;
  return `ip:${c.req.header("x-real-ip") || "unknown"}`;
}

export async function rateLimit(c: Context, next: Next) {
  const env = getEnv();
  const key = clientKey(c);
  const now = Date.now();
  let bucket = buckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + env.RATE_LIMIT_WINDOW_MS };
    buckets.set(key, bucket);
  }

  bucket.count += 1;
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

/** Periodic cleanup to avoid unbounded map growth */
export function sweepRateLimitBuckets(): void {
  const now = Date.now();
  for (const [k, b] of buckets) {
    if (b.resetAt <= now) buckets.delete(k);
  }
}
