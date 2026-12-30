import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { getEnv, resolvePath } from "../config/env.js";
import { logger } from "../lib/logger.js";

let db: DatabaseSync | null = null;

function migrate(database: DatabaseSync): void {
  const cols = (table: string) =>
    (
      database.prepare(`PRAGMA table_info(${table})`).all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);

  const ensureCol = (table: string, col: string, defSql: string) => {
    if (!cols(table).includes(col)) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
    }
  };

  // The schema is created before this migration runs. Migration failures must
  // surface instead of being silently ignored, and the column changes must be
  // applied atomically so a restart cannot leave a partially migrated DB.
  database.exec("BEGIN IMMEDIATE;");
  try {
    ensureCol("contacts", "tenant_id", "TEXT NOT NULL DEFAULT 'northline'");
    ensureCol("contacts", "preferred_language", "TEXT DEFAULT 'en'");
    ensureCol("appointments", "tenant_id", "TEXT NOT NULL DEFAULT 'northline'");
    ensureCol("appointments", "location_id", "TEXT");
    ensureCol("appointments", "provider_id", "TEXT");
    ensureCol("appointments", "reminder_sent_at", "TEXT");
    ensureCol("appointments", "confirm_sent_at", "TEXT");
    ensureCol("appointments", "confirmed_at", "TEXT");
    ensureCol("appointments", "review_sent_at", "TEXT");
    ensureCol("appointments", "external_event_id", "TEXT");
    ensureCol("appointments", "deposit_status", "TEXT");
    ensureCol("appointments", "deposit_url", "TEXT");
    ensureCol("crm_events", "tenant_id", "TEXT NOT NULL DEFAULT 'northline'");
    ensureCol("sessions", "tenant_id", "TEXT NOT NULL DEFAULT 'northline'");
    ensureCol("audit_log", "tenant_id", "TEXT NOT NULL DEFAULT 'northline'");
    database.exec("COMMIT;");
  } catch (err) {
    database.exec("ROLLBACK;");
    throw err;
  }
}

export function getDb(): DatabaseSync {
  if (db) return db;

  const dbPath = resolvePath(getEnv().DATABASE_PATH);
  mkdirSync(path.dirname(dbPath), { recursive: true });

  db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  const schemaPath = path.resolve(process.cwd(), "src/db/schema.sql");
  const schema = readFileSync(schemaPath, "utf8");
  db.exec(schema);
  migrate(db);

  logger.info("database ready", { path: dbPath });
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
    logger.info("database closed");
  }
}

export function openMemoryDb(): DatabaseSync {
  const mem = new DatabaseSync(":memory:");
  mem.exec("PRAGMA foreign_keys = ON;");
  const schemaPath = path.resolve(process.cwd(), "src/db/schema.sql");
  const schema = readFileSync(schemaPath, "utf8");
  mem.exec(schema);
  migrate(mem);
  db = mem;
  return mem;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return `${prefix}_${rand}`;
}

export function digitsOnly(phone: string): string {
  const d = phone.replace(/\D/g, "");
  // Prefer last 10 digits for North American numbers; keep full for shorter local codes
  if (d.length >= 10) return d.slice(-10);
  return d;
}
