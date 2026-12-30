import { getDb, closeDb } from "../src/db/client.js";
import { fieldEncryptionFromEnv } from "../src/security/field-encryption.js";

const apply = process.argv.includes("--apply");
const batchArg = process.argv.find((arg) => arg.startsWith("--batch-size="));
const batchSize = batchArg ? Number(batchArg.slice("--batch-size=".length)) : 500;
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 5000) {
  throw new Error("batch_size_must_be_between_1_and_5000");
}
if (apply && !process.argv.includes("--backup-confirmed")) {
  throw new Error("refusing_to_apply_without_--backup-confirmed");
}

const encryption = fieldEncryptionFromEnv();
const db = getDb();
const encrypted = (value: string, aad: string): string => {
  if (value.startsWith("enc:v1:")) {
    encryption.decrypt(value, aad); // authenticate existing envelopes before skipping
    return value;
  }
  return encryption.encrypt(value, aad);
};
const plaintext = (value: string | null, aad: string): string | null => {
  if (value === null) return null;
  return value.startsWith("enc:v1:") ? encryption.decrypt(value, aad) : value;
};

let cursor = "";
let scanned = 0;
let changed = 0;
try {
  while (true) {
    const rows = db.prepare(
      "SELECT id, phone, phone_digits, name, email, email_lookup, tags, fields FROM contacts WHERE id > ? ORDER BY id LIMIT ?"
    ).all(cursor, batchSize) as Array<{
      id: string; phone: string; phone_digits: string; name: string;
      email: string | null; email_lookup: string | null; tags: string; fields: string;
    }>;
    if (rows.length === 0) break;
    if (apply) db.exec("BEGIN IMMEDIATE;");
    try {
      const update = db.prepare(
        "UPDATE contacts SET phone = ?, phone_digits = ?, name = ?, email = ?, email_lookup = ?, tags = ?, fields = ? WHERE id = ?"
      );
      for (const row of rows) {
        const phonePlain = plaintext(row.phone, `contacts.phone:${row.id}`)!;
        const emailPlain = plaintext(row.email, `contacts.email:${row.id}`);
        const phoneDigits = phonePlain.replace(/[^0-9]/g, "");
        const emailNormalized = emailPlain?.trim().toLowerCase() ?? null;
        const expectedPhoneLookup = encryption.blindIndex(phoneDigits);
        const expectedEmailLookup = emailNormalized === null ? null : encryption.blindIndex(emailNormalized);
        const needsWork = !row.phone.startsWith("enc:v1:") ||
          row.phone_digits !== expectedPhoneLookup ||
          !row.name.startsWith("enc:v1:") ||
          (row.email !== null && !row.email.startsWith("enc:v1:")) ||
          row.email_lookup !== expectedEmailLookup ||
          !row.tags.startsWith("enc:v1:") ||
          !row.fields.startsWith("enc:v1:");
        if (needsWork) changed++;
        if (apply) {
          update.run(
            encrypted(phonePlain, `contacts.phone:${row.id}`),
            encryption.blindIndex(phoneDigits),
            encrypted(plaintext(row.name, `contacts.name:${row.id}`)!, `contacts.name:${row.id}`),
            emailPlain === null ? null : encrypted(emailPlain, `contacts.email:${row.id}`),
            emailNormalized === null ? null : encryption.blindIndex(emailNormalized),
            encrypted(plaintext(row.tags, `contacts.tags:${row.id}`)!, `contacts.tags:${row.id}`),
            encrypted(plaintext(row.fields, `contacts.fields:${row.id}`)!, `contacts.fields:${row.id}`),
            row.id
          );
        }
      }
      if (apply) db.exec("COMMIT;");
    } catch (error) {
      if (apply) db.exec("ROLLBACK;");
      throw error;
    }
    scanned += rows.length;
    cursor = rows[rows.length - 1]!.id;
  }
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", scanned, rows_needing_migration: changed, batch_size: batchSize }));
  if (!apply) console.log("No rows were modified. Re-run with --apply --backup-confirmed only after taking and verifying a database backup.");
} finally {
  closeDb();
}
