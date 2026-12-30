import { getDb, nowIso, newId, digitsOnly } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type WaitlistStatus =
  | "active"
  | "offered"
  | "booked"
  | "expired"
  | "canceled";

export type WaitlistEntry = {
  id: string;
  tenant_id: string;
  contact_id: string | null;
  contact_name: string;
  contact_phone: string;
  contact_email: string | null;
  service_id: string;
  location_id: string | null;
  preferred_window_start: string | null;
  preferred_window_end: string | null;
  notes: string | null;
  status: WaitlistStatus;
  offered_at: string | null;
  created_at: string;
  updated_at: string;
};

type Row = WaitlistEntry & { contact_phone_lookup?: string | null };

function aad(column: string, id: string): string { return `waitlist.${column}:${id}`; }

function map(r: Row): WaitlistEntry {
  const encryption = optionalFieldEncryptionFromEnv();
  const read = (column: string, value: string | null) => value === null ? null : encryption ? encryption.decrypt(value, aad(column, r.id)) : value;
  const publicRow = { ...r };
  delete publicRow.contact_phone_lookup;
  return {
    ...publicRow,
    contact_name: read("contact_name", r.contact_name)!,
    contact_phone: read("contact_phone", r.contact_phone)!,
    contact_email: read("contact_email", r.contact_email),
    notes: read("notes", r.notes),
  };
}

export function addToWaitlist(input: {
  contact_id?: string;
  contact_name: string;
  contact_phone: string;
  contact_email?: string;
  service_id: string;
  location_id?: string;
  preferred_window_start?: string;
  preferred_window_end?: string;
  notes?: string;
}): WaitlistEntry {
  const id = newId("wl");
  const ts = nowIso();
  const tenant = getTenantId();
  const encryption = optionalFieldEncryptionFromEnv();
  const phoneDigits = digitsOnly(input.contact_phone);
  const phoneLookup = encryption ? encryption.blindIndex(`${tenant}:${phoneDigits}`) : phoneDigits;
  const stored = (column: string, value: string | null) => value === null ? null : encryption ? encryption.encrypt(value, aad(column, id)) : value;
  getDb()
    .prepare(
      `INSERT INTO waitlist
       (id, tenant_id, contact_id, contact_name, contact_phone, contact_phone_lookup, contact_email,
        service_id, location_id, preferred_window_start, preferred_window_end,
        notes, status, offered_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`
    )
    .run(
      id,
      tenant,
      input.contact_id ?? null,
      stored("contact_name", input.contact_name)!,
      stored("contact_phone", input.contact_phone)!,
      phoneLookup,
      stored("contact_email", input.contact_email ?? null),
      input.service_id,
      input.location_id ?? null,
      input.preferred_window_start ?? null,
      input.preferred_window_end ?? null,
      stored("notes", input.notes ?? null),
      ts,
      ts
    );
  return findWaitlistById(id)!;
}

export function findWaitlistById(id: string): WaitlistEntry | null {
  const row = getDb()
    .prepare("SELECT * FROM waitlist WHERE id = ? AND tenant_id = ?")
    .get(id, getTenantId()) as Row | undefined;
  return row ? map(row) : null;
}

export function listActiveWaitlist(opts?: {
  service_id?: string;
  location_id?: string;
  limit?: number;
}): WaitlistEntry[] {
  let sql = `SELECT * FROM waitlist WHERE tenant_id = ? AND status = 'active'`;
  const args: unknown[] = [getTenantId()];
  if (opts?.service_id) {
    sql += ` AND service_id = ?`;
    args.push(opts.service_id);
  }
  if (opts?.location_id) {
    sql += ` AND (location_id IS NULL OR location_id = ?)`;
    args.push(opts.location_id);
  }
  sql += ` ORDER BY created_at ASC LIMIT ?`;
  args.push(opts?.limit ?? 50);
  return (getDb().prepare(sql).all(...(args as never[])) as Row[]).map(map);
}

export function findOfferedWaitlistByPhone(phone: string): WaitlistEntry | null {
  const digits = digitsOnly(phone);
  if (digits.length < 7) return null;
  const encryption = optionalFieldEncryptionFromEnv();
  const lookup = encryption ? encryption.blindIndex(`${getTenantId()}:${digits}`) : digits;
  const rows = getDb()
    .prepare(
      `SELECT * FROM waitlist
       WHERE tenant_id = ? AND status = 'offered' AND contact_phone_lookup = ?
       ORDER BY offered_at DESC`
    )
    .all(getTenantId(), lookup) as Row[];
  return rows[0] ? map(rows[0]) : null;
}

export function markWaitlistOffered(id: string): boolean {
  const result = getDb()
    .prepare(
      `UPDATE waitlist SET status = 'offered', offered_at = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'active'`
    )
    .run(nowIso(), nowIso(), id, getTenantId());
  return Number(result.changes) > 0;
}

export function resetWaitlistOffer(id: string): void {
  getDb()
    .prepare(
      `UPDATE waitlist SET status = 'active', offered_at = NULL, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'offered'`
    )
    .run(nowIso(), id, getTenantId());
}

export function markWaitlistBooked(id: string): boolean {
  const result = getDb()
    .prepare(
      `UPDATE waitlist SET status = 'booked', updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'offered'`
    )
    .run(nowIso(), id, getTenantId());
  return Number(result.changes) > 0;
}

export function cancelWaitlist(id: string): WaitlistEntry | null {
  const result = getDb()
    .prepare(
      `UPDATE waitlist SET status = 'canceled', updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status IN ('active', 'offered')`
    )
    .run(nowIso(), id, getTenantId());
  return Number(result.changes) > 0 ? findWaitlistById(id) : null;
}
