import { getDb, nowIso, newId, digitsOnly } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type Contact = {
  id: string;
  tenant_id: string;
  phone: string;
  name: string;
  email: string | null;
  tags: string[];
  fields: Record<string, string>;
  lead_score: number | null;
  created_at: string;
  updated_at: string;
};

type ContactRow = {
  id: string;
  tenant_id: string;
  phone: string;
  phone_digits: string;
  name: string;
  email: string | null;
  email_lookup: string | null;
  tags: string;
  fields: string;
  lead_score: number | null;
  created_at: string;
  updated_at: string;
};

function aad(column: string, id: string): string { return `contacts.${column}:${id}`; }

function mapRow(r: ContactRow): Contact {
  const encryption = optionalFieldEncryptionFromEnv();
  const read = (column: string, value: string | null) => value === null ? null : encryption ? encryption.decrypt(value, aad(column, r.id)) : value;
  const phone = read("phone", r.phone)!;
  const name = read("name", r.name)!;
  const email = read("email", r.email);
  const tags = read("tags", r.tags)!;
  const fields = read("fields", r.fields)!;
  return {
    id: r.id,
    tenant_id: r.tenant_id,
    phone,
    name,
    email,
    tags: JSON.parse(tags) as string[],
    fields: JSON.parse(fields) as Record<string, string>,
    lead_score: r.lead_score,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function findContactByPhone(phone: string): Contact | null {
  const encryption = optionalFieldEncryptionFromEnv();
  const d = digitsOnly(phone);
  if (!d) return null;
  const lookup = encryption ? encryption.blindIndex(`${getTenantId()}:${d}`) : d;
  const row = getDb()
    .prepare(
      "SELECT * FROM contacts WHERE tenant_id = ? AND phone_digits = ?"
    )
    .get(getTenantId(), lookup) as ContactRow | undefined;
  return row ? mapRow(row) : null;
}

export function findContactByEmail(email: string): Contact | null {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const encryption = optionalFieldEncryptionFromEnv();
  const lookup = encryption ? encryption.blindIndex(`${getTenantId()}:${normalized}`) : normalized;
  const row = getDb()
    .prepare("SELECT * FROM contacts WHERE tenant_id = ? AND email_lookup = ?")
    .get(getTenantId(), lookup) as ContactRow | undefined;
  return row ? mapRow(row) : null;
}

export function findContactById(id: string): Contact | null {
  const row = getDb()
    .prepare("SELECT * FROM contacts WHERE id = ? AND tenant_id = ?")
    .get(id, getTenantId()) as ContactRow | undefined;
  return row ? mapRow(row) : null;
}

export function upsertContact(input: {
  phone: string;
  name: string;
  email?: string;
  tags?: string[];
  fields?: Record<string, string>;
}): Contact {
  const existing = findContactByPhone(input.phone);
  const ts = nowIso();
  const tenant = getTenantId();

  if (existing) {
    const tags = input.tags
      ? [...new Set([...existing.tags, ...input.tags])]
      : existing.tags;
    const fields = input.fields
      ? { ...existing.fields, ...input.fields }
      : existing.fields;
    const encryption = optionalFieldEncryptionFromEnv();
    const email = input.email?.trim().toLowerCase() ?? existing.email;
    const emailLookup = email ? (encryption ? encryption.blindIndex(`${tenant}:${email}`) : email) : null;
    const stored = (column: string, value: string | null) => value === null ? null : encryption ? encryption.encrypt(value, aad(column, existing.id)) : value;

    getDb()
      .prepare(
        `UPDATE contacts
         SET name = ?, email = ?, email_lookup = ?, tags = ?, fields = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ?`
      )
      .run(
        stored("name", input.name)!,
        stored("email", email),
        emailLookup,
        stored("tags", JSON.stringify(tags))!,
        stored("fields", JSON.stringify(fields))!,
        ts,
        existing.id,
        tenant
      );

    return findContactById(existing.id)!;
  }

  const id = newId("ctc");
  const encryption = optionalFieldEncryptionFromEnv();
  const digits = digitsOnly(input.phone);
  const phoneLookup = encryption ? encryption.blindIndex(`${tenant}:${digits}`) : digits;
  const email = input.email?.trim().toLowerCase() ?? null;
  const emailLookup = email ? (encryption ? encryption.blindIndex(`${tenant}:${email}`) : email) : null;
  const stored = (column: string, value: string | null) => value === null ? null : encryption ? encryption.encrypt(value, aad(column, id)) : value;
  getDb()
    .prepare(
      `INSERT INTO contacts
       (id, tenant_id, phone, phone_digits, name, email, email_lookup, tags, fields, lead_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    )
    .run(
      id,
      tenant,
      stored("phone", input.phone)!,
      phoneLookup,
      stored("name", input.name)!,
      stored("email", email),
      emailLookup,
      stored("tags", JSON.stringify(input.tags ?? []))!,
      stored("fields", JSON.stringify(input.fields ?? {}))!,
      ts,
      ts
    );

  return findContactById(id)!;
}

export function setLeadScore(contactId: string, score: number): Contact | null {
  const ts = nowIso();
  getDb()
    .prepare(
      "UPDATE contacts SET lead_score = ?, updated_at = ? WHERE id = ? AND tenant_id = ?"
    )
    .run(score, ts, contactId, getTenantId());
  return findContactById(contactId);
}

export function mergeFields(
  contactId: string,
  fields: Record<string, string>
): Contact | null {
  const c = findContactById(contactId);
  if (!c) return null;
  const ts = nowIso();
  const merged = { ...c.fields, ...fields };
  const encryption = optionalFieldEncryptionFromEnv();
  const stored = JSON.stringify(merged);
  getDb()
    .prepare(
      "UPDATE contacts SET fields = ?, updated_at = ? WHERE id = ? AND tenant_id = ?"
    )
    .run(encryption ? encryption.encrypt(stored, aad("fields", contactId)) : stored, ts, contactId, getTenantId());
  return findContactById(contactId);
}

export function listContacts(limit = 50): Contact[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM contacts WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT ?`
    )
    .all(getTenantId(), Math.min(limit, 200)) as ContactRow[];
  return rows.map(mapRow);
}
