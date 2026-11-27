import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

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
      input.payer_name ?? null,
      input.member_id ?? null,
      input.group_number ?? null,
      input.reason_for_visit ?? null,
      input.allergies ?? null,
      input.medications ?? null,
      input.consent_recorded ? 1 : 0,
      JSON.stringify(input.raw_fields ?? {}),
      ts,
      ts
    );
  return getDb()
    .prepare("SELECT * FROM intake_records WHERE id = ?")
    .get(id) as IntakeRecord;
}

export function listIntakeForContact(contactId: string): IntakeRecord[] {
  return getDb()
    .prepare(
      `SELECT * FROM intake_records WHERE tenant_id = ? AND contact_id = ?
       ORDER BY created_at DESC LIMIT 20`
    )
    .all(getTenantId(), contactId) as IntakeRecord[];
}
