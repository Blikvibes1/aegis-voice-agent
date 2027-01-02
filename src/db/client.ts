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
    ensureCol("contacts", "email_lookup", "TEXT");
    ensureCol("appointments", "contact_phone_lookup", "TEXT");
    ensureCol("waitlist", "contact_phone_lookup", "TEXT");
    // Keep data backfills out of startup/schema migration. In encryption mode,
    // the explicit migration script computes HMAC indexes; even its dry-run
    // must not silently rewrite contact rows.
    const encryptionConfigured = Boolean(getEnv().DATA_ENCRYPTION_KEYS || getEnv().DATA_ENCRYPTION_ACTIVE_KEY_ID || getEnv().DATA_LOOKUP_KEY);
    if (!encryptionConfigured && tableExists("contacts") && cols("contacts").includes("phone_digits") && cols("contacts").includes("phone")) {
      const rows = database.prepare("SELECT id, phone FROM contacts").all() as Array<{ id: string; phone: string }>; 
      const updatePhone = database.prepare("UPDATE contacts SET phone_digits = ? WHERE id = ?");
      for (const row of rows) {
        if (row.phone.startsWith("enc:v1:")) continue;
        const fullDigits = row.phone.replace(/\D/g, "");
        if (fullDigits) updatePhone.run(fullDigits, row.id);
      }
    }
    ensureCol("outbound_webhooks", "next_attempt_at", "TEXT");
    ensureCol("outbound_webhooks", "last_error", "TEXT");
    ensureCol("outbound_webhooks", "locked_at", "TEXT");
    ensureCol("outbound_webhooks", "locked_by", "TEXT");
    ensureCol("caller_verifications", "verified_at", "TEXT");
    ensureCol("caller_verifications", "verified_expires_at", "TEXT");
    ensureCol("appointments", "location_id", "TEXT");
    ensureCol("appointments", "provider_id", "TEXT");
    ensureCol("appointments", "reminder_sent_at", "TEXT");
    ensureCol("appointments", "confirm_sent_at", "TEXT");
    ensureCol("appointments", "confirmed_at", "TEXT");
    ensureCol("appointments", "review_sent_at", "TEXT");
    ensureCol("appointments", "external_event_id", "TEXT");
    ensureCol("appointments", "deposit_status", "TEXT");
    ensureCol("appointments", "deposit_required", "INTEGER NOT NULL DEFAULT 0");
    ensureCol("appointments", "deposit_url", "TEXT");
    ensureCol("appointments", "deposit_session_id", "TEXT");
    ensureCol("appointments", "deposit_paid_at", "TEXT");
    ensureCol("appointments", "deposit_amount_cents", "INTEGER");
    ensureCol("appointments", "deposit_currency", "TEXT");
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
  // Keep the complete international number. Suffix-only storage can merge
  // unrelated contacts from different countries.
  return d;
}
