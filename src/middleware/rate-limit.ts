import type { Context, Next } from "hono";
import { createHash, timingSafeEqual } from "node:crypto";
import { getEnv } from "../config/env.js";

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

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

export async function rateLimit(c: Context, next: Next) {
  const env = getEnv();
  const key = clientKey(c, env.ELEVENLABS_LLM_API_KEY, env.ELEVENLABS_TOOLS_API_KEY);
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
