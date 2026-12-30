import { z } from "zod";
import { config as loadDotenv } from "dotenv";
import path from "node:path";

loadDotenv();

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default("0.0.0.0"),

  // Local Ollama is the zero-per-token default. It exposes an OpenAI-compatible API.
  LLM_PROVIDER: z.enum(["ollama", "openai-compatible"]).default("ollama"),
  LLM_MODEL: z.string().min(1).default("qwen2.5:7b"),
  LLM_BASE_URL: z.string().url().default("http://127.0.0.1:11434/v1"),
  LLM_API_KEY: z.string().optional(),
  ELEVENLABS_LLM_API_KEY: z.string().min(32).optional(),
  ELEVENLABS_TOOLS_API_KEY: z.string().min(32).optional(),
  ELEVENLABS_AGENT_ID: z.string().optional(),
  ELEVENLABS_TRANSFER_CONFIGURED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  // Legacy aliases retained for existing OpenAI-compatible deployments.
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().optional(),
  OPENAI_MAX_TOKENS: z.coerce.number().int().positive().default(220),
  OPENAI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.4),

  API_KEYS: z.string().optional(),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),

  DATABASE_PATH: z.string().default("./data/aegis.sqlite"),
  BUSINESS_CONFIG_PATH: z.string().default("./config/business.yaml"),

  CORS_ORIGINS: z.string().optional(),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),

  VAPI_WEBHOOK_SECRET: z.string().optional(),
  RETELL_API_KEY: z.string().optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM_NUMBER: z.string().optional(),

  GOOGLE_CALENDAR_ID: z.string().optional(),
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),

  MS_GRAPH_TOKEN: z.string().optional(),
  MS_CALENDAR_ID: z.string().optional(),
  CALENDLY_TOKEN: z.string().optional(),
  CALENDLY_EVENT_TYPE_URI: z.string().optional(),

  EMAIL_FROM: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  POSTMARK_SERVER_TOKEN: z.string().optional(),

  STRIPE_SECRET_KEY: z.string().optional(),
  PAYMENT_LINK_TEMPLATE: z.string().optional(),
  REVIEW_URL: z.string().optional(),

  OUTBOUND_WEBHOOK_URL: z.string().optional(),
  OUTBOUND_WEBHOOK_SECRET: z.string().optional(),

  ENCRYPTION_KEY: z.string().optional(),
  BA_CONTACT_EMAIL: z.string().optional(),
  AUDIT_RETENTION_DAYS: z.coerce.number().int().positive().default(365),
  TRANSCRIPT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),

  DEFAULT_LANGUAGE: z.enum(["en", "es"]).default("en"),

  JOB_INTERVAL_MS: z.coerce.number().int().positive().default(900_000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  TENANT_ID: z.string().default("northline"),
});

export type Env = z.infer<typeof envSchema>;

function parseEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  const env = parsed.data;

  if (env.LLM_PROVIDER === "openai-compatible" && !(env.LLM_API_KEY || env.OPENAI_API_KEY)) {
    throw new Error("LLM_API_KEY (or legacy OPENAI_API_KEY) is required when LLM_PROVIDER=openai-compatible");
  }
  if (env.ELEVENLABS_TRANSFER_CONFIGURED && !(env.ELEVENLABS_AGENT_ID && env.ELEVENLABS_LLM_API_KEY)) {
    throw new Error("ELEVENLABS_AGENT_ID and ELEVENLABS_LLM_API_KEY are required when ELEVENLABS_TRANSFER_CONFIGURED=true");
  }

  const llmUrl = new URL(env.LLM_BASE_URL);
  if (llmUrl.username || llmUrl.password) {
    throw new Error("LLM_BASE_URL must not contain embedded credentials");
  }

  if (env.NODE_ENV === "production") {
    if (!env.API_KEYS || env.API_KEYS.trim().length === 0) {
      throw new Error("API_KEYS is required in production");
    }
  }

  return env;
}

let cached: Env | null = null;

export function getEnv(): Env {
  if (!cached) cached = parseEnv();
  return cached;
}

export function resetEnvCache(): void {
  cached = null;
}

export function apiKeySet(): Set<string> {
  const raw = getEnv().API_KEYS ?? "";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export function corsOrigins(): string[] {
  const raw = getEnv().CORS_ORIGINS ?? "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function resolvePath(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}
