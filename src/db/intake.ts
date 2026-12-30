import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type IntakeRecord = {
  id: string;
  tenant_id: string;
  contact_id: string | null;
  appointment_id: string | null;
  payer_name: string | null;
  member_id: string | null;
  group_number: string | null;
  reason_for_visit: string | null;
  allergies: string | null;
  medications: string | null;
  consent_recorded: number;
  raw_fields: string;
  created_at: string;
  updated_at: string;
};

type IntakeRow = IntakeRecord;

function aad(column: string, id: string): string { return `intake_records.${column}:${id}`; }

function mapRow(row: IntakeRow): IntakeRecord {
  const encryption = optionalFieldEncryptionFromEnv();
  const read = (column: string, value: string | null) => value === null ? null : encryption ? encryption.decrypt(value, aad(column, row.id)) : value;
  return {
    ...row,
    payer_name: read("payer_name", row.payer_name),
    member_id: read("member_id", row.member_id),
    group_number: read("group_number", row.group_number),
    reason_for_visit: read("reason_for_visit", row.reason_for_visit),
    allergies: read("allergies", row.allergies),
    medications: read("medications", row.medications),
    raw_fields: read("raw_fields", row.raw_fields)!,
  };
}

function stored(column: string, id: string, value: string | null): string | null {
  if (value === null) return null;
  const encryption = optionalFieldEncryptionFromEnv();
  return encryption ? encryption.encrypt(value, aad(column, id)) : value;
}
export function saveIntake(input: {
  contact_id?: string;
  appointment_id?: string;
  payer_name?: string;
  member_id?: string;
  group_number?: string;
  reason_for_visit?: string;
  allergies?: string;
  medications?: string;
  consent_recorded?: boolean;
  raw_fields?: Record<string, string>;
}): IntakeRecord {
  const id = newId("int");
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO intake_records
       (id, tenant_id, contact_id, appointment_id, payer_name, member_id, group_number,
        reason_for_visit, allergies, medications, consent_recorded, raw_fields, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      getTenantId(),
      input.contact_id ?? null,
      input.appointment_id ?? null,
      stored("payer_name", id, input.payer_name ?? null),
      stored("member_id", id, input.member_id ?? null),
      stored("group_number", id, input.group_number ?? null),
      stored("reason_for_visit", id, input.reason_for_visit ?? null),
      stored("allergies", id, input.allergies ?? null),
      stored("medications", id, input.medications ?? null),
      input.consent_recorded ? 1 : 0,
      stored("raw_fields", id, JSON.stringify(input.raw_fields ?? {}))!,
      ts,
      ts
    );
  return mapRow(getDb().prepare("SELECT * FROM intake_records WHERE id = ?").get(id) as IntakeRow);
}

export function listIntakeForContact(contactId: string): IntakeRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM intake_records WHERE tenant_id = ? AND contact_id = ?
       ORDER BY created_at DESC LIMIT 20`
    )
    .all(getTenantId(), contactId) as IntakeRow[];
  return rows.map(mapRow);
}
