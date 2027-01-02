import { getDb, nowIso, newId } from "./client.js";
import { findContactById } from "./contacts.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type CrmEvent = {
  id: string;
  tenant_id: string;
  contact_id: string;
  outcome: string;
  summary: string;
  next_action: string | null;
  created_at: string;
};

type CrmEventRow = CrmEvent;

function aad(column: string, id: string): string { return `crm_events.${column}:${id}`; }

function mapRow(row: CrmEventRow): CrmEvent {
  const encryption = optionalFieldEncryptionFromEnv();
  const read = (column: string, value: string | null) => value === null ? null : encryption ? encryption.decrypt(value, aad(column, row.id)) : value;
  return { ...row, outcome: read("outcome", row.outcome)!, summary: read("summary", row.summary)!, next_action: read("next_action", row.next_action) };
}

function stored(column: string, id: string, value: string | null): string | null {
  if (value === null) return null;
  const encryption = optionalFieldEncryptionFromEnv();
  return encryption ? encryption.encrypt(value, aad(column, id)) : value;
}
export function recordCrmEvent(input: {
  contact_id: string;
  outcome: string;
  summary: string;
  next_action?: string;
}): CrmEvent {
  const contact = findContactById(input.contact_id);
  if (!contact) {
    throw new Error("contact_not_found");
  }
  const id = newId("evt");
  const ts = nowIso();
  const tenant = getTenantId();
  getDb()
    .prepare(
      `INSERT INTO crm_events (id, tenant_id, contact_id, outcome, summary, next_action, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      tenant,
      input.contact_id,
      stored("outcome", id, input.outcome)!,
      stored("summary", id, input.summary.slice(0, 600))!,
      stored("next_action", id, input.next_action ?? null),
      ts
    );

  return {
    id,
    tenant_id: tenant,
    contact_id: input.contact_id,
    outcome: input.outcome,
    summary: input.summary.slice(0, 600),
    next_action: input.next_action ?? null,
    created_at: ts,
  };
}

export function listEventsForContact(contactId: string): CrmEvent[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM crm_events WHERE tenant_id = ? AND contact_id = ? ORDER BY created_at DESC`
    )
    .all(getTenantId(), contactId) as CrmEventRow[];
  return rows.map(mapRow);
}
