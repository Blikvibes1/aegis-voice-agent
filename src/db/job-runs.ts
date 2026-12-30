import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";
import { optionalFieldEncryptionFromEnv } from "../security/field-encryption.js";

export type JobRun = {
  id: string;
  tenant_id: string;
  job_name: string;
  status: string;
  detail: string;
  created_at: string;
};

function aad(id: string): string { return `job_runs.detail:${id}`; }

function mapRow(row: JobRun): JobRun {
  const encryption = optionalFieldEncryptionFromEnv();
  return { ...row, detail: encryption ? encryption.decrypt(row.detail, aad(row.id)) : row.detail };
}

export function recordJobRun(jobName: string, status: string, detail: Record<string, unknown>): string {
  const id = newId("job");
  const detailJson = JSON.stringify(detail);
  const encryption = optionalFieldEncryptionFromEnv();
  const storedDetail = encryption ? encryption.encrypt(detailJson, aad(id)) : detailJson;
  getDb().prepare(
    `INSERT INTO job_runs (id, tenant_id, job_name, status, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, getTenantId(), jobName, status, storedDetail, nowIso());
  return id;
}

export function listJobRuns(limit = 50): JobRun[] {
  const rows = getDb().prepare(
    `SELECT * FROM job_runs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`
  ).all(getTenantId(), limit) as JobRun[];
  return rows.map(mapRow);
}