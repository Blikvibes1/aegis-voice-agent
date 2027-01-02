import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type Ticket = {
  id: string;
  tenant_id: string;
  contact_id: string | null;
  contact_phone: string | null;
  contact_name: string | null;
  source: string;
  subject: string;
  body: string;
  status: "open" | "in_progress" | "closed";
  assigned_staff_id: string | null;
  created_at: string;
  updated_at: string;
};

type TicketRow = Ticket;

function aad(column: string, id: string): string { return `tickets.${column}:${id}`; }

function mapRow(row: TicketRow): Ticket {
  const encryption = optionalFieldEncryptionFromEnv();
  const read = (column: string, value: string | null) => value === null ? null : encryption ? encryption.decrypt(value, aad(column, row.id)) : value;
  return { ...row, contact_phone: read("contact_phone", row.contact_phone), contact_name: read("contact_name", row.contact_name), subject: read("subject", row.subject)!, body: read("body", row.body)! };
}

function stored(column: string, id: string, value: string | null): string | null {
  if (value === null) return null;
  const encryption = optionalFieldEncryptionFromEnv();
  return encryption ? encryption.encrypt(value, aad(column, id)) : value;
}
export function createTicket(input: {
  contact_id?: string;
  contact_phone?: string;
  contact_name?: string;
  source?: string;
  subject: string;
  body: string;
  assigned_staff_id?: string;
}): Ticket {
  const id = newId("tkt");
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO tickets
       (id, tenant_id, contact_id, contact_phone, contact_name, source,
        subject, body, status, assigned_staff_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`
    )
    .run(
      id,
      getTenantId(),
      input.contact_id ?? null,
      stored("contact_phone", id, input.contact_phone ?? null),
      stored("contact_name", id, input.contact_name ?? null),
      input.source ?? "voicemail",
      stored("subject", id, input.subject)!,
      stored("body", id, input.body)!,
      input.assigned_staff_id ?? null,
      ts,
      ts
    );
  return mapRow(getDb().prepare("SELECT * FROM tickets WHERE id = ?").get(id) as TicketRow);
}

export function listTickets(opts?: {
  status?: string;
  limit?: number;
}): Ticket[] {
  let sql = `SELECT * FROM tickets WHERE tenant_id = ?`;
  const args: unknown[] = [getTenantId()];
  if (opts?.status) {
    sql += ` AND status = ?`;
    args.push(opts.status);
  }
  sql += ` ORDER BY created_at DESC LIMIT ?`;
  args.push(opts?.limit ?? 50);
  return (getDb().prepare(sql).all(...(args as never[])) as TicketRow[]).map(mapRow);
}

export function updateTicketStatus(
  id: string,
  status: "open" | "in_progress" | "closed"
): Ticket | null {
  getDb()
    .prepare(
      `UPDATE tickets SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`
    )
    .run(status, nowIso(), id, getTenantId());
  const row = getDb().prepare("SELECT * FROM tickets WHERE id = ? AND tenant_id = ?").get(id, getTenantId()) as TicketRow | undefined;
  return row ? mapRow(row) : null;
}
