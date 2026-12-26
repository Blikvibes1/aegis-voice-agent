import { getDb, nowIso, newId, digitsOnly } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

export type Contact = {
  id: string;
  tenant_id: string;
  phone: string;
  phone_digits: string;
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
  tags: string;
  fields: string;
  lead_score: number | null;
  created_at: string;
  updated_at: string;
};

function mapRow(r: ContactRow): Contact {
  return {
    id: r.id,
    tenant_id: r.tenant_id,
    phone: r.phone,
    phone_digits: r.phone_digits,
    name: r.name,
    email: r.email,
    tags: JSON.parse(r.tags) as string[],
    fields: JSON.parse(r.fields) as Record<string, string>,
    lead_score: r.lead_score,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function findContactByPhone(phone: string): Contact | null {
  const d = digitsOnly(phone);
  if (!d) return null;
  const row = getDb()
    .prepare(
      "SELECT * FROM contacts WHERE tenant_id = ? AND phone_digits = ?"
    )
    .get(getTenantId(), d) as ContactRow | undefined;
  return row ? mapRow(row) : null;
}

export function findContactByEmail(email: string): Contact | null {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const row = getDb()
    .prepare("SELECT * FROM contacts WHERE tenant_id = ? AND LOWER(email) = ?")
    .get(getTenantId(), normalized) as ContactRow | undefined;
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
    const email = input.email ?? existing.email;

    getDb()
      .prepare(
        `UPDATE contacts
         SET name = ?, email = ?, tags = ?, fields = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ?`
      )
      .run(
        input.name,
        email,
        JSON.stringify(tags),
        JSON.stringify(fields),
        ts,
        existing.id,
        tenant
      );

    return findContactById(existing.id)!;
  }

  const id = newId("ctc");
  const digits = digitsOnly(input.phone);
  getDb()
    .prepare(
      `INSERT INTO contacts
       (id, tenant_id, phone, phone_digits, name, email, tags, fields, lead_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    )
    .run(
      id,
      tenant,
      input.phone,
      digits,
      input.name,
      input.email ?? null,
      JSON.stringify(input.tags ?? []),
      JSON.stringify(input.fields ?? {}),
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
  getDb()
    .prepare(
      "UPDATE contacts SET fields = ?, updated_at = ? WHERE id = ? AND tenant_id = ?"
    )
    .run(JSON.stringify(merged), ts, contactId, getTenantId());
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
