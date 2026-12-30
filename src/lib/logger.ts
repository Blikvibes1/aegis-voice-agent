type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function currentLevel(): Level {
  const v = (process.env.LOG_LEVEL as Level) || "info";
  return LEVEL_ORDER[v] !== undefined ? v : "info";
}

function shouldLog(level: Level): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel()];
}

function emit(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (!shouldLog(level)) return;
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: sanitizeText(msg),
    ...sanitize(fields),
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    process.stderr.write(line + "\n");
  } else {
    process.stdout.write(line + "\n");
  }
}

const SENSITIVE_LOG_KEY = /(password|secret|api[_-]?key|token|authorization|phone|email|name|address|patient|member|allerg|medicat|diagnos|health|symptom|payer|insurance|group_number|transcript|recording|payload|body|subject|message|notes|raw_fields|detail|caller|from_number|to_number|actor|summary|outcome|prompt|query|input|stack)/i;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_PATTERN = /\+?\d[\d\s().-]{7,}\d/g;

function sanitizeText(value: string): string {
  const masked = value.replace(EMAIL_PATTERN, "[redacted-email]").replace(PHONE_PATTERN, "[redacted-phone]");
  return masked.length > 2000 ? masked.slice(0, 2000) + "…" : masked;
}
function sanitizeValue(key: string, value: unknown, depth = 0): unknown {
  if (SENSITIVE_LOG_KEY.test(key)) {
    if (key.toLowerCase() === "error" && typeof value === "string" && /^[a-z0-9_:-]{1,120}$/i.test(value)) return value;
    return "[redacted]";
  }
  if (depth >= 6) return "[truncated]";
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue("", item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      out[childKey] = sanitizeValue(childKey, childValue, depth + 1);
    }
    return out;
  }
  return value;
}

/** Redact secrets and customer/health data recursively before emitting logs. */
function sanitize(fields?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  return sanitizeValue("", fields) as Record<string, unknown>;
}

export const logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => emit("debug", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit("error", msg, fields),
  child(base: Record<string, unknown>) {
    return {
      debug: (msg: string, fields?: Record<string, unknown>) =>
        emit("debug", msg, { ...base, ...fields }),
      info: (msg: string, fields?: Record<string, unknown>) =>
        emit("info", msg, { ...base, ...fields }),
      warn: (msg: string, fields?: Record<string, unknown>) =>
        emit("warn", msg, { ...base, ...fields }),
      error: (msg: string, fields?: Record<string, unknown>) =>
        emit("error", msg, { ...base, ...fields }),
    };
  },
};
