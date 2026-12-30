import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type OutboundCampaign = {
  id: string;
  tenant_id: string;
  name: string;
  script: string;
  status: string;
  target_filter: string;
  created_at: string;
  updated_at: string;
};

export type OutboundCall = {
  id: string;
  tenant_id: string;
  campaign_id: string;
  contact_id: string | null;
  contact_phone: string;
  contact_name: string | null;
  status: string;
  result: string | null;
  created_at: string;
  updated_at: string;
};

type CampaignRow = OutboundCampaign;
type OutboundCallRow = OutboundCall;

function aad(table: string, column: string, id: string): string { return `${table}.${column}:${id}`; }

function stored(table: string, column: string, id: string, value: string | null): string | null {
  if (value === null) return null;
  const encryption = optionalFieldEncryptionFromEnv();
  return encryption ? encryption.encrypt(value, aad(table, column, id)) : value;
}

function mapCampaign(row: CampaignRow): OutboundCampaign {
  const encryption = optionalFieldEncryptionFromEnv();
  const read = (column: string, value: string) => encryption ? encryption.decrypt(value, aad("outbound_campaigns", column, row.id)) : value;
  return { ...row, name: read("name", row.name), script: read("script", row.script), target_filter: read("target_filter", row.target_filter) };
}

function mapCall(row: OutboundCallRow): OutboundCall {
  const encryption = optionalFieldEncryptionFromEnv();
  const read = (column: string, value: string | null) => value === null ? null : encryption ? encryption.decrypt(value, aad("outbound_calls", column, row.id)) : value;
  return { ...row, contact_phone: read("contact_phone", row.contact_phone)!, contact_name: read("contact_name", row.contact_name), result: read("result", row.result) };
}
export function createCampaign(input: {
  name: string;
  script: string;
  target_filter?: Record<string, unknown>;
}): OutboundCampaign {
  const id = newId("camp");
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO outbound_campaigns
       (id, tenant_id, name, script, status, target_filter, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`
    )
    .run(
      id,
      getTenantId(),
      stored("outbound_campaigns", "name", id, input.name)!,
      stored("outbound_campaigns", "script", id, input.script)!,
      stored("outbound_campaigns", "target_filter", id, JSON.stringify(input.target_filter ?? {}))!,
      ts,
      ts
    );
  return mapCampaign(getDb().prepare("SELECT * FROM outbound_campaigns WHERE id = ?").get(id) as CampaignRow);
}

export function enqueueCall(input: {
  campaign_id: string;
  contact_id?: string;
  contact_phone: string;
  contact_name?: string;
}): OutboundCall {
  const id = newId("ocall");
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO outbound_calls
       (id, tenant_id, campaign_id, contact_id, contact_phone, contact_name, status, result, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`
    )
    .run(
      id,
      getTenantId(),
      input.campaign_id,
      input.contact_id ?? null,
      stored("outbound_calls", "contact_phone", id, input.contact_phone)!,
      stored("outbound_calls", "contact_name", id, input.contact_name ?? null),
      ts,
      ts
    );
  return mapCall(getDb().prepare("SELECT * FROM outbound_calls WHERE id = ?").get(id) as OutboundCallRow);
}

export function listCampaigns(): OutboundCampaign[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM outbound_campaigns WHERE tenant_id = ? ORDER BY created_at DESC`
    )
    .all(getTenantId()) as CampaignRow[];
  return rows.map(mapCampaign);
}

export function listQueuedCalls(limit = 20): OutboundCall[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM outbound_calls WHERE tenant_id = ? AND status = 'queued'
       ORDER BY created_at ASC LIMIT ?`
    )
    .all(getTenantId(), limit) as OutboundCallRow[];
  return rows.map(mapCall);
}

export function updateCallStatus(
  id: string,
  status: string,
  result?: string
): void {
  getDb()
    .prepare(
      `UPDATE outbound_calls SET status = ?, result = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    )
    .run(status, stored("outbound_calls", "result", id, result ?? null), nowIso(), id, getTenantId());
}
