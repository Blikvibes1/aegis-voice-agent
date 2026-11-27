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
    msg,
    ...sanitize(fields),
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    process.stderr.write(line + "\n");
  } else {
    process.stdout.write(line + "\n");
  }
}

/** Strip obvious secrets from log fields */
function sanitize(fields?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    const key = k.toLowerCase();
    if (
      key.includes("password") ||
      key.includes("secret") ||
      key.includes("api_key") ||
      key.includes("apikey") ||
      key.includes("token") ||
      key.includes("authorization")
    ) {
      out[k] = "[redacted]";
    } else if (typeof v === "string" && v.length > 2000) {
      out[k] = v.slice(0, 2000) + "…";
    } else {
      out[k] = v;
    }
  }
  return out;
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
