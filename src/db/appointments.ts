import { getDb, nowIso, newId, digitsOnly } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type AppointmentStatus = "booked" | "canceled" | "completed" | "no_show" | "confirmed";

export type Appointment = {
  id: string;
  tenant_id: string;
  service_id: string;
  start_iso: string;
  end_iso: string;
  contact_id: string | null;
  contact_name: string;
  contact_phone: string;
  contact_email: string | null;
  notes: string | null;
  status: AppointmentStatus;
  reminder_sent_at: string | null;
  external_event_id: string | null;
  location_id: string | null;
  provider_id: string | null;
  confirm_sent_at: string | null;
  confirmed_at: string | null;
  review_sent_at: string | null;
  deposit_status: string | null;
  deposit_required: boolean;
  deposit_url: string | null;
  deposit_session_id: string | null;
  deposit_paid_at: string | null;
  deposit_amount_cents: number | null;
  deposit_currency: string | null;
  created_at: string;
  updated_at: string;
};

type ApptRow = Omit<Appointment, "deposit_required"> & { deposit_required?: number | boolean | null; contact_phone_lookup?: string | null };

function aad(column: string, id: string): string { return `appointments.${column}:${id}`; }

function mapRow(r: ApptRow): Appointment {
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
    deposit_required: Boolean(r.deposit_required),
    deposit_url: read("deposit_url", r.deposit_url),
    deposit_session_id: r.deposit_session_id ?? null,
    deposit_paid_at: r.deposit_paid_at ?? null,
    deposit_amount_cents: r.deposit_amount_cents ?? null,
    deposit_currency: r.deposit_currency ?? null,
    contact_id: r.contact_id ?? null,
    reminder_sent_at: r.reminder_sent_at ?? null,
    external_event_id: r.external_event_id ?? null,
    location_id: r.location_id ?? null,
    provider_id: r.provider_id ?? null,
    confirm_sent_at: r.confirm_sent_at ?? null,
    confirmed_at: r.confirmed_at ?? null,
    review_sent_at: r.review_sent_at ?? null,
    deposit_status: r.deposit_status ?? null,
  };
}

function overlaps(
  aStart: string,
  aEnd: string,
  bStart: string,
  bEnd: string
): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function findAppointmentById(id: string): Appointment | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM appointments WHERE id = ? AND tenant_id = ?"
    )
    .get(id, getTenantId()) as ApptRow | undefined;
  return row ? mapRow(row) : null;
}

export function listBookedInRange(
  windowStart: string,
  windowEnd: string,
  resource?: { location_id?: string; provider_id?: string }
): Appointment[] {
  let sql = `SELECT * FROM appointments
       WHERE tenant_id = ?
         AND status IN ('booked', 'confirmed')
         AND start_iso < ?
         AND end_iso > ?`;
  const args: unknown[] = [getTenantId(), windowEnd, windowStart];
  if (resource?.location_id) {
    sql += " AND (location_id = ? OR location_id IS NULL)";
    args.push(resource.location_id);
  }
  if (resource?.provider_id) {
    sql += " AND (provider_id = ? OR provider_id IS NULL)";
    args.push(resource.provider_id);
  }
  const rows = getDb().prepare(sql).all(...(args as never[])) as ApptRow[];
  return rows.map(mapRow);
}

export function hasConflict(
  startIso: string,
  endIso: string,
  excludeId?: string,
  resource?: { location_id?: string; provider_id?: string }
): boolean {
  const booked = listBookedInRange(startIso, endIso, resource);
  return booked.some(
    (a) =>
      a.id !== excludeId && overlaps(startIso, endIso, a.start_iso, a.end_iso)
  );
}

export function createAppointment(input: {
  service_id: string;
  start_iso: string;
  end_iso: string;
  contact_id?: string;
  contact_name: string;
  contact_phone: string;
  contact_email?: string;
  notes?: string;
  location_id?: string;
  provider_id?: string;
  deposit_required?: boolean;
}): Appointment {
  const database = getDb();
  // Serialize the conflict check and insert across processes. Without an
  // immediate write lock, two callers can both observe a free slot and book it.
  database.exec("BEGIN IMMEDIATE;");
  try {
    if (hasConflict(input.start_iso, input.end_iso, undefined, input)) {
      throw new ConflictError("slot_taken");
    }

    const id = newId("apt");
    const ts = nowIso();
    const tenant = getTenantId();
    const encryption = optionalFieldEncryptionFromEnv();
    const phoneDigits = digitsOnly(input.contact_phone);
    const phoneLookup = encryption ? encryption.blindIndex(`${tenant}:${phoneDigits}`) : phoneDigits;
    const stored = (column: string, value: string | null) => value === null ? null : encryption ? encryption.encrypt(value, aad(column, id)) : value;
    database
      .prepare(
        `INSERT INTO appointments
         (id, tenant_id, service_id, start_iso, end_iso, contact_id, contact_name, contact_phone, contact_phone_lookup,
          contact_email, notes, location_id, provider_id, deposit_required, status, reminder_sent_at, external_event_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'booked', NULL, NULL, ?, ?)`
      )
      .run(
        id,
        tenant,
        input.service_id,
        input.start_iso,
        input.end_iso,
        input.contact_id ?? null,
        stored("contact_name", input.contact_name)!,
        stored("contact_phone", input.contact_phone)!,
        phoneLookup,
        stored("contact_email", input.contact_email ?? null),
        stored("notes", input.notes ?? null),
        input.location_id ?? null,
        input.provider_id ?? null,
        input.deposit_required ? 1 : 0,
        ts,
        ts
      );

    const created = findAppointmentById(id);
    if (!created) throw new Error("appointment_insert_not_visible");
    database.exec("COMMIT;");
    return created;
  } catch (err) {
    database.exec("ROLLBACK;");
    throw err;
  }
}

export function lookupByPhone(
  phone: string,
  opts?: { near_date?: string }
): Appointment[] {
  const digits = digitsOnly(phone);
  if (digits.length < 7) return [];
  const encryption = optionalFieldEncryptionFromEnv();
  const lookup = encryption ? encryption.blindIndex(`${getTenantId()}:${digits}`) : digits;
  const rows = getDb()
    .prepare(
      `SELECT * FROM appointments
       WHERE tenant_id = ?
         AND status IN ('booked', 'confirmed')
         AND contact_phone_lookup = ?
       ORDER BY start_iso ASC`
    )
    .all(getTenantId(), lookup) as ApptRow[];
  let list = rows.map(mapRow);
  if (opts?.near_date) {
    const target = new Date(opts.near_date).getTime();
    list = list.sort(
      (a, b) =>
        Math.abs(new Date(a.start_iso).getTime() - target) -
        Math.abs(new Date(b.start_iso).getTime() - target)
    );
  }
  return list;
}

export function reschedule(
  appointmentId: string,
  newStartIso: string,
  newEndIso: string
): Appointment {
  const database = getDb();
  database.exec("BEGIN IMMEDIATE;");
  try {
    const appt = findAppointmentById(appointmentId);
    if (!appt || !["booked", "confirmed"].includes(appt.status)) {
      throw new NotFoundError("appointment_not_found");
    }
    if (hasConflict(newStartIso, newEndIso, appointmentId, { location_id: appt.location_id ?? undefined, provider_id: appt.provider_id ?? undefined })) {
      throw new ConflictError("slot_taken");
    }
    const ts = nowIso();
    const update = database
      .prepare(
        `UPDATE appointments
         SET start_iso = ?, end_iso = ?, reminder_sent_at = NULL, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND status IN ('booked', 'confirmed')`
      )
      .run(newStartIso, newEndIso, ts, appointmentId, getTenantId());
    if (Number(update.changes) !== 1) throw new NotFoundError("appointment_not_found");
    const updated = findAppointmentById(appointmentId);
    if (!updated) throw new NotFoundError("appointment_not_found");
    database.exec("COMMIT;");
    return updated;
  } catch (err) {
    database.exec("ROLLBACK;");
    throw err;
  }
}

export function cancel(appointmentId: string, _reason?: string): Appointment {
  const appt = findAppointmentById(appointmentId);
  if (!appt || !["booked", "confirmed"].includes(appt.status)) {
    throw new NotFoundError("appointment_not_found");
  }
  const ts = nowIso();
  getDb()
    .prepare(
      `UPDATE appointments SET status = 'canceled', updated_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('booked', 'confirmed')`
    )
    .run(ts, appointmentId, getTenantId());
  return findAppointmentById(appointmentId)!;
}

export function listAppointments(opts?: {
  status?: string;
  from?: string;
  to?: string;
  limit?: number;
}): Appointment[] {
  const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 50), 1), 200);
  let sql = `SELECT * FROM appointments WHERE tenant_id = ?`;
  const args: unknown[] = [getTenantId()];
  if (opts?.status) {
    sql += ` AND status = ?`;
    args.push(opts.status);
  }
  if (opts?.from) {
    sql += ` AND start_iso >= ?`;
    args.push(opts.from);
  }
  if (opts?.to) {
    sql += ` AND start_iso <= ?`;
    args.push(opts.to);
  }
  sql += ` ORDER BY start_iso ASC LIMIT ?`;
  args.push(limit);
  const rows = getDb().prepare(sql).all(...(args as never[])) as ApptRow[];
  return rows.map(mapRow);
}

/** Booked appointments in [from, to] that have not received a reminder */
export function listDueReminders(fromIso: string, toIso: string): Appointment[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM appointments
       WHERE tenant_id = ?
         AND status IN ('booked', 'confirmed')
         AND reminder_sent_at IS NULL
         AND (deposit_required = 0 OR deposit_status = 'paid')
         AND start_iso >= ?
         AND start_iso <= ?
       ORDER BY start_iso ASC`
    )
    .all(getTenantId(), fromIso, toIso) as ApptRow[];
  return rows.map(mapRow);
}

export function markReminderSent(appointmentId: string): void {
  getDb()
    .prepare(
      `UPDATE appointments SET reminder_sent_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`
    )
    .run(nowIso(), nowIso(), appointmentId, getTenantId());
}

export function markNoShow(appointmentId: string): Appointment {
  const appt = findAppointmentById(appointmentId);
  if (!appt || !["booked", "confirmed"].includes(appt.status)) {
    throw new NotFoundError("appointment_not_found");
  }
  getDb()
    .prepare(
      `UPDATE appointments SET status = 'no_show', updated_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('booked', 'confirmed')`
    )
    .run(nowIso(), appointmentId, getTenantId());
  return findAppointmentById(appointmentId)!;
}

/** Past booked appointments that should be marked no-show */
export function listStaleBooked(beforeIso: string): Appointment[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM appointments
       WHERE tenant_id = ?
         AND status IN ('booked', 'confirmed')
         AND (deposit_required = 0 OR deposit_status = 'paid')
         AND end_iso < ?
       ORDER BY end_iso ASC
       LIMIT 100`
    )
    .all(getTenantId(), beforeIso) as ApptRow[];
  return rows.map(mapRow);
}


export function listUnpaidDepositAppointments(limit = 100): Appointment[] {
  const rows = getDb().prepare(
    `SELECT * FROM appointments
      WHERE tenant_id = ?
        AND status IN ('booked', 'confirmed')
        AND deposit_required = 1
        AND deposit_status IN ('failed', 'expired')
      ORDER BY updated_at ASC
      LIMIT ?`
  ).all(getTenantId(), Math.min(Math.max(Math.floor(limit), 1), 200)) as ApptRow[];
  return rows.map(mapRow);
}

export function setExternalEventId(appointmentId: string, eventId: string | null): void {
  getDb()
    .prepare(
      `UPDATE appointments SET external_event_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`
    )
    .run(eventId, nowIso(), appointmentId, getTenantId());
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}


export function markConfirmed(appointmentId: string): Appointment {
  const appt = findAppointmentById(appointmentId);
  if (!appt) throw new NotFoundError("appointment_not_found");
  if (appt.deposit_required && appt.deposit_status !== "paid") {
    throw new Error("deposit_not_paid");
  }
  getDb()
    .prepare(
      `UPDATE appointments SET status = 'confirmed', confirmed_at = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    )
    .run(nowIso(), nowIso(), appointmentId, getTenantId());
  return findAppointmentById(appointmentId)!;
}

export function markConfirmSent(appointmentId: string): void {
  getDb()
    .prepare(
      `UPDATE appointments SET confirm_sent_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`
    )
    .run(nowIso(), nowIso(), appointmentId, getTenantId());
}

export function markReviewSent(appointmentId: string): void {
  getDb()
    .prepare(
      `UPDATE appointments SET review_sent_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`
    )
    .run(nowIso(), nowIso(), appointmentId, getTenantId());
}

export function markDepositExpiredIfPending(appointmentId: string, sessionId: string): boolean {
  const result = getDb().prepare(
    `UPDATE appointments
        SET deposit_status = 'expired', updated_at = ?
      WHERE id = ? AND tenant_id = ? AND deposit_session_id = ? AND deposit_status = 'pending'`
  ).run(nowIso(), appointmentId, getTenantId(), sessionId);
  return Number(result.changes) === 1;
}

export function setDepositInfo(
  appointmentId: string,
  status: string,
  url: string | null,
  details?: { session_id?: string; amount_cents?: number; currency?: string; required?: boolean }
): void {
  const encryption = optionalFieldEncryptionFromEnv();
  const storedUrl = url === null ? null : encryption ? encryption.encrypt(url, aad("deposit_url", appointmentId)) : url;
  getDb()
    .prepare(
      `UPDATE appointments SET
         deposit_status = ?,
         deposit_required = COALESCE(?, deposit_required),
         deposit_url = ?,
         deposit_session_id = COALESCE(?, deposit_session_id),
         deposit_amount_cents = COALESCE(?, deposit_amount_cents),
         deposit_currency = COALESCE(?, deposit_currency),
         updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    )
    .run(
      status,
      details?.required === undefined ? null : (details.required ? 1 : 0),
      storedUrl,
      details?.session_id ?? null,
      details?.amount_cents ?? null,
      details?.currency?.toLowerCase() ?? null,
      nowIso(),
      appointmentId,
      getTenantId()
    );
}

export function listDueReviews(beforeIso: string, afterIso: string): Appointment[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM appointments
       WHERE tenant_id = ?
         AND status = 'completed'
         AND (deposit_required = 0 OR deposit_status = 'paid')
         AND review_sent_at IS NULL
         AND end_iso >= ?
         AND end_iso <= ?
       ORDER BY end_iso ASC LIMIT 100`
    )
    .all(getTenantId(), afterIso, beforeIso) as ApptRow[];
  return rows.map(mapRow);
}

export function findLatestBookedByPhone(phone: string): Appointment | null {
  const digits = digitsOnly(phone);
  if (digits.length < 7) return null;
  const encryption = optionalFieldEncryptionFromEnv();
  const lookup = encryption ? encryption.blindIndex(`${getTenantId()}:${digits}`) : digits;
  const rows = getDb()
    .prepare(
      `SELECT * FROM appointments
       WHERE tenant_id = ?
         AND status IN ('booked', 'confirmed')
         AND start_iso >= ?
         AND contact_phone_lookup = ?
       ORDER BY start_iso ASC`
    )
    .all(getTenantId(), nowIso(), lookup) as ApptRow[];
  return rows[0] ? mapRow(rows[0]) : null;
}
