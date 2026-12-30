import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { getEnv, resolvePath } from "../config/env.js";
import { logger } from "../lib/logger.js";

let db: DatabaseSync | null = null;

function migrate(database: DatabaseSync): void {
  const tableExists = (table: string) =>
    Boolean(
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table)
    );

  const cols = (table: string) =>
    (
      database.prepare(`PRAGMA table_info(${table})`).all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);

  const ensureCol = (table: string, col: string, defSql: string) => {
    // New tables are created by schema.sql; only alter legacy tables here.
    if (tableExists(table) && !cols(table).includes(col)) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
    }
  };

  // Run before schema.sql so indexes referencing newly added tenant/location
  // columns can be created safely on databases from older application versions.
  // A failure must surface, and all legacy-column additions must be atomic.
  database.exec("BEGIN IMMEDIATE;");
  try {
    for (const table of [
      "contacts",
      "appointments",
      "waitlist",
      "intake_records",
      "call_transcripts",
      "tickets",
      "faq_entries",
      "outbound_webhooks",
      "api_keys",
      "crm_events",
      "sessions",
      "audit_log",
      "job_runs",
      "outbound_campaigns",
      "outbound_calls",
    ]) {
      ensureCol(table, "tenant_id", "TEXT NOT NULL DEFAULT 'northline'");
    }
    ensureCol("contacts", "preferred_language", "TEXT DEFAULT 'en'");
    ensureCol("appointments", "location_id", "TEXT");
    ensureCol("appointments", "provider_id", "TEXT");
    ensureCol("appointments", "reminder_sent_at", "TEXT");
    ensureCol("appointments", "confirm_sent_at", "TEXT");
    ensureCol("appointments", "confirmed_at", "TEXT");
    ensureCol("appointments", "review_sent_at", "TEXT");
    ensureCol("appointments", "external_event_id", "TEXT");
    ensureCol("appointments", "deposit_status", "TEXT");
    ensureCol("appointments", "deposit_url", "TEXT");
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
  migrate(db);
  const schema = readFileSync(schemaPath, "utf8");
  db.exec(schema);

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
  migrate(mem);
  const schema = readFileSync(schemaPath, "utf8");
  mem.exec(schema);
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
