import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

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
      input.name,
      input.script,
      JSON.stringify(input.target_filter ?? {}),
      ts,
      ts
    );
  return getDb()
    .prepare("SELECT * FROM outbound_campaigns WHERE id = ?")
    .get(id) as OutboundCampaign;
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
      input.contact_phone,
      input.contact_name ?? null,
      ts,
      ts
    );
  return getDb()
    .prepare("SELECT * FROM outbound_calls WHERE id = ?")
    .get(id) as OutboundCall;
}

export function listCampaigns(): OutboundCampaign[] {
  return getDb()
    .prepare(
      `SELECT * FROM outbound_campaigns WHERE tenant_id = ? ORDER BY created_at DESC`
    )
    .all(getTenantId()) as OutboundCampaign[];
}

export function listQueuedCalls(limit = 20): OutboundCall[] {
  return getDb()
    .prepare(
      `SELECT * FROM outbound_calls WHERE tenant_id = ? AND status = 'queued'
       ORDER BY created_at ASC LIMIT ?`
    )
    .all(getTenantId(), limit) as OutboundCall[];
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
    .run(status, result ?? null, nowIso(), id, getTenantId());
}
