import { getDb, nowIso, newId } from "./client.js";
import { getTenantId } from "../lib/tenant.js";

export type CallTranscript = {
  id: string;
  tenant_id: string;
  session_id: string;
  direction: string;
  from_number: string | null;
  to_number: string | null;
  recording_url: string | null;
  transcript: string;
  summary: string | null;
  language: string | null;
  consent_given: number;
  started_at: string;
  ended_at: string | null;
  created_at: string;
};

export function startTranscript(input: {
  session_id: string;
  direction?: string;
  from_number?: string;
  to_number?: string;
  language?: string;
  consent_given?: boolean;
}): CallTranscript {
  const id = newId("tr");
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO call_transcripts
       (id, tenant_id, session_id, direction, from_number, to_number, recording_url,
        transcript, summary, language, consent_given, started_at, ended_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, '', NULL, ?, ?, ?, NULL, ?)`
    )
    .run(
      id,
      getTenantId(),
      input.session_id,
      input.direction ?? "inbound",
      input.from_number ?? null,
      input.to_number ?? null,
      input.language ?? "en",
      input.consent_given ? 1 : 0,
      ts,
      ts
    );
  return getDb()
    .prepare("SELECT * FROM call_transcripts WHERE id = ?")
    .get(id) as CallTranscript;
}

export function appendTranscript(
  id: string,
  text: string,
  opts?: { summary?: string; recording_url?: string; end?: boolean }
): void {
  const row = getDb()
    .prepare(
      "SELECT * FROM call_transcripts WHERE id = ? AND tenant_id = ?"
    )
    .get(id, getTenantId()) as CallTranscript | undefined;
  if (!row) return;
  const transcript = row.transcript
    ? `${row.transcript}\n${text}`
    : text;
  getDb()
    .prepare(
      `UPDATE call_transcripts SET
         transcript = ?,
         summary = COALESCE(?, summary),
         recording_url = COALESCE(?, recording_url),
         ended_at = CASE WHEN ? THEN ? ELSE ended_at END
       WHERE id = ? AND tenant_id = ?`
    )
    .run(
      transcript,
      opts?.summary ?? null,
      opts?.recording_url ?? null,
      opts?.end ? 1 : 0,
      opts?.end ? nowIso() : null,
      id,
      getTenantId()
    );
}

export function listTranscripts(limit = 50): CallTranscript[] {
  return getDb()
    .prepare(
      `SELECT * FROM call_transcripts WHERE tenant_id = ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(getTenantId(), limit) as CallTranscript[];
}

export function getTranscript(id: string): CallTranscript | null {
  return (
    (getDb()
      .prepare(
        "SELECT * FROM call_transcripts WHERE id = ? AND tenant_id = ?"
      )
      .get(id, getTenantId()) as CallTranscript | undefined) ?? null
  );
}
